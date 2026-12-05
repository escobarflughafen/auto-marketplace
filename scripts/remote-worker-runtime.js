#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { browserProfileId } = require('./marketplace-task-profile');
const { createMarketplaceBrowserTaskExecutor } = require('./goofish-task-executor');
const { DatabaseSync } = require('node:sqlite');
const { listedAgoToUnixRange } = require('./marketplace-listed-time-normalizer');
const { RemoteWorkerApiClient } = require('./remote-worker-api-client');
const {
  listListingMedia,
} = require('./marketplace-homepage-db');
const {
  normalizeTaskEnvelope,
} = require('./remote-worker-contracts');
const {
  openRemoteWorkerLocalStore,
  getState,
  setState,
  appendOutboxEvent,
  listPendingOutboxEvents,
  markOutboxEventsAcked,
  markOutboxEventsFailed,
  countPendingOutboxEvents,
  appendLocalCommand,
  getLocalCommand,
  markLocalCommandAckPending,
  listPendingCommandAcks,
  markLocalCommandAcked,
  markLocalCommandAckFailed,
  appendArtifactManifest,
  listPendingArtifactManifests,
  markArtifactsAcked,
  markArtifactsFailed,
  countPendingArtifacts,
} = require('./remote-worker-local-store');

function usage() {
  process.stdout.write(`Usage:
  node scripts/remote-worker-runtime.js --host-url URL --token-file FILE --local-db PATH [options]

Options:
  --worker-id ID             Default: remote-worker-<timestamp>
  --worker-type TYPE         Default: backlog_indexer
  --strategy STRATEGY        Default: resolved_metadata
  --source-id ID             Default: installable-runtime
  --once                     Run one claim/sync cycle and exit.
  REMOTE_WORKER_GOOFISH_PROFILE  Use this local Chrome profile for Goofish tasks.
  REMOTE_WORKER_FACEBOOK_PROFILE Use this local Chrome profile for Facebook Resolve.
  --capacity N               Claim capacity. Default: 1
  --batch-size N             Listing batch size per claim. Default: 10
  --artifact-batch-size N    Artifact manifests per upload. Default: 25
  --max-pending-artifact-bytes N
                            Stop claiming above this local spool size. Default: 1073741824
  --heartbeat-interval-ms N  Continuous mode heartbeat interval. Default: 30000
  --poll-interval-ms N       Continuous mode poll interval. Default: 5000
  --events-stdout            Print emitted event/artifact debug records as NDJSON.
  --events-file PATH         Append emitted event/artifact debug records as NDJSON.
  --json                     Print JSON summary.
`);
}

function readArg(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseArgs(argv) {
  const options = {
    hostUrl: process.env.REMOTE_WORKER_HOST_URL || '',
    tokenFile: process.env.REMOTE_WORKER_TOKEN_FILE || '',
    workerToken: process.env.MARKETPLACE_REMOTE_WORKER_TOKEN || process.env.MARKETPLACE_WORKER_TOKEN || '',
    localDbPath: process.env.REMOTE_WORKER_DB_PATH || '',
    workerId: process.env.REMOTE_WORKER_ID || '',
    workerType: 'backlog_indexer',
    strategy: 'resolved_metadata',
    sourceId: 'installable-runtime',
    once: false,
    capacity: 1,
    batchSize: 10,
    artifactBatchSize: 25,
    maxPendingArtifactBytes: 1024 * 1024 * 1024,
    heartbeatIntervalMs: 30000,
    pollIntervalMs: 5000,
    eventsStdout: false,
    eventsFile: '',
    json: false,
    adapterArgs: [],
    persistentGoofishProfile: process.env.REMOTE_WORKER_GOOFISH_PROFILE || '',
    persistentFacebookProfile: process.env.REMOTE_WORKER_FACEBOOK_PROFILE || '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--host-url':
        options.hostUrl = readArg(argv, index, arg);
        index += 1;
        break;
      case '--token-file':
        options.tokenFile = readArg(argv, index, arg);
        index += 1;
        break;
      case '--worker-token':
        options.workerToken = readArg(argv, index, arg);
        index += 1;
        break;
      case '--local-db':
      case '--local-db-path':
        options.localDbPath = readArg(argv, index, arg);
        index += 1;
        break;
      case '--worker-id':
        options.workerId = readArg(argv, index, arg);
        index += 1;
        break;
      case '--worker-type':
        options.workerType = readArg(argv, index, arg);
        index += 1;
        break;
      case '--strategy':
        options.strategy = readArg(argv, index, arg);
        index += 1;
        break;
      case '--source-id':
        options.sourceId = readArg(argv, index, arg);
        index += 1;
        break;
      case '--capacity':
        options.capacity = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--batch-size':
        options.batchSize = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--artifact-batch-size':
        options.artifactBatchSize = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--max-pending-artifact-bytes':
        options.maxPendingArtifactBytes = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--heartbeat-interval-ms':
        options.heartbeatIntervalMs = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--poll-interval-ms':
        options.pollIntervalMs = Number.parseInt(readArg(argv, index, arg), 10);
        index += 1;
        break;
      case '--events-stdout':
        options.eventsStdout = true;
        break;
      case '--events-file':
        options.eventsFile = readArg(argv, index, arg);
        index += 1;
        break;
      case '--once':
        options.once = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '-h':
      case '--help':
        usage();
        process.exit(0);
        break;
      default:
        if (arg.startsWith('--')) {
          options.adapterArgs.push(arg);
          const next = argv[index + 1];
          if (next && !next.startsWith('--')) {
            options.adapterArgs.push(next);
            index += 1;
          }
          break;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.workerId) {
    options.workerId = `remote-worker-${Date.now().toString(36)}`;
  }
  if (!options.localDbPath) {
    options.localDbPath = path.join(process.cwd(), 'artifacts', 'remote-workers', options.workerId, 'worker.db');
  }
  options.capacity = Math.max(1, Math.min(Number.isFinite(options.capacity) ? options.capacity : 1, 5));
  options.batchSize = Math.max(1, Math.min(Number.isFinite(options.batchSize) ? options.batchSize : 10, 100));
  options.artifactBatchSize = Math.max(1, Math.min(Number.isFinite(options.artifactBatchSize) ? options.artifactBatchSize : 25, 100));
  options.maxPendingArtifactBytes = Math.max(
    0,
    Number.isFinite(options.maxPendingArtifactBytes) ? options.maxPendingArtifactBytes : 1024 * 1024 * 1024,
  );
  return options;
}

function appendNdjsonLine(filePath, record) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
}

function writeDebugEmission(options, record) {
  if (!options.eventsStdout && !options.eventsFile) {
    return;
  }
  const line = {
    emittedAt: new Date().toISOString(),
    workerId: options.workerId || '',
    ...record,
  };
  if (options.eventsStdout) {
    process.stdout.write(`${JSON.stringify(line)}\n`);
  }
  appendNdjsonLine(options.eventsFile, line);
}

function pushArtifactReference(refs, seen, ref = {}) {
  const artifactPath = String(ref.artifactPath || ref.artifact_path || ref.path || '').trim();
  const snapshotPath = String(ref.snapshotPath || ref.snapshot_path || '').trim();
  const screenshotPath = String(ref.screenshotPath || ref.screenshot_path || '').trim();
  const sourceUrl = String(ref.sourceUrl || ref.source_url || '').trim();
  const key = [artifactPath, snapshotPath, screenshotPath, sourceUrl].filter(Boolean).join('|');
  if (!key || seen.has(key)) return;
  seen.add(key);
  refs.push({
    artifactPath,
    snapshotPath,
    screenshotPath,
    sourceUrl,
    mediaRole: String(ref.mediaRole || ref.media_role || ref.role || '').trim(),
    mediaType: String(ref.mediaType || ref.media_type || '').trim(),
    contentType: String(ref.contentType || ref.content_type || '').trim(),
    position: Number.isFinite(Number(ref.position)) ? Number(ref.position) : null,
  });
}

function artifactReferencesFromEvent(event = {}) {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const refs = [];
  const seen = new Set();
  pushArtifactReference(refs, seen, payload);
  for (const item of Array.isArray(payload.photos) ? payload.photos : []) {
    if (item && typeof item === 'object') pushArtifactReference(refs, seen, item);
  }
  for (const item of Array.isArray(payload.media) ? payload.media : []) {
    if (item && typeof item === 'object') pushArtifactReference(refs, seen, item);
  }
  return refs;
}

function loadWorkerToken(options) {
  if (options.workerToken) return options.workerToken;
  if (options.tokenFile) {
    return fs.readFileSync(options.tokenFile, 'utf8').trim();
  }
  throw new Error('Missing --worker-token, --token-file, or MARKETPLACE_REMOTE_WORKER_TOKEN');
}

function isoFromUnix(value) {
  return Number.isFinite(value) ? new Date(value * 1000).toISOString() : '';
}

function isTransientRemoteError(error) {
  const status = Number(error?.status || error?.response?.status || 0);
  if (status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  const code = String(error?.code || error?.cause?.code || '').toUpperCase();
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  return ['AbortError', 'TimeoutError', 'TypeError'].includes(String(error?.name || ''));
}

function buildEventId(workerId, sequence, eventType, entity = '') {
  const hash = crypto.createHash('sha256')
    .update(`${workerId}:${sequence}:${eventType}:${entity}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`)
    .digest('hex')
    .slice(0, 12);
  return `${workerId}:${sequence}:${eventType}:${hash}`;
}


function isCollectorRuntime(options = {}) {
  return String(options.workerType || '') === 'collector'
    && ['feed', 'explorer', 'goofish_search'].includes(String(options.strategy || ''));
}

function collectorScriptForStrategy(strategy) {
  switch (String(strategy || '')) {
    case 'feed':
      return 'scripts/collect-marketplace-homepage.js';
    case 'explorer':
      return 'scripts/collect-marketplace-search-explorer.js';
    case 'goofish_search':
      return 'scripts/collect-goofish-search-explorer.js';
    default:
      throw new Error(`Unsupported collector strategy for remote runtime: ${strategy}`);
  }
}

function collectorDbNameForStrategy(strategy) {
  switch (String(strategy || '')) {
    case 'explorer':
      return 'search-explorer.db';
    case 'goofish_search':
      return 'goofish-search-explorer.db';
    default:
      return 'homepage-collector.db';
  }
}

function stripManagedCollectorArgs(args = []) {
  const managedValueFlags = new Set([
    '--db-path',
    '--worker-id',
    '--log-file',
    '--snapshot-file',
    '--host-url',
    '--worker-token',
    '--token-file',
    '--local-db',
    '--local-db-path',
    '--worker-type',
    '--strategy',
    '--source-id',
    '--capacity',
    '--batch-size',
    '--artifact-batch-size',
    '--max-pending-artifact-bytes',
    '--heartbeat-interval-ms',
    '--poll-interval-ms',
  ]);
  const managedBooleanFlags = new Set(['--once', '--json']);
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || '');
    if (managedBooleanFlags.has(arg)) {
      continue;
    }
    if (managedValueFlags.has(arg)) {
      if (args[index + 1] && !String(args[index + 1]).startsWith('--')) {
        index += 1;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

function runNodeScript(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => {
      stdout.push(chunk);
      if (!options.quiet) process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr.push(chunk);
      if (!options.quiet) process.stderr.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function readCollectorRunEvents(dbPath, adapterRunId) {
  if (!fs.existsSync(dbPath)) {
    return { workflowEvents: [], listingEvents: [] };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const workflowEvents = db.prepare(`
      SELECT event_id, event_type, event_at, status, content_json, error
      FROM workflow_events
      WHERE workflow_run_id = ?
      ORDER BY event_at ASC, event_id ASC
    `).all(adapterRunId).map((row) => ({
      eventId: row.event_id,
      eventType: row.event_type,
      eventAt: row.event_at,
      status: row.status || '',
      payload: parseJsonObject(row.content_json),
      error: row.error || '',
    }));
    const listingEvents = db.prepare(`
      SELECT event_id, listing_id, event_type, event_at, status, source_url, content_json, error
      FROM listing_events
      WHERE workflow_run_id = ?
      ORDER BY event_at ASC, event_id ASC
    `).all(adapterRunId).map((row) => {
      const payload = parseJsonObject(row.content_json);
      const listing = db.prepare(`
        SELECT listing_id, href, source, source_keyword, card_title, card_text, detail_price, last_seen_rank
        FROM homepage_listings
        WHERE listing_id = ?
      `).get(row.listing_id) || {};
      const media = listListingMedia(db, row.listing_id, { limit: 20 }).map((item) => ({
        mediaKey: item.media_key,
        mediaType: item.media_type,
        source: item.source,
        sourceUrl: item.source_url,
        artifactPath: item.artifact_path,
        altText: item.alt_text,
        width: item.width,
        height: item.height,
        position: item.position,
        metadata: item.metadata || {},
      }));
      return {
        eventId: row.event_id,
        listingId: row.listing_id,
        eventType: row.event_type,
        eventAt: row.event_at,
        status: row.status || '',
        sourceUrl: row.source_url || listing.href || payload.href || '',
        payload: {
          ...payload,
          listingId: payload.listingId || listing.listing_id || row.listing_id,
          href: payload.href || listing.href || row.source_url || '',
          source: payload.source || listing.source || '',
          sourceKeyword: payload.sourceKeyword || listing.source_keyword || '',
          rank: payload.rank ?? listing.last_seen_rank ?? null,
          cardTitle: payload.cardTitle || listing.card_title || '',
          cardText: payload.cardText || listing.card_text || '',
          price: payload.price || listing.detail_price || '',
          photos: media,
        },
        error: row.error || '',
      };
    });
    return { workflowEvents, listingEvents };
  } finally {
    db.close();
  }
}

const BLOCKED_WAIT_MAX_MS = 60 * 60_000;
function blockedWaitMs(streak) {
  return Math.min(60_000 * 2 ** Math.max(0, streak - 1), BLOCKED_WAIT_MAX_MS);
}

class RemoteWorkerRuntime {
  constructor(options = {}) {
    if (options.persistentGoofishProfile && options.persistentFacebookProfile) {
      throw new Error('Configure one marketplace profile per worker. Start separate workers for Goofish and Facebook.');
    }
    this.options = {
      ...options,
      workerToken: loadWorkerToken(options),
    };
    const { db } = openRemoteWorkerLocalStore(this.options.localDbPath);
    this.db = db;
    this.api = new RemoteWorkerApiClient({
      hostUrl: this.options.hostUrl,
      workerToken: this.options.workerToken,
      timeoutMs: this.options.timeoutMs,
    });
    this.goofishProfileId = options.persistentGoofishProfile
      ? browserProfileId(options.persistentGoofishProfile)
      : '';
    this.facebookProfileId = options.persistentFacebookProfile
      ? browserProfileId(options.persistentFacebookProfile)
      : '';
    this.savedSession = getState(this.db, 'session', {}) || {};
    this.sessionId = this.savedSession.sessionId || '';
    this.shutdownRequested = false;
    this.shutdownSignal = new AbortController();
    this.drainRequested = getState(this.db, 'workerControl', {}).drained === true;
    this.goofish = options.persistentGoofishProfile
      ? createMarketplaceBrowserTaskExecutor({ profile: options.persistentGoofishProfile })
      : null;
    this.facebook = options.persistentFacebookProfile
      ? createMarketplaceBrowserTaskExecutor({ profile: options.persistentFacebookProfile, site: 'facebook' })
      : null;
  }

  get browserExecutor() { return this.goofish || this.facebook; }

  requestShutdown() {
    this.shutdownRequested = true;
    this.shutdownSignal.abort();
  }

  close() {
    this.db.close();
  }

  async registerSession() {
    if (this.sessionId) {
      return { sessionId: this.sessionId, resumed: true };
    }
    const registered = await this.api.registerSession({
      workerId: this.options.workerId,
      workerType: this.options.workerType,
      strategy: this.options.strategy,
      workerVersion: 'remote-worker-runtime@1',
      sourceId: this.options.sourceId,
      capabilities: {
        apiVersion: 'v2',
        localOutbox: true,
        commands: true,
        claims: true,
        artifactManifests: true,
        taskEnvelope: true,
        resumeControl: true,
        leasedGoofish: Boolean(this.goofish),
        leasedGoofishResolve: Boolean(this.goofish),
        // Facebook listings are public pages: any browser can resolve them signed out
        publicFacebookResolve: Boolean(this.goofish),
        goofishProfileId: this.goofishProfileId,
        leasedFacebookResolve: Boolean(this.facebook),
        leasedFacebookCollect: Boolean(this.facebook),
        facebookProfileId: this.facebookProfileId,
      },
      lastCheckpoint: {
        lastAckedSequence: getState(this.db, 'checkpoint', { lastAckedSequence: 0 })?.lastAckedSequence || 0,
      },
    });
    this.sessionId = registered.sessionId;
    this.savedSession = {
      sessionId: this.sessionId,
      registeredAt: new Date().toISOString(),
      resumeControl: true,
      leasedGoofish: Boolean(this.goofish),
      leasedGoofishResolve: Boolean(this.goofish),
      publicFacebookResolve: Boolean(this.goofish),
      goofishProfileId: this.goofishProfileId,
      leasedFacebookResolve: Boolean(this.facebook),
      leasedFacebookCollect: Boolean(this.facebook),
      facebookProfileId: this.facebookProfileId,
    };
    setState(this.db, 'session', this.savedSession);
    return registered;
  }

  async sendHeartbeat(runtimeState = 'working') {
    if (runtimeState === 'idle' && this.browserExecutor) {
      const readiness = this.browserReadiness();
      if (readiness === 'blocked') runtimeState = 'needs_sign_in';
      if (readiness === 'profile_busy') runtimeState = 'profile_in_use';
    }
    const pendingEventCount = countPendingOutboxEvents(this.db);
    const pendingArtifacts = countPendingArtifacts(this.db);
    return this.api.heartbeat(this.sessionId, {
      workerId: this.options.workerId,
      runtimeState,
      lastLocalSequence: getState(this.db, 'checkpoint', { lastLocalSequence: 0 })?.lastLocalSequence || 0,
      lastAckedSequence: getState(this.db, 'checkpoint', { lastAckedSequence: 0 })?.lastAckedSequence || 0,
      pendingEventCount,
      pendingArtifactCount: pendingArtifacts.count,
      pendingArtifactBytes: pendingArtifacts.bytes,
    });
  }

  appendEvent(event) {
    const sequence = getState(this.db, 'checkpoint', { lastLocalSequence: 0 }).lastLocalSequence + 1;
    const record = appendOutboxEvent(this.db, {
      ...event,
      eventId: event.eventId || buildEventId(this.options.workerId, sequence, event.eventType, event.listingId || ''),
      sessionId: this.sessionId,
      workerId: this.options.workerId,
      workerType: event.workerType || this.options.workerType,
      strategy: event.strategy || this.options.strategy,
      sequence,
      eventAt: event.eventAt || new Date().toISOString(),
    });
    writeDebugEmission(this.options, {
      kind: 'event_emitted',
      event: record,
    });
    for (const artifact of artifactReferencesFromEvent(record)) {
      writeDebugEmission(this.options, {
        kind: 'artifact_observed',
        eventId: record.eventId,
        eventType: record.eventType,
        listingId: record.listingId || '',
        artifact,
      });
    }
    setState(this.db, 'checkpoint', {
      ...getState(this.db, 'checkpoint', {}),
      lastLocalSequence: record.sequence,
    });
    return record;
  }

  async uploadPendingEvents() {
    const events = listPendingOutboxEvents(this.db, {
      limit: 100,
    });
    if (events.length === 0) {
      return { accepted: [], duplicates: [] };
    }
    try {
      const result = await this.api.uploadEvents(this.sessionId, {
        workerId: this.options.workerId,
        batchId: `${this.options.workerId}:${Date.now().toString(36)}`,
        events,
      });
      const ackedIds = [
        ...(result.accepted || []).map((event) => event.eventId),
        ...(result.duplicates || []).map((event) => event.eventId),
      ];
      markOutboxEventsAcked(this.db, ackedIds);
      const checkpoint = getState(this.db, 'checkpoint', {});
      setState(this.db, 'checkpoint', {
        ...checkpoint,
        lastAckedSequence: result.checkpoint?.lastAcceptedSequence || checkpoint.lastAckedSequence || 0,
      });
      return result;
    } catch (error) {
      markOutboxEventsFailed(this.db, events.map((event) => event.eventId), error);
      throw error;
    }
  }

  appendArtifactManifest(manifest) {
    const record = appendArtifactManifest(this.db, {
      ...manifest,
      workerId: manifest.workerId || this.options.workerId,
      sessionId: manifest.sessionId || this.sessionId,
      storage: {
        requestedBackend: 'local_fs',
        uploadMode: 'metadata_only',
        ...(manifest.storage || {}),
      },
    });
    writeDebugEmission(this.options, {
      kind: 'artifact_emitted',
      artifact: record,
    });
    return record;
  }

  async uploadPendingArtifacts() {
    const artifacts = listPendingArtifactManifests(this.db, {
      limit: this.options.artifactBatchSize,
    });
    if (artifacts.length === 0) {
      return { accepted: [], duplicates: [] };
    }
    const artifactIds = artifacts.map((artifact) => artifact.artifactId);
    try {
      const result = await this.api.uploadArtifacts(this.sessionId, {
        workerId: this.options.workerId,
        artifacts: artifacts.map((artifact) => artifact.manifest),
      });
      const ackedIds = [
        ...(result.accepted || []).map((artifact) => artifact.artifactId),
        ...(result.duplicates || []).map((artifact) => artifact.artifactId),
      ];
      markArtifactsAcked(this.db, ackedIds);
      return result;
    } catch (error) {
      markArtifactsFailed(this.db, artifactIds, error);
      throw error;
    }
  }

  async syncPendingUploads(options = {}) {
    const drainAll = options.drainAll === true;
    const summary = { eventBatches: 0, artifactBatches: 0 };
    do {
      const before = countPendingOutboxEvents(this.db);
      if (before === 0) break;
      await this.uploadPendingEvents();
      summary.eventBatches += 1;
      if (!drainAll) break;
    } while (countPendingOutboxEvents(this.db) > 0);
    do {
      const before = countPendingArtifacts(this.db).count;
      if (before === 0) break;
      await this.uploadPendingArtifacts();
      summary.artifactBatches += 1;
      if (!drainAll) break;
    } while (countPendingArtifacts(this.db).count > 0);
    return summary;
  }

  async ackCommandDurably(command, ack) {
    appendLocalCommand(this.db, command);
    markLocalCommandAckPending(this.db, command.commandId, ack);
    try {
      await this.api.ackCommand(this.sessionId, command.commandId, {
        status: ack.status,
        ...(ack.error ? { error: ack.error } : {}),
        payload: ack.payload || {},
      });
      markLocalCommandAcked(this.db, command.commandId);
      return { acked: true };
    } catch (error) {
      markLocalCommandAckFailed(this.db, command.commandId, error);
      throw error;
    }
  }

  async syncPendingCommandAcks() {
    const pending = listPendingCommandAcks(this.db, { limit: 25 });
    for (const ack of pending) {
      try {
        await this.api.ackCommand(this.sessionId, ack.commandId, {
          status: ack.status,
          ...(ack.error ? { error: ack.error } : {}),
          payload: ack.payload || {},
        });
        markLocalCommandAcked(this.db, ack.commandId);
      } catch (error) {
        markLocalCommandAckFailed(this.db, ack.commandId, error);
        throw error;
      }
    }
    return { acked: pending.length };
  }

  async pollCommands({ controlsOnly = false } = {}) {
    const result = await this.api.pollCommands(this.sessionId, { limit: 25 });
    const commands = result.commands || [];
    const executable = [];
    for (const command of commands) {
      const executableCommand = ['run_collector_once', 'execute_task'].includes(command.commandType);
      if (controlsOnly && executableCommand) continue;
      const existing = getLocalCommand(this.db, command.commandId);
      appendLocalCommand(this.db, command);
      if (existing?.completedAt || existing?.ackedAt) {
        continue;
      }
      if (command.commandType === 'drain' || command.commandType === 'resume') {
        this.drainRequested = command.commandType === 'drain';
        setState(this.db, 'workerControl', { drained: this.drainRequested });
      }
      if (command.commandType === 'resume') this.retryBlockedNow();   // the manual override
      if (command.commandType === 'shutdown') {
        this.requestShutdown();
      }
      if (!executableCommand) {
        await this.ackCommandDurably(command, {
          status: 'acked',
          payload: { accepted: true },
        }).catch(() => null);
        continue;
      }
      executable.push(command);
    }
    return executable;
  }

  async claimWork() {
    if (this.drainRequested || this.shutdownRequested) {
      return { claims: [], drainRequested: this.drainRequested };
    }
    const pendingArtifacts = countPendingArtifacts(this.db);
    if (pendingArtifacts.bytes > this.options.maxPendingArtifactBytes) {
      return {
        claims: [],
        backpressure: {
          reason: 'pending_artifact_bytes',
          pendingArtifactBytes: pendingArtifacts.bytes,
          maxPendingArtifactBytes: this.options.maxPendingArtifactBytes,
        },
      };
    }
    return this.api.claim(this.sessionId, {
      workerId: this.options.workerId,
      workerType: this.options.workerType,
      strategy: this.options.strategy,
      acceptedCommandTypes: ['index_resolved_listing_metadata_batch'],
      capacity: this.options.capacity,
      batchSize: this.options.batchSize,
      leaseSeconds: 180,
    });
  }


  collectorAdapterPaths(strategyOverride = '') {
    const baseDir = path.dirname(this.options.localDbPath);
    const strategy = String(strategyOverride || this.options.strategy || '');
    return {
      adapterDbPath: path.join(baseDir, collectorDbNameForStrategy(strategy)),
      logFile: path.join(baseDir, `${strategy}-collector.log`),
      snapshotFile: path.join(baseDir, `${strategy}-collector-latest-cycle.json`),
    };
  }

  async executeCollectorAdapterRun(overrides = {}) {
    const strategy = String(overrides.strategy || this.options.strategy || '');
    const script = collectorScriptForStrategy(strategy);
    const adapterRunId = String(overrides.adapterRunId || `${this.options.workerId}:collector:${Date.now().toString(36)}`);
    const paths = this.collectorAdapterPaths(strategy);
    await fs.promises.mkdir(path.dirname(paths.adapterDbPath), { recursive: true });
    const args = [
      script,
      ...stripManagedCollectorArgs(overrides.adapterArgs || this.options.adapterArgs),
      '--db-path', paths.adapterDbPath,
      '--worker-id', adapterRunId,
      '--log-file', paths.logFile,
      '--snapshot-file', paths.snapshotFile,
      '--once',
    ];
    const result = strategy === 'goofish_search' && this.goofish
      ? await this.goofish.run(args.slice(1))
          .then(() => ({ code: 0 }))
          .catch((error) => ({ code: 1, stderr: error.message || String(error) }))
      : await runNodeScript(args);
    const replay = await this.replayCollectorAdapterRun(paths.adapterDbPath, adapterRunId, {
      workerType: overrides.workerType || 'collector',
      strategy,
    });
    await this.uploadPendingEvents().catch(() => null);
    if (result.code !== 0) {
      const message = result.stderr.trim().split('\n').slice(-1)[0] || `collector adapter exited with code ${result.code}`;
      const error = new Error(message);
      error.exitCode = result.code;
      error.signal = result.signal;
      error.replay = replay;
      throw error;
    }
    return {
      adapterRunId,
      adapterDbPath: paths.adapterDbPath,
      replay,
      exitCode: result.code,
      signal: result.signal || '',
    };
  }

  async replayCollectorAdapterRun(adapterDbPath, adapterRunId, context = {}) {
    const { workflowEvents, listingEvents } = readCollectorRunEvents(adapterDbPath, adapterRunId);
    const replayWorkerType = context.workerType || 'collector';
    const replayStrategy = context.strategy || this.options.strategy;
    for (const event of workflowEvents) {
      this.appendEvent({
        eventId: `${this.options.workerId}:remote:${event.eventId}`,
        workerType: replayWorkerType,
        strategy: replayStrategy,
        eventScope: 'workflow',
        eventType: event.eventType,
        eventAt: event.eventAt,
        status: event.status,
        payload: event.payload,
        error: event.error,
      });
    }
    for (const event of listingEvents) {
      this.appendEvent({
        eventId: `${this.options.workerId}:remote:${event.eventId}`,
        workerType: replayWorkerType,
        strategy: replayStrategy,
        eventScope: 'listing',
        eventType: event.eventType,
        eventAt: event.eventAt,
        listingId: event.listingId,
        status: event.status,
        payload: event.payload,
        error: event.error,
      });
    }
    return {
      workflowEvents: workflowEvents.length,
      listingEvents: listingEvents.length,
    };
  }

  executeBacklogIndexerClaim(claim) {
    const startedAt = new Date().toISOString();
    this.appendEvent({
      eventScope: 'workflow',
      eventType: 'backlog_index_started',
      status: 'running',
      payload: {
        strategy: this.options.strategy,
        claimId: claim.claimId,
        commandId: claim.commandId,
        leaseId: claim.leaseId,
        limit: claim.payload?.items?.length || 0,
      },
      eventAt: startedAt,
    });

    let indexed = 0;
    let skipped = 0;
    for (const item of claim.payload?.items || []) {
      const listedAgo = String(item.detailListedAgo || '').trim();
      const anchor = item.resolvedAt || item.firstSeenAt || item.lastSeenAt || startedAt;
      const range = listedAgo ? listedAgoToUnixRange(listedAgo, anchor) : null;
      if (!listedAgo || !range) {
        skipped += 1;
        this.appendEvent({
          eventScope: 'listing',
          eventType: 'backlog_listing_metadata_skipped',
          listingId: item.listingId,
          status: 'skipped',
          payload: {
            listingId: item.listingId,
            reason: listedAgo ? 'unparsed_detail_listed_ago' : 'missing_detail_listed_ago',
            indexerVersion: claim.payload?.indexerVersion || 'resolved-metadata-v1',
            claimId: claim.claimId,
            commandId: claim.commandId,
            leaseId: claim.leaseId,
          },
        });
        continue;
      }
      indexed += 1;
      this.appendEvent({
        eventScope: 'listing',
        eventType: 'backlog_listing_metadata_indexed',
        listingId: item.listingId,
        status: 'done',
        payload: {
          listingId: item.listingId,
          indexerVersion: claim.payload?.indexerVersion || 'resolved-metadata-v1',
          detailListedAgo: listedAgo,
          listedAtMin: isoFromUnix(range.earliestUnix),
          listedAtMax: isoFromUnix(range.latestUnix),
          listedAtEarliestUnix: range.earliestUnix,
          listedAtLatestUnix: range.latestUnix,
          listedAtAnchorUnix: range.anchorUnix,
          language: range.language,
          unit: range.unit,
          value: range.value,
          confidence: range.confidence,
          sourceFields: ['detailListedAgo', 'resolvedAt'],
          claimId: claim.claimId,
          commandId: claim.commandId,
          leaseId: claim.leaseId,
        },
      });
    }

    this.appendEvent({
      eventScope: 'workflow',
      eventType: 'backlog_index_completed',
      status: 'completed',
      payload: {
        strategy: this.options.strategy,
        claimId: claim.claimId,
        commandId: claim.commandId,
        leaseId: claim.leaseId,
        processedCount: indexed + skipped,
        normalized: indexed,
        skipped,
      },
    });
    return {
      indexed,
      skipped,
      processedCount: indexed + skipped,
    };
  }

  async executeCollectorCommand(command) {
    const payload = command.payload || {};
    const strategy = String(payload.strategy || '').trim();
    const adapterArgs = Array.isArray(payload.adapterArgs) ? payload.adapterArgs : [];
    if (!['feed', 'explorer', 'goofish_search'].includes(strategy)) {
      await this.ackCommandDurably(command, {
        status: 'failed',
        error: `Unsupported collector strategy: ${strategy || '(empty)'}`,
      }).catch(() => null);
      return { failed: true, commandId: command.commandId };
    }
    await this.sendHeartbeat('working').catch(() => null);
    try {
      const result = await this.executeCollectorAdapterRun({
        strategy,
        adapterArgs,
        adapterRunId: `${this.options.workerId}:command:${command.commandId}`,
      });
      await this.syncPendingUploads({ drainAll: true }).catch(() => null);
      await this.ackCommandDurably(command, {
        status: 'completed',
        payload: {
          accepted: true,
          workflowId: payload.workflowId || '',
          strategy,
          adapterRunId: result.adapterRunId,
          replay: result.replay,
        },
      }).catch(() => null);
      return result;
    } catch (error) {
      await this.syncPendingUploads({ drainAll: true }).catch(() => null);
      await this.ackCommandDurably(command, {
        status: 'failed',
        error: error.message || String(error),
        payload: {
          workflowId: payload.workflowId || '',
          strategy,
          exitCode: error.exitCode ?? null,
          signal: error.signal || '',
          replay: error.replay || null,
        },
      }).catch(() => null);
      return { failed: true, commandId: command.commandId, error: error.message || String(error) };
    }
  }

  async executeTaskCommand(command) {
    let task;
    try {
      const payload = command.payload && typeof command.payload === 'object' ? command.payload : {};
      task = normalizeTaskEnvelope(payload.task || payload.taskEnvelope || payload);
    } catch (error) {
      await this.ackCommandDurably(command, {
        status: 'failed',
        error: `Invalid task envelope: ${error.message || String(error)}`,
      }).catch(() => null);
      return { failed: true, commandId: command.commandId, error: error.message || String(error) };
    }

    if (task.taskType === 'collect_search_results') {
      return this.executeCollectorCommand({
        ...command,
        payload: {
          workflowId: task.payload.workflowId || '',
          strategy: task.strategy || task.payload.strategy || '',
          adapterArgs: Array.isArray(task.payload.adapterArgs) ? task.payload.adapterArgs : [],
          taskId: task.taskId,
          taskType: task.taskType,
        },
      });
    }

    await this.ackCommandDurably(command, {
      status: 'failed',
      error: `Unsupported task type: ${task.taskType}`,
      payload: {
        taskId: task.taskId,
        taskType: task.taskType,
      },
    }).catch(() => null);
    return {
      failed: true,
      commandId: command.commandId,
      taskId: task.taskId,
      taskType: task.taskType,
      error: `Unsupported task type: ${task.taskType}`,
    };
  }

  async executeClaim(claim) {
    if (claim.commandType !== 'index_resolved_listing_metadata_batch') {
      await this.api.completeLease(this.sessionId, claim.leaseId, {
        status: 'failed',
        error: `Unsupported command type: ${claim.commandType}`,
      });
      return { processedCount: 0, failed: true };
    }
    const result = this.executeBacklogIndexerClaim(claim);
    await this.syncPendingUploads({ drainAll: true });
    await this.api.completeLease(this.sessionId, claim.leaseId, {
      status: 'completed',
      result,
    });
    return result;
  }

  browserReadiness() {
    if (this.drainRequested || this.shutdownRequested) return 'draining';
    if (this.browserExecutor?.profileBusy?.()) return 'profile_busy';
    const check = getState(this.db, 'goofishReadiness');
    return check?.profileId === (this.goofishProfileId || this.facebookProfileId) && check.validUntil > Date.now()
      ? check.readiness : 'unknown';
  }

  // A blocked profile (signed out, challenge, access blocked) waits longer after each
  // block in a row: 1, 2, 4, 8, 16, 32 minutes, then at most an hour, so a worker does not
  // keep poking a site that is challenging it. Success starts over; "Resume" from the
  // dashboard (or retryBlockedNow) clears the wait at once.
  rememberBrowserReadiness(readiness) {
    const profileId = this.goofishProfileId || this.facebookProfileId;
    const previous = getState(this.db, 'goofishReadiness');
    const streak = readiness === 'blocked'
      ? (previous?.profileId === profileId ? (previous.blockedStreak || 0) + 1 : 1)
      : 0;
    setState(this.db, 'goofishReadiness', {
      profileId,
      readiness,
      blockedStreak: streak,
      validUntil: Date.now() + (readiness === 'ready' ? 30 * 60_000 : blockedWaitMs(streak)),
    });
  }

  retryBlockedNow() {
    const check = getState(this.db, 'goofishReadiness');
    if (check?.readiness !== 'blocked') return false;
    // keep the streak, so a block right after the manual retry continues the backoff
    setState(this.db, 'goofishReadiness', { ...check, readiness: 'unknown', validUntil: 0 });
    return true;
  }

  // An idle worker's claim waits on the host (a long poll) up to this long, and is
  // answered the moment there is a task or a command for it.
  get taskWaitMs() {
    return Number.isFinite(this.options.taskWaitMs) ? this.options.taskWaitMs : 20_000;
  }

  taskLease(attempt, action, input = {}) {
    return this.api.taskLease(this.sessionId, {
      workerId: this.options.workerId, leaseId: attempt?.leaseId,
      ...(!attempt && { readiness: this.browserReadiness() }), ...input,
    }, attempt?.task?.taskId, action);
  }

  async publishTaskCompletion(completion) {
    const { attempt, output } = completion;
    try {
      if (output.defer) {
        const result = await this.taskLease(attempt, 'defer', { reason: output.defer });
        setState(this.db, 'goofishTaskCompletion', null);
        return result.attempt;
      }
      if (output.error == null && !completion.syncing) {
        await this.taskLease(attempt, 'sync');
        completion.syncing = true;
        setState(this.db, 'goofishTaskCompletion', completion);
      }
      let result;
      try {
        result = await this.taskLease(attempt, 'finish', output);
      } catch (error) {
        if (output.error != null || ![400, 413].includes(error.status)) throw error;
        result = await this.taskLease(attempt, 'finish', { error: error.message });
      }
      setState(this.db, 'goofishTaskCompletion', null);
      return result.attempt;
    } catch (error) {
      if (error.body?.error?.code === 'stale_task_lease') {
        setState(this.db, 'goofishTaskCompletion', null);
        return { status: 'lease_lost', task: attempt.task };
      }
      throw error;
    }
  }

  async executeLeasedBrowserTask(task, leaseId) {
    if (task.taskType === 'resolve_backlog_listing') {
      const detail = await this.browserExecutor.resolve(task.payload.listing);
      return { detail, result: { listingId: task.entityId, availability: detail.listingContent.availabilityStatus } };
    }
    if (task.taskType !== 'collect_search_results') throw new Error('Unsupported task type.');
    const facebook = ['facebook_homepage', 'facebook_search'].includes(task.strategy);
    const executor = facebook ? this.facebook : this.goofish;
    if (!executor) throw new Error(`This worker cannot run ${task.strategy || 'this'} tasks.`);
    const paths = this.collectorAdapterPaths(facebook ? task.strategy : 'goofish_search');
    const adapterRunId = `leased-${facebook ? 'facebook' : 'goofish'}:${leaseId}`;
    await fs.promises.mkdir(path.dirname(paths.adapterDbPath), { recursive: true });
    const { cycleSummary } = await executor.run([
      ...task.payload.adapterArgs,
      '--db-path', paths.adapterDbPath,
      '--worker-id', adapterRunId,
      '--log-file', paths.logFile,
      '--snapshot-file', paths.snapshotFile,
      '--once',
    ]);
    const { listingEvents } = readCollectorRunEvents(paths.adapterDbPath, adapterRunId);
    const observations = listingEvents.map((event) => ({
      listingId: event.listingId,
      query: String(event.payload.sourceKeyword || '').slice(0, 300),
      title: String(event.payload.cardTitle || '').slice(0, 500),
      text: String(event.payload.cardText || '').slice(0, 1200),
      price: String(event.payload.price || '').slice(0, 100),
      rank: event.payload.rank,
    }));
    if (observations.length !== cycleSummary.totalCollected) {
      throw new Error('Collected listings are missing from the worker event store.');
    }
    return { observations, result: { count: observations.length, stopReason: cycleSummary.collectionStats.stopReason } };
  }

  async runLeasedBrowserTask(attempt) {
    const task = normalizeTaskEnvelope(attempt.task);
    if (this.drainRequested || this.shutdownRequested) {
      const completion = { attempt, output: { defer: 'draining' } };
      setState(this.db, 'goofishTaskCompletion', completion);
      return this.publishTaskCompletion(completion);
    }
    try {
      await this.taskLease(attempt, 'start');
    } catch (error) {
      if (error.body?.error?.code === 'stale_task_lease') return { status: 'lease_lost', task };
      throw error;
    }
    // Readiness is the profile's standing on its own site: a public Facebook resolve run by
    // a Goofish worker says nothing about its Goofish sign-in.
    const ownSite = String(task.strategy || '').startsWith(this.goofish ? 'goofish' : 'facebook');
    let renewal;
    let leaseLost = false;
    const timer = setInterval(() => {
      if (renewal || leaseLost) return;
      renewal = this.taskLease(attempt, 'renew').catch((error) => {
        if (error.body?.error?.code === 'stale_task_lease') leaseLost = true;
      }).finally(() => { renewal = null; });
    }, 30_000);
    try {
      let output;
      try {
        output = await this.executeLeasedBrowserTask(task, attempt.leaseId);
        if (ownSite && (output.detail || output.observations?.length)) this.rememberBrowserReadiness('ready');
      } catch (error) {
        const blocked = error.stopsRun || ['auth_required', 'no_results_signed_out', 'challenge', 'access_blocked'].includes(error.collectorStopReason);
        if (blocked && ownSite) this.rememberBrowserReadiness('blocked');
        output = error.code === 'CHROME_PROFILE_BUSY' ? { defer: 'profile_busy' } : {
          error: error.message || String(error),
          retryable: !['LISTING_UNAVAILABLE', 'DETAIL_INACCESSIBLE'].includes(error.code),
        };
      }
      if (leaseLost) return { status: 'lease_lost', task };
      const completion = { attempt, output };
      setState(this.db, 'goofishTaskCompletion', completion);
      return await this.publishTaskCompletion(completion);
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }

  async whileWorking(execute) {
    let heartbeat;
    let controls;
    const tick = () => {
      if (!heartbeat) {
        heartbeat = this.sendHeartbeat(this.shutdownRequested ? 'stopping' : this.drainRequested ? 'draining' : 'working')
          .catch(() => null).finally(() => { heartbeat = null; });
      }
    };
    const poll = () => {
      if (!controls) {
        controls = this.pollCommands({ controlsOnly: true })
          .catch(() => null).finally(() => { controls = null; });
      }
    };
    tick();
    const heartbeatTimer = setInterval(tick, this.options.heartbeatIntervalMs || 30000);
    const controlTimer = setInterval(poll, this.options.pollIntervalMs || 5000);
    try {
      return await execute();
    } finally {
      clearInterval(heartbeatTimer);
      clearInterval(controlTimer);
      await Promise.all([heartbeat, controls]);
    }
  }

  async runOnce() {
    const registration = await this.registerSession();
    await this.sendHeartbeat(this.shutdownRequested ? 'stopping'
      : this.drainRequested ? 'draining' : registration.resumed ? 'idle' : 'starting');
    await this.syncPendingUploads({ drainAll: true });
    await this.syncPendingCommandAcks();
    const pendingTask = this.browserExecutor && getState(this.db, 'goofishTaskCompletion');
    if (pendingTask?.attempt && pendingTask.output) await this.publishTaskCompletion(pendingTask);
    if ((this.browserExecutor && !this.savedSession.resumeControl)
      || (this.goofish && (!this.savedSession.leasedGoofishResolve || !this.savedSession.publicFacebookResolve
        || this.savedSession.goofishProfileId !== this.goofishProfileId))
      || (this.facebook && (!this.savedSession.leasedFacebookResolve || !this.savedSession.leasedFacebookCollect
        || this.savedSession.facebookProfileId !== this.facebookProfileId))) {
      // Finish syncing the old protocol session before registering its replacement.
      this.sessionId = '';
      await this.registerSession();
    }
    const commands = await this.pollCommands({ controlsOnly: Boolean(this.facebook) });
    const executableCommands = commands;
    const commandResults = [];
    for (const command of executableCommands) {
      if (this.drainRequested || this.shutdownRequested || this.browserExecutor?.profileBusy?.()) break;
      commandResults.push(await this.whileWorking(() => command.commandType === 'execute_task'
        ? this.executeTaskCommand(command)
        : this.executeCollectorCommand(command)));
    }
    if (executableCommands.length > 0) {
      if (this.browserExecutor && ['draining', 'profile_busy'].includes(this.browserReadiness())) await this.taskLease();
      await this.sendHeartbeat(this.shutdownRequested ? 'stopping' : this.drainRequested ? 'draining' : 'idle');
      return {
        sessionId: this.sessionId,
        commands,
        commandResults,
        claims: [],
        claimResults: [],
        drainRequested: this.drainRequested,
        backpressure: null,
      };
    }
    if (isCollectorRuntime(this.options) && !this.drainRequested && !this.shutdownRequested && !this.browserExecutor) {
      const collectorResult = await this.whileWorking(() => this.executeCollectorAdapterRun());
      await this.sendHeartbeat(this.shutdownRequested ? 'stopping' : this.drainRequested ? 'draining' : 'idle');
      return {
        sessionId: this.sessionId,
        commands,
        claims: [],
        claimResults: [],
        commandResults,
        collectorResult,
        drainRequested: this.drainRequested,
        backpressure: null,
      };
    }
    if (this.browserExecutor) {
      let taskResult = null;
      const waitMs = this.options.once || this.drainRequested ? 0 : this.taskWaitMs;
      const { attempt, waited } = await this.taskLease(null, undefined, waitMs ? { waitMs } : {});
      // The host held the claim until there was work or a command (or the wait ran out), so
      // go straight round again; after a task, too, so queued work runs back to back. A host
      // that does not hold claims answers without "waited", and the usual pause applies.
      this.skipPause = Boolean(attempt || waited);
      if (attempt) taskResult = await this.whileWorking(() => this.runLeasedBrowserTask(attempt));
      if (this.browserReadiness() === 'draining' || (attempt && ['blocked', 'profile_busy'].includes(this.browserReadiness()))) {
        // Tells the host this worker's new readiness. A blocked worker may still be handed
        // work it can do signed out (a public Facebook listing): run it, never drop a lease.
        const next = await this.taskLease();
        if (next?.attempt) {
          taskResult = await this.whileWorking(() => this.runLeasedBrowserTask(next.attempt));
          this.skipPause = true;
        }
      }
      await this.sendHeartbeat(this.shutdownRequested ? 'stopping' : this.drainRequested ? 'draining' : 'idle');
      return { sessionId: this.sessionId, taskResult, drainRequested: this.drainRequested };
    }
    const claimsResult = await this.claimWork();
    const claimResults = [];
    for (const claim of claimsResult.claims || []) {
      claimResults.push(await this.executeClaim(claim));
    }
    await this.sendHeartbeat(this.shutdownRequested ? 'stopping' : this.drainRequested ? 'draining' : 'idle');
    return {
      sessionId: this.sessionId,
      commands,
      claims: claimsResult.claims || [],
      commandResults,
      claimResults,
      drainRequested: this.drainRequested || claimsResult.drainRequested === true,
      backpressure: claimsResult.backpressure || null,
    };
  }

  async runContinuous() {
    let transientFailures = 0;
    while (!this.shutdownRequested) {
      try {
        await this.runOnce();
        transientFailures = 0;
        setState(this.db, 'connection', { state: 'online', updatedAt: new Date().toISOString() });
      } catch (error) {
        if (!isTransientRemoteError(error)) {
          throw error;
        }
        transientFailures += 1;
        setState(this.db, 'connection', {
          state: 'offline',
          updatedAt: new Date().toISOString(),
          transientFailures,
          lastError: error.message || String(error),
        });
      }
      if (this.options.once || this.shutdownRequested) break;
      const skipPause = this.skipPause;
      this.skipPause = false;
      if (skipPause) continue;
      try {
        await delay(this.options.pollIntervalMs, undefined, { signal: this.shutdownSignal.signal });
      } catch (error) {
        if (error.name !== 'AbortError' || !this.shutdownRequested) throw error;
      }
    }
    return {
      sessionId: this.sessionId,
      stopped: true,
    };
  }
}

async function run(options, { handleSignals = false } = {}) {
  const runtime = new RemoteWorkerRuntime(options);
  const stop = () => runtime.requestShutdown();
  if (handleSignals) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  try {
    return await (options.once ? runtime.runOnce() : runtime.runContinuous());
  } finally {
    if (handleSignals) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    try {
      await runtime.browserExecutor?.close();
    } finally {
      runtime.close();
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await run(options, { handleSignals: true });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`remote_worker_runtime_done session=${result.sessionId} claims=${result.claims?.length || 0}\n`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message || error);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  loadWorkerToken,
  RemoteWorkerRuntime,
  collectorDbNameForStrategy,
  collectorScriptForStrategy,
  isCollectorRuntime,
  isTransientRemoteError,
  run,
  blockedWaitMs,
};
