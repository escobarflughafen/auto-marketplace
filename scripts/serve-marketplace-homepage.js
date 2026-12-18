const { summarizeListingPriceCounts, normalizeCountRows, sqlite: SQLITE_PRICE, postgres: POSTGRES_PRICE } = require('./marketplace-price-review');
const { createLocalWorkers, createLocalWorkersApi } = require('./marketplace-local-workers');
const { createLiveViewApi } = require('./marketplace-live-view');
const { createTaskHookRegistry } = require('./marketplace-task-hooks');
const { createSoldTrackerHook, resolveFailureOutcome, RESOLVE_RETRY_DELAY_MS } = require('./marketplace-sold-tracker-hook');
const { renderUiPageForRequest } = require('./marketplace-ui-strings');
const {
  buildFacebookExploreAdapterArgs,
  parseRandomWalksBetweenSeeds,
  parseSeedQueries,
} = require('./marketplace-facebook-explorer');
const {
  FACEBOOK_DEFAULT_AREA,
  VERIFIED_FACEBOOK_AREAS,
  facebookAreaFromUrl,
  normalizeFacebookArea,
  normalizeRadiusKm,
} = require('./marketplace-facebook-areas');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');
const { spawn } = require('child_process');

const {
  DEFAULT_DB_PATH,
  extractListingId,
  canonicalizeListingUrl,
  openMarketplaceHomepageDatabase,
  closeMarketplaceHomepageDatabase,
  getHomepageListingCounts,
  getHomepageListing,
  markHomepageListingGone,
  markHomepageListingFailed,
  getHomepageListingDescription,
  getLatestListingEvent,
  listRunEvents,
  listListingMedia,
  upsertHomepageListingWithStatus,
  upsertListingSearchKeyword,
  upsertSearchTitleBagKeyword,
  createPurchaseHistoryDocument,
  listPurchaseHistoryDocuments,
  getPurchaseHistoryDocument,
  upsertPurchaseHistoryRows,
  listPurchaseHistoryRows,
  upsertPurchaseHistoryListingLink,
  listPurchaseHistoryListingLinks,
  mergePurchaseHistoryDocuments,
  listPurchaseHistoryEvents,
  listEventRegistry,
  countEventRegistry,
  getEventRegistryEvent,
  appendListingEvent,
  getListingEvents,
  appendWorkflowEvent,
  insertWorkflowRun,
  runTransaction,
  updateWorkflowRun,
  getWorkflowRun,
  getWorkflowRunLive,
  listWorkflowRuns,
  listWorkerParameterProfiles,
  getWorkerParameterProfile,
  upsertWorkerParameterProfile,
  deleteWorkerParameterProfile,
  listSummaryQueryCards,
  upsertSummaryQueryCard,
  deleteSummaryQueryCard,
  listSavedQueries,
  upsertSavedQuery,
  setSavedQueryOverview,
  setSavedQueryPositions,
  deleteSavedQuery,
  resolveWorkerEventIdsForRun,
  listWorkerAuditEvents,
  getWorkerAuditEventStats,
  countBacklogCandidates,
  listBacklogCandidates,
  clearResolveQueueItems,
  markResolveQueueDispatched,
  refreshResolveQueueRunStatuses,
  listResolveQueueItems,
  listListingResolverAssignments,
  listResolveQueueEvents,
  getResolveQueueCounts,
  scanPurchaseHistoryListingMatches,
  listPurchaseHistoryMatchQueue,
  listRandomPurchaseHistoryMatches,
  countPurchaseHistoryMatchQueue,
  updatePurchaseHistoryMatchQueueStatus,
} = require('./marketplace-homepage-db');
const {
  buildListingsQuery,
  buildListingIdsQuery,
  buildCountQuery,
  buildListingsStatsQueries,
} = require('./marketplace-homepage-query');
const {
  buildListingIdsQuery: buildPostgresListingIdsQuery,
} = require('./marketplace-homepage-query-postgres');
const {
  completeLiteKql,
} = require('./lite-kql-authoring');
const {
  getMarketplaceLocationOptions,
} = require('./marketplace-utils');
const {
  parseCsv,
} = require('./marketplace-tier3-verdict-dry-run');
const {
  DEFAULT_CREDENTIALS_PATH,
  listCredentialProfiles,
  normalizeCredentialProfileId,
  setActiveCredentialProfile,
  upsertCredentialProfile,
} = require('./marketplace-profile-auth');
const {
  createWorkerScheduler,
} = require('./worker-scheduler');
const {
  appendWorkerCommand,
} = require('./marketplace-worker-command-channel');
const {
  normalizeTaskEnvelope,
  validateRemoteEventEnvelope,
  validateArtifactManifest,
} = require('./remote-worker-contracts');
const { buildDetailEventContent } = require('./marketplace-listing-events');
const { classifyErrorCode } = require('./marketplace-error-codes');
const { createServerErrorRecorder } = require('./marketplace-server-errors');
const { createMarketplaceWorkerEventsPostgresStore } = require('./marketplace-worker-events-postgres-store');
const { INACTIVE_STATUSES, classifyListingUrl, detailMediaItems, sharedListingContent, siteById, storeListingDetail } = require('./marketplace-sites');
const { EBAY_ITEM_URL, EBAY_LISTING_ID, buildEbayTask, ebayDetailRecord, isEbayStrategy, startEbayTaskWorker } = require('./marketplace-ebay-tasks');
const { buildItemTaskRequest } = require('./marketplace-item-tasks');
const { exportSavedQueriesYaml, parseSavedQueriesYaml, planSavedQueryDiff, planHasChanges } = require('./marketplace-saved-queries-yaml');
const { looksLikeLiteKql } = require('./lite-kql-parser');
const { planLiteKql } = require('./lite-kql-planner');
const { kqlStringLiteral } = require('./lite-kql-tokenizer');
const { createWatchlistStore, createWatchlistHook, WATCHLIST_SCOPE, SCHEDULE_DEFAULTS: WATCHLIST_SCHEDULE } = require('./marketplace-watchlist-store');
const { createEbayBrowseClient } = require('./ebay-browse-client');
const { planUrlIntake } = require('./marketplace-url-intake');
const { createMarketplaceHomepageListingsPostgresStore } = require('./marketplace-homepage-listings-postgres-store');
const { createMarketplaceListingMediaPostgresStore } = require('./marketplace-listing-media-postgres-store');
const { browserProfileId, previousLocalBrowserProfileId, profileReference } = require('./marketplace-task-profile');
const { openMarketplaceTaskStore } = require('./marketplace-task-store');
const { createMarketplaceTaskApi, normalizeTimeRule } = require('./marketplace-task-api');
const { createWorkersUiApi } = require('./routes/workers-ui-api');
const {
  parseWorkerAuthorization,
  timingSafeEqualText,
} = require('./remote-worker-auth');
const {
  validateWorkerEvent,
} = require('./marketplace-worker-events');
const {
  buildRemoteCommandId,
  createSqliteRemoteWorkerStore,
  getRemoteWorkerSession,
  parseSafeJsonObject,
  projectRemoteWorkerEvent,
  safeJson,
} = require('./remote-worker-sqlite-store');
const {
  createRemoteWorkerPostgresStore,
} = require('./remote-worker-postgres-store');
const {
  createMarketplacePostgresReader,
} = require('./marketplace-postgres-reader');

const FRONTEND_DIR = path.join(process.cwd(), 'frontend', 'marketplace-monitor');
const RESOLVE_BATCH_DIR = path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'resolve-batches');
const WORKER_SCREENSHOT_ROOT = path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'worker-screenshots');
const TASK_SCREENSHOT_ROOT = path.join(process.cwd(), 'artifacts', 'marketplace-homepage', 'task-screenshots');
const MAX_TASK_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const PERFORMANCE_REPORT_DIR = path.join(process.cwd(), 'output', 'perf');
const EVENT_REGISTRY_DEFAULT_LIMIT = 100;
const EVENT_REGISTRY_MAX_LIMIT = 500;
const EVENT_REGISTRY_ALL_SOURCE_WINDOW = 2500;
const TRADING_HISTORY_SCHEMA_PATH = path.join(process.cwd(), 'schemas', 'trading-history.schema.csv');
const PURCHASE_HISTORY_CSV_PATH = path.join(process.cwd(), 'output', 'trading-history.normalized.csv');
const DEFAULT_PURCHASE_HISTORY_DOCUMENT_ID = 'inventory-import';
const HISTORY_MATCH_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const HISTORY_MATCH_SCAN_BATCH_SIZE = 250;
const BACKLOG_STATUSES = new Set(['pending', 'error', 'processing']);
const MARKETPLACE_LOCATION_OPTIONS = getMarketplaceLocationOptions();
const AUTH_MODE_FIELD = {
  id: 'authMode',
  label: 'Authentication',
  kind: 'choice',
  defaultValue: 'credentials',
  options: [
    { value: 'credentials', label: 'Credentials required', args: ['--auth-mode', 'credentials'] },
    { value: 'required', label: 'Profile required', args: ['--auth-mode', 'required'] },
    { value: 'optional', label: 'Optional', args: ['--auth-mode', 'optional'] },
    { value: 'none', label: 'Unauthenticated', args: ['--auth-mode', 'none'] },
  ],
};
const CREDENTIAL_PROFILE_FIELD = {
  id: 'credentialsProfile',
  label: 'Credential',
  kind: 'choice',
  defaultValue: '',
  options: [],
};

function readFlagValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flagName}`);
  }

  return value;
}

function parseIntegerFlag(value, flagName, minimum = 0) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    throw new Error(`Expected ${flagName} to be an integer >= ${minimum}`);
  }

  return parsed;
}

function parseArgs(argv) {
  const options = {
    host: '127.0.0.1',
    port: 3080,
    dbPath: DEFAULT_DB_PATH,
    dbDialect: process.env.MARKETPLACE_DB_DIALECT || '',
    adminToken: process.env.MARKETPLACE_MONITOR_ADMIN_TOKEN || '',
    readOnlyToken: process.env.MARKETPLACE_MONITOR_READONLY_TOKEN || '',
    workerToken: process.env.MARKETPLACE_REMOTE_WORKER_TOKEN || process.env.MARKETPLACE_WORKER_TOKEN || '',
    remoteWorkerStoreMode: process.env.MARKETPLACE_REMOTE_WORKER_STORE || '',
    remoteWorkerPostgresUrl: process.env.MARKETPLACE_REMOTE_WORKER_POSTGRES_URL || '',
    listingReadStoreMode: process.env.MARKETPLACE_LISTING_READ_STORE || '',
    listingReadPostgresUrl: process.env.MARKETPLACE_LISTING_READ_POSTGRES_URL || '',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--host':
        options.host = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--port':
        options.port = parseIntegerFlag(readFlagValue(argv, index, arg), arg, 1);
        index += 1;
        break;
      case '--db-path':
        options.dbPath = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--db-dialect':
        options.dbDialect = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--admin-token':
        options.adminToken = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--read-only-token':
      case '--readonly-token':
        options.readOnlyToken = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--remote-worker-store':
        options.remoteWorkerStoreMode = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--remote-worker-postgres':
        options.remoteWorkerStoreMode = 'postgres';
        break;
      case '--remote-worker-postgres-url':
        options.remoteWorkerPostgresUrl = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--listing-read-store':
        options.listingReadStoreMode = readFlagValue(argv, index, arg);
        index += 1;
        break;
      case '--listing-read-postgres':
        options.listingReadStoreMode = 'postgres';
        break;
      case '--listing-read-postgres-url':
        options.listingReadPostgresUrl = readFlagValue(argv, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.adminToken ||= generateAccessToken();
  options.readOnlyToken ||= generateAccessToken();
  if (options.adminToken === options.readOnlyToken) {
    throw new Error('Admin and read-only tokens must be different');
  }

  return options;
}

function generateAccessToken() {
  return crypto.randomBytes(24).toString('base64url');
}

const WORKFLOWS = {
  'home-collect': {
    label: 'Homepage Collector',
    script: 'marketplace:home:collect',
    source: 'facebook',
    workerType: 'collector',
    strategy: 'feed',
    fields: [
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      {
        id: 'collectionMode',
        label: 'Collection mode',
        kind: 'choice',
        defaultValue: 'feed',
        options: [
          { value: 'feed', label: 'Homepage feed', args: [] },
          { value: 'keywords', label: 'Keyword targets', args: [] },
        ],
      },
      {
        id: 'keywordTargets',
        label: 'Keyword targets',
        kind: 'textarea',
        editor: 'keywordTargets',
        flag: '--keyword-targets',
        defaultValue: '',
        activeWhen: { field: 'collectionMode', equals: 'keywords' },
      },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'location', label: 'Location', kind: 'text', flag: '--location', defaultValue: '', options: MARKETPLACE_LOCATION_OPTIONS },
      { id: 'radiusMiles', label: 'Radius (miles)', kind: 'number', flag: '--radius-miles', defaultValue: '', min: 1 },
      { id: 'refreshSeconds', label: 'Refresh every (seconds)', kind: 'number', flag: '--refresh-seconds', defaultValue: 30, min: 1 },
      { id: 'refreshJitterMin', label: 'Refresh jitter low', kind: 'number', flag: '--refresh-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'refreshJitterMax', label: 'Refresh jitter high', kind: 'number', flag: '--refresh-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 120, min: 1 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
    ],
  },
  'search-explore': {
    label: 'Search Explorer',
    script: 'marketplace:search:explore',
    source: 'facebook',
    workerType: 'collector',
    strategy: 'explorer',
    fields: [
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      {
        id: 'queryMode',
        label: 'Query mode',
        kind: 'choice',
        defaultValue: 'single',
        options: [
          { value: 'single', label: 'Single query', args: [] },
          { value: 'list', label: 'Keyword list', args: [] },
        ],
      },
      { id: 'query', label: 'Search query', kind: 'text', flag: '--query', defaultValue: 'pentax', activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'queryTargets', label: 'Keyword price targets', kind: 'textarea', editor: 'searchQueryTargets', flag: '--query-targets', defaultValue: '', activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'randomWalksBetweenSeeds', label: 'Random walks between entries', kind: 'number', flag: '--random-walks-between-seeds', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'location', label: 'Location', kind: 'text', flag: '--location', defaultValue: '', options: MARKETPLACE_LOCATION_OPTIONS },
      { id: 'radiusMiles', label: 'Radius (miles)', kind: 'number', flag: '--radius-miles', defaultValue: '', min: 1 },
      { id: 'minPrice', label: 'Min price', kind: 'number', flag: '--min-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPrice', label: 'Max price', kind: 'number', flag: '--max-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'daysSinceListed', label: 'Listed within days', kind: 'number', flag: '--days-since-listed', defaultValue: '', min: 1 },
      { id: 'itemCondition', label: 'Condition filter', kind: 'text', flag: '--item-condition', defaultValue: '' },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'refreshSeconds', label: 'Refresh every (seconds)', kind: 'number', flag: '--refresh-seconds', defaultValue: 30, min: 1 },
      { id: 'refreshJitterMin', label: 'Refresh jitter low', kind: 'number', flag: '--refresh-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'refreshJitterMax', label: 'Refresh jitter high', kind: 'number', flag: '--refresh-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 120, min: 1 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
    ],
  },
  'ebay-search-collect': {
    label: 'eBay Search Collector',
    script: 'marketplace:ebay:search:collect',
    source: 'ebay',
    workerType: 'collector',
    strategy: 'search',
    fields: [
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      {
        id: 'queryMode',
        label: 'Query mode',
        kind: 'choice',
        defaultValue: 'single',
        options: [
          { value: 'single', label: 'Single query', args: [] },
          { value: 'list', label: 'Keyword list', args: [] },
        ],
      },
      { id: 'query', label: 'Search query', kind: 'text', flag: '--query', defaultValue: 'pentax 67 105', activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'queryTargets', label: 'Keyword price targets', kind: 'textarea', editor: 'searchQueryTargets', flag: '--query-targets', defaultValue: '', activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'minPrice', label: 'Min price', kind: 'number', flag: '--min-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPrice', label: 'Max price', kind: 'number', flag: '--max-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPages', label: 'Max pages', kind: 'number', flag: '--max-pages', defaultValue: 3, min: 1 },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'maxItems', label: 'Max items', kind: 'number', flag: '--max-items', defaultValue: '', min: 1, activeWhen: { field: 'collectAll', equals: false } },
      { id: 'pageDelaySeconds', label: 'Delay after page load (seconds)', kind: 'number', flag: '--page-delay-seconds', defaultValue: 5, min: 0 },
      { id: 'refreshSeconds', label: 'Refresh every (seconds)', kind: 'number', flag: '--refresh-seconds', defaultValue: 300, min: 1 },
      { id: 'refreshJitterMin', label: 'Refresh jitter low', kind: 'number', flag: '--refresh-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'refreshJitterMax', label: 'Refresh jitter high', kind: 'number', flag: '--refresh-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 120, min: 1 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
    ],
  },
  'goofish-search-explore': {
    label: 'Goofish Search Explorer',
    script: 'marketplace:goofish:search:explore',
    source: 'goofish',
    workerType: 'collector',
    strategy: 'search',
    fields: [
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'gui',
        options: [
          { value: 'gui', label: 'GUI auto', args: ['--browser-mode', 'gui'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
          { value: 'xvfb', label: 'Linux Xvfb', args: ['--browser-mode', 'xvfb'] },
          { value: 'headless', label: 'Headless', args: ['--headless'] },
        ],
      },
      {
        id: 'queryMode',
        label: 'Query mode',
        kind: 'choice',
        defaultValue: 'single',
        options: [
          { value: 'single', label: 'Single query', args: [] },
          { value: 'list', label: 'Keyword list', args: [] },
        ],
      },
      { id: 'query', label: 'Search query', kind: 'text', flag: '--query', defaultValue: 'pentax 67', activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'queryTargets', label: 'Keyword price targets', kind: 'textarea', editor: 'searchQueryTargets', flag: '--query-targets', defaultValue: '', activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'searchEntryMode', label: 'Search entry', kind: 'choice', defaultValue: 'homepage', options: [
        { value: 'homepage', label: 'Homepage search', args: ['--homepage-search'] },
        { value: 'direct', label: 'Direct search URL', args: ['--direct-search'] },
      ] },
      { id: 'minPrice', label: 'Min price', kind: 'number', flag: '--min-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPrice', label: 'Max price', kind: 'number', flag: '--max-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPages', label: 'Max pages', kind: 'number', flag: '--max-pages', defaultValue: 1, min: 1 },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'maxItems', label: 'Max items', kind: 'number', flag: '--max-items', defaultValue: '', min: 1, activeWhen: { field: 'collectAll', equals: false } },
      { id: 'pageDelaySeconds', label: 'Delay after search submit (seconds)', kind: 'number', flag: '--page-delay-seconds', defaultValue: 8, min: 0 },
      { id: 'refreshSeconds', label: 'Refresh every (seconds)', kind: 'number', flag: '--refresh-seconds', defaultValue: 300, min: 1 },
      { id: 'refreshJitterMin', label: 'Refresh jitter low', kind: 'number', flag: '--refresh-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'refreshJitterMax', label: 'Refresh jitter high', kind: 'number', flag: '--refresh-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 180, min: 1 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
    ],
  },
  'backlog-resolve': {
    label: 'Resolve Pending Backlog',
    script: 'marketplace:home:process',
    source: 'facebook',
    workerType: 'resolver',
    strategy: 'filtered',
    fields: [
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      { id: 'drain', label: 'Drain eligible backlog then exit', kind: 'boolean', flag: '--drain', defaultValue: true },
      { id: 'batchSize', label: 'Batch size', kind: 'number', flag: '--batch-size', defaultValue: 5, min: 1 },
      { id: 'limit', label: 'Max items for this run', kind: 'number', flag: '--limit', defaultValue: 50, min: 0 },
      {
        id: 'statusFilter',
        label: 'Queue status',
        kind: 'choice',
        defaultValue: 'pending',
        options: [
          { value: 'pending', label: 'Pending only', args: ['--status-filter', 'pending'] },
          { value: 'all', label: 'All eligible', args: ['--status-filter', 'all'] },
          { value: 'error', label: 'Retry errors', args: ['--status-filter', 'error'] },
          { value: 'processing', label: 'Stale processing', args: ['--status-filter', 'processing'] },
          { value: 'sold', label: 'Sold rows', args: ['--status-filter', 'sold'] },
          { value: 'pending_sale', label: 'Pending-sale rows', args: ['--status-filter', 'pending_sale'] },
        ],
      },
      {
        id: 'sourceFilter',
        label: 'Source',
        kind: 'choice',
        defaultValue: '',
        options: [
          { value: '', label: 'All sources', args: [] },
          { value: 'homepage', label: 'Homepage', args: ['--source-filter', 'homepage'] },
          { value: 'search', label: 'Search', args: ['--source-filter', 'search'] },
          { value: 'goofish', label: 'Goofish (闲鱼)', args: ['--source-filter', 'goofish'] },
        ],
      },
      { id: 'keywordFilter', label: 'Keyword filter', kind: 'text', flag: '--keyword-filter', defaultValue: '' },
      {
        id: 'backlogOrder',
        label: 'Backlog start',
        kind: 'choice',
        defaultValue: 'priority',
        options: [
          { value: 'priority', label: 'Priority index', args: ['--backlog-order', 'priority'] },
          { value: 'rank', label: 'Rank index', args: ['--backlog-order', 'rank'] },
          { value: 'latest', label: 'Latest first', args: ['--backlog-order', 'latest'] },
          { value: 'earliest', label: 'Earliest first', args: ['--backlog-order', 'earliest'] },
        ],
      },
      {
        id: 'seenTimeField',
        label: 'Time index',
        kind: 'choice',
        defaultValue: 'last_seen',
        options: [
          { value: 'last_seen', label: 'Last seen', args: ['--seen-time-field', 'last_seen'] },
          { value: 'first_seen', label: 'First seen', args: ['--seen-time-field', 'first_seen'] },
        ],
      },
      { id: 'seenAfter', label: 'Seen after', kind: 'text', flag: '--seen-after', defaultValue: '' },
      { id: 'seenBefore', label: 'Seen before', kind: 'text', flag: '--seen-before', defaultValue: '' },
      { id: 'maxAttempts', label: 'Max attempts', kind: 'number', flag: '--max-attempts', defaultValue: 5, min: 1 },
      { id: 'retryDelaySeconds', label: 'Retry after (seconds)', kind: 'number', flag: '--retry-delay-seconds', defaultValue: 300, min: 0 },
      { id: 'itemDelaySeconds', label: 'Delay between items', kind: 'number', flag: '--item-delay-seconds', defaultValue: 8, min: 0, step: 0.5 },
      { id: 'itemJitterMin', label: 'Item delay jitter low', kind: 'number', flag: '--item-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'itemJitterMax', label: 'Item delay jitter high', kind: 'number', flag: '--item-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'resolveInactive', label: 'Resolve sold/pending signals', kind: 'boolean', flag: '--resolve-inactive', defaultValue: false },
      { id: 'workerId', label: 'Worker id', kind: 'text', flag: '--worker-id', defaultValue: '' },
    ],
  },
  'backlog-worker': {
    label: 'Continuous Backlog Worker',
    script: 'marketplace:home:process',
    source: 'facebook',
    workerType: 'resolver',
    strategy: 'queue',
    fields: [
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      { id: 'batchSize', label: 'Batch size', kind: 'number', flag: '--batch-size', defaultValue: 1, min: 1 },
      { id: 'pollIntervalSeconds', label: 'Check for work every (seconds)', kind: 'number', flag: '--poll-interval-seconds', defaultValue: 30, min: 1 },
      { id: 'pollJitterMin', label: 'Poll jitter low', kind: 'number', flag: '--poll-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'pollJitterMax', label: 'Poll jitter high', kind: 'number', flag: '--poll-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'limit', label: 'Max items per cycle', kind: 'number', flag: '--limit', defaultValue: '', min: 0 },
      {
        id: 'statusFilter',
        label: 'Queue status',
        kind: 'choice',
        defaultValue: 'pending',
        options: [
          { value: 'pending', label: 'Pending only', args: ['--status-filter', 'pending'] },
          { value: 'all', label: 'All eligible', args: ['--status-filter', 'all'] },
          { value: 'error', label: 'Retry errors', args: ['--status-filter', 'error'] },
          { value: 'processing', label: 'Stale processing', args: ['--status-filter', 'processing'] },
          { value: 'sold', label: 'Sold rows', args: ['--status-filter', 'sold'] },
          { value: 'pending_sale', label: 'Pending-sale rows', args: ['--status-filter', 'pending_sale'] },
        ],
      },
      {
        id: 'sourceFilter',
        label: 'Source',
        kind: 'choice',
        defaultValue: '',
        options: [
          { value: '', label: 'All sources', args: [] },
          { value: 'homepage', label: 'Homepage', args: ['--source-filter', 'homepage'] },
          { value: 'search', label: 'Search', args: ['--source-filter', 'search'] },
          { value: 'goofish', label: 'Goofish (闲鱼)', args: ['--source-filter', 'goofish'] },
        ],
      },
      { id: 'keywordFilter', label: 'Keyword filter', kind: 'text', flag: '--keyword-filter', defaultValue: '' },
      {
        id: 'backlogOrder',
        label: 'Backlog start',
        kind: 'choice',
        defaultValue: 'priority',
        options: [
          { value: 'priority', label: 'Priority index', args: ['--backlog-order', 'priority'] },
          { value: 'rank', label: 'Rank index', args: ['--backlog-order', 'rank'] },
          { value: 'latest', label: 'Latest first', args: ['--backlog-order', 'latest'] },
          { value: 'earliest', label: 'Earliest first', args: ['--backlog-order', 'earliest'] },
        ],
      },
      {
        id: 'seenTimeField',
        label: 'Time index',
        kind: 'choice',
        defaultValue: 'last_seen',
        options: [
          { value: 'last_seen', label: 'Last seen', args: ['--seen-time-field', 'last_seen'] },
          { value: 'first_seen', label: 'First seen', args: ['--seen-time-field', 'first_seen'] },
        ],
      },
      { id: 'seenAfter', label: 'Seen after', kind: 'text', flag: '--seen-after', defaultValue: '' },
      { id: 'seenBefore', label: 'Seen before', kind: 'text', flag: '--seen-before', defaultValue: '' },
      { id: 'maxAttempts', label: 'Max attempts', kind: 'number', flag: '--max-attempts', defaultValue: 5, min: 1 },
      { id: 'retryDelaySeconds', label: 'Retry after (seconds)', kind: 'number', flag: '--retry-delay-seconds', defaultValue: 300, min: 0 },
      { id: 'itemDelaySeconds', label: 'Delay between items', kind: 'number', flag: '--item-delay-seconds', defaultValue: 8, min: 0, step: 0.5 },
      { id: 'itemJitterMin', label: 'Item delay jitter low', kind: 'number', flag: '--item-jitter-min', defaultValue: 0.5, min: 0, step: 0.1 },
      { id: 'itemJitterMax', label: 'Item delay jitter high', kind: 'number', flag: '--item-jitter-max', defaultValue: 1.5, min: 0, step: 0.1 },
      { id: 'resolveInactive', label: 'Resolve sold/pending signals', kind: 'boolean', flag: '--resolve-inactive', defaultValue: false },
      { id: 'workerId', label: 'Worker id', kind: 'text', flag: '--worker-id', defaultValue: '' },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
    ],
  },
  'backlog-indexer': {
    label: 'Backlog Indexer',
    script: 'marketplace:home:index',
    source: 'internal',
    workerType: 'backlog_indexer',
    strategy: 'resolved_metadata',
    deprecated: true,
    deprecationReason: 'Legacy direct-DB worker. Prefer the remote backlog indexer runtime for new deployments.',
    replacementWorkflowId: 'remote-backlog-indexer',
    fields: [
      { id: 'limit', label: 'Batch size', kind: 'number', flag: '--limit', defaultValue: 250, min: 1 },
      { id: 'pollIntervalSeconds', label: 'Check for work every (seconds)', kind: 'number', flag: '--poll-interval-seconds', defaultValue: 300, min: 1 },
      { id: 'pollJitterMin', label: 'Poll jitter low', kind: 'number', flag: '--poll-jitter-min', defaultValue: 0.8, min: 0, step: 0.1 },
      { id: 'pollJitterMax', label: 'Poll jitter high', kind: 'number', flag: '--poll-jitter-max', defaultValue: 1.2, min: 0, step: 0.1 },
      { id: 'allRows', label: 'Re-index all resolved rows', kind: 'boolean', flag: '--all', defaultValue: false },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
      { id: 'workerId', label: 'Worker id', kind: 'text', flag: '--worker-id', defaultValue: '' },
    ],
  },
  'remote-backlog-indexer': {
    label: 'Remote Backlog Indexer',
    script: 'remote-worker',
    source: 'internal',
    workerType: 'remote_worker',
    strategy: 'backlog_indexer',
    runtimeModel: 'remote_outbox',
    fields: [
      { id: 'hostUrl', label: 'Host API URL', kind: 'text', flag: '--host-url', defaultValue: '' },
      {
        id: 'remoteWorkerType',
        label: 'Remote worker type',
        kind: 'choice',
        defaultValue: 'backlog_indexer',
        options: [
          { value: 'backlog_indexer', label: 'Backlog Indexer', args: ['--worker-type', 'backlog_indexer'] },
        ],
      },
      {
        id: 'remoteStrategy',
        label: 'Strategy',
        kind: 'choice',
        defaultValue: 'resolved_metadata',
        options: [
          { value: 'resolved_metadata', label: 'Resolved metadata', args: ['--strategy', 'resolved_metadata'] },
        ],
      },
      { id: 'sourceId', label: 'Source id', kind: 'text', flag: '--source-id', defaultValue: 'host-managed-remote-worker' },
      { id: 'capacity', label: 'Claim capacity', kind: 'number', flag: '--capacity', defaultValue: 1, min: 1, max: 5 },
      { id: 'batchSize', label: 'Claim batch size', kind: 'number', flag: '--batch-size', defaultValue: 10, min: 1, max: 100 },
      { id: 'pollIntervalMs', label: 'Poll interval (ms)', kind: 'number', flag: '--poll-interval-ms', defaultValue: 5000, min: 1000 },
      { id: 'heartbeatIntervalMs', label: 'Heartbeat interval (ms)', kind: 'number', flag: '--heartbeat-interval-ms', defaultValue: 30000, min: 5000 },
      { id: 'maxPendingArtifactBytes', label: 'Artifact backpressure bytes', kind: 'number', flag: '--max-pending-artifact-bytes', defaultValue: 1073741824, min: 0 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
      { id: 'localDbPath', label: 'Local worker DB path', kind: 'text', flag: '--local-db', defaultValue: '' },
    ],
  },
  'remote-home-collect': {
    label: 'Remote Homepage Collector',
    script: 'remote-worker',
    source: 'facebook',
    workerType: 'remote_worker',
    strategy: 'feed',
    runtimeModel: 'remote_outbox',
    fields: [
      { id: 'hostUrl', label: 'Host API URL', kind: 'text', flag: '--host-url', defaultValue: '' },
      { id: 'remoteWorkerType', label: 'Remote worker type', kind: 'choice', defaultValue: 'collector', options: [
        { value: 'collector', label: 'Collector', args: ['--worker-type', 'collector'] },
      ] },
      { id: 'remoteStrategy', label: 'Strategy', kind: 'choice', defaultValue: 'feed', options: [
        { value: 'feed', label: 'Homepage feed', args: ['--strategy', 'feed'] },
      ] },
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      { id: 'browserMode', label: 'Browser mode', kind: 'choice', defaultValue: 'headless', options: [
        { value: 'headless', label: 'Headless', args: ['--headless'] },
        { value: 'headed', label: 'Headed', args: ['--headed'] },
      ] },
      { id: 'collectionMode', label: 'Collection mode', kind: 'choice', defaultValue: 'feed', options: [
        { value: 'feed', label: 'Homepage feed', args: [] },
        { value: 'keywords', label: 'Keyword targets', args: [] },
      ] },
      { id: 'keywordTargets', label: 'Keyword targets', kind: 'textarea', editor: 'keywordTargets', flag: '--keyword-targets', defaultValue: '', activeWhen: { field: 'collectionMode', equals: 'keywords' } },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'location', label: 'Location', kind: 'text', flag: '--location', defaultValue: '', options: MARKETPLACE_LOCATION_OPTIONS },
      { id: 'radiusMiles', label: 'Radius (miles)', kind: 'number', flag: '--radius-miles', defaultValue: '', min: 1 },
      { id: 'maxItems', label: 'Max items', kind: 'number', flag: '--max-items', defaultValue: 10, min: 1, activeWhen: { field: 'collectAll', equals: false } },
      { id: 'firstLoadOnly', label: 'First load only', kind: 'boolean', flag: '--first-load-only', defaultValue: false },
      { id: 'initialLoadWaitMs', label: 'Initial wait (ms)', kind: 'number', flag: '--initial-load-wait-ms', defaultValue: 5000, min: 0 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 120, min: 1 },
      { id: 'pollIntervalMs', label: 'Remote poll interval (ms)', kind: 'number', flag: '--poll-interval-ms', defaultValue: 5000, min: 1000 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
      { id: 'localDbPath', label: 'Local worker DB path', kind: 'text', flag: '--local-db', defaultValue: '' },
    ],
  },
  'remote-search-explore': {
    label: 'Remote Search Explorer',
    script: 'remote-worker',
    source: 'facebook',
    workerType: 'remote_worker',
    strategy: 'explorer',
    runtimeModel: 'remote_outbox',
    fields: [
      { id: 'hostUrl', label: 'Host API URL', kind: 'text', flag: '--host-url', defaultValue: '' },
      { id: 'remoteWorkerType', label: 'Remote worker type', kind: 'choice', defaultValue: 'collector', options: [
        { value: 'collector', label: 'Collector', args: ['--worker-type', 'collector'] },
      ] },
      { id: 'remoteStrategy', label: 'Strategy', kind: 'choice', defaultValue: 'explorer', options: [
        { value: 'explorer', label: 'Search Explorer', args: ['--strategy', 'explorer'] },
      ] },
      AUTH_MODE_FIELD,
      CREDENTIAL_PROFILE_FIELD,
      { id: 'browserMode', label: 'Browser mode', kind: 'choice', defaultValue: 'headless', options: [
        { value: 'headless', label: 'Headless', args: ['--headless'] },
        { value: 'headed', label: 'Headed', args: ['--headed'] },
      ] },
      { id: 'queryMode', label: 'Query mode', kind: 'choice', defaultValue: 'single', options: [
        { value: 'single', label: 'Single query', args: [] },
        { value: 'list', label: 'Keyword list', args: [] },
      ] },
      { id: 'query', label: 'Search query', kind: 'text', flag: '--query', defaultValue: 'pentax', activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'queryTargets', label: 'Keyword price targets', kind: 'textarea', editor: 'searchQueryTargets', flag: '--query-targets', defaultValue: '', activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'randomWalksBetweenSeeds', label: 'Random walks between entries', kind: 'number', flag: '--random-walks-between-seeds', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'location', label: 'Location', kind: 'text', flag: '--location', defaultValue: '', options: MARKETPLACE_LOCATION_OPTIONS },
      { id: 'radiusMiles', label: 'Radius (miles)', kind: 'number', flag: '--radius-miles', defaultValue: '', min: 1 },
      { id: 'minPrice', label: 'Min price', kind: 'number', flag: '--min-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPrice', label: 'Max price', kind: 'number', flag: '--max-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'daysSinceListed', label: 'Listed within days', kind: 'number', flag: '--days-since-listed', defaultValue: '', min: 1 },
      { id: 'itemCondition', label: 'Condition filter', kind: 'text', flag: '--item-condition', defaultValue: '' },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'maxItems', label: 'Max items', kind: 'number', flag: '--max-items', defaultValue: 50, min: 1, activeWhen: { field: 'collectAll', equals: false } },
      { id: 'firstLoadOnly', label: 'First load only', kind: 'boolean', flag: '--first-load-only', defaultValue: false },
      { id: 'initialLoadWaitMs', label: 'Initial wait (ms)', kind: 'number', flag: '--initial-load-wait-ms', defaultValue: 5000, min: 0 },
      { id: 'maxRuntimeSeconds', label: 'Run window (seconds)', kind: 'number', flag: '--max-runtime-seconds', defaultValue: 120, min: 1 },
      { id: 'pollIntervalMs', label: 'Remote poll interval (ms)', kind: 'number', flag: '--poll-interval-ms', defaultValue: 5000, min: 1000 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
      { id: 'localDbPath', label: 'Local worker DB path', kind: 'text', flag: '--local-db', defaultValue: '' },
    ],
  },
  'remote-goofish-search-explore': {
    label: 'Remote Goofish Search Explorer',
    script: 'remote-worker',
    source: 'goofish',
    workerType: 'remote_worker',
    strategy: 'goofish_search',
    runtimeModel: 'remote_outbox',
    fields: [
      { id: 'hostUrl', label: 'Host API URL', kind: 'text', flag: '--host-url', defaultValue: '' },
      { id: 'remoteWorkerType', label: 'Remote worker type', kind: 'choice', defaultValue: 'collector', options: [
        { value: 'collector', label: 'Collector', args: ['--worker-type', 'collector'] },
      ] },
      { id: 'remoteStrategy', label: 'Strategy', kind: 'choice', defaultValue: 'goofish_search', options: [
        { value: 'goofish_search', label: 'Goofish Search', args: ['--strategy', 'goofish_search'] },
      ] },
      { id: 'browserMode', label: 'Browser mode', kind: 'choice', defaultValue: 'gui', options: [
        { value: 'gui', label: 'GUI auto', args: ['--browser-mode', 'gui'] },
        { value: 'headed', label: 'Headed', args: ['--headed'] },
        { value: 'xvfb', label: 'Linux Xvfb', args: ['--browser-mode', 'xvfb'] },
        { value: 'headless', label: 'Headless', args: ['--headless'] },
      ] },
      { id: 'queryMode', label: 'Query mode', kind: 'choice', defaultValue: 'single', options: [
        { value: 'single', label: 'Single query', args: [] },
        { value: 'list', label: 'Keyword list', args: [] },
      ] },
      { id: 'query', label: 'Search query', kind: 'text', flag: '--query', defaultValue: 'pentax 67', activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'queryTargets', label: 'Keyword price targets', kind: 'textarea', editor: 'searchQueryTargets', flag: '--query-targets', defaultValue: '', activeWhen: { field: 'queryMode', equals: 'list' } },
      { id: 'searchEntryMode', label: 'Search entry', kind: 'choice', defaultValue: 'homepage', options: [
        { value: 'homepage', label: 'Homepage search', args: ['--homepage-search'] },
        { value: 'direct', label: 'Direct search URL', args: ['--direct-search'] },
      ] },
      { id: 'minPrice', label: 'Min price', kind: 'number', flag: '--min-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPrice', label: 'Max price', kind: 'number', flag: '--max-price', defaultValue: '', min: 0, activeWhen: { field: 'queryMode', equals: 'single' } },
      { id: 'maxPages', label: 'Max pages', kind: 'number', flag: '--max-pages', defaultValue: 1, min: 1 },
      { id: 'collectAll', label: 'Collect all visible rows', kind: 'boolean', flag: '--collect-all', defaultValue: true },
      { id: 'maxItems', label: 'Max items', kind: 'number', flag: '--max-items', defaultValue: 10, min: 1, activeWhen: { field: 'collectAll', equals: false } },
      { id: 'pageDelaySeconds', label: 'Delay after search submit (seconds)', kind: 'number', flag: '--page-delay-seconds', defaultValue: 8, min: 0 },
      { id: 'userDataDir', label: 'Browser profile path', kind: 'text', flag: '--user-data-dir', defaultValue: '' },
      { id: 'pollIntervalMs', label: 'Remote poll interval (ms)', kind: 'number', flag: '--poll-interval-ms', defaultValue: 5000, min: 1000 },
      { id: 'once', label: 'Run once', kind: 'boolean', flag: '--once', defaultValue: false },
      { id: 'localDbPath', label: 'Local worker DB path', kind: 'text', flag: '--local-db', defaultValue: '' },
    ],
  },
  'profile-onboarder': {
    label: 'Profile Onboarder',
    script: 'marketplace:auth:profile-onboarder',
    source: 'facebook',
    workerType: 'profile_onboarder',
    strategy: 'guided_login',
    fields: [
      CREDENTIAL_PROFILE_FIELD,
      {
        id: 'browserMode',
        label: 'Browser mode',
        kind: 'choice',
        defaultValue: 'headless',
        options: [
          { value: 'headless', label: 'Headless', args: ['--headless'] },
          { value: 'headed', label: 'Headed', args: ['--headed'] },
        ],
      },
      { id: 'loginTimeoutSeconds', label: 'Login timeout (seconds)', kind: 'number', flag: '--login-timeout-seconds', defaultValue: 900, min: 30 },
      { id: 'pollSeconds', label: 'Check login every (seconds)', kind: 'number', flag: '--poll-seconds', defaultValue: 3, min: 1 },
    ],
  },
};

const WORKFLOW_CONCURRENCY_LIMITS = {
  'search-explore': 2,
  'ebay-search-collect': 2,
  'goofish-search-explore': 1,
  'remote-goofish-search-explore': 1,
  'profile-onboarder': 1,
};
const WORKER_TYPE_CONCURRENCY_LIMITS = {
  resolver: 2,
};
const BROWSER_WORKER_TYPES = new Set(['collector', 'resolver', 'profile_onboarder']);
const EXCLUSIVE_BROWSER_WORKER_TYPES = new Set(['profile_onboarder']);
const WORKFLOW_SCRIPTS_WITH_WORKER_ID = new Set([
  'marketplace:home:collect',
  'marketplace:search:explore',
  'marketplace:ebay:search:collect',
  'marketplace:goofish:search:explore',
  'marketplace:home:process',
  'marketplace:home:index',
  'remote-worker',
  'marketplace:auth:profile-onboarder',
]);
const COMMON_WORKER_SCREENSHOT_VALUE_FLAGS = new Set([
  '--worker-screenshot-format',
  '--worker-screenshot-quality',
]);
const PROCESS_SCREENSHOT_VALUE_FLAGS = new Set([
  '--screenshot-format',
  '--screenshot-quality',
  '--artifact-budget-kb',
]);
const PROCESS_SCREENSHOT_BOOLEAN_FLAGS = new Set([
  '--screenshot-full-page',
  '--full-page-screenshot',
  '--screenshot-viewport',
  '--viewport-screenshot',
]);

const QUERY_FIELDS = [
  { value: 'id', label: 'Listing ID', type: 'text' },
  { value: 'status', label: 'Status', type: 'enum', values: ['pending', 'processing', 'done', 'error', 'sold', 'pending_sale'] },
  { value: 'title', label: 'Title', type: 'text' },
  { value: 'text', label: 'Card/detail text', type: 'text' },
  { value: 'seller', label: 'Seller', type: 'text' },
  { value: 'location', label: 'Location', type: 'text' },
  { value: 'condition', label: 'Condition', type: 'text' },
  { value: 'source', label: 'Source', type: 'enum', values: ['homepage', 'search', 'manual', 'ebay'] },
  { value: 'keyword', label: 'Source keyword', type: 'text' },
  { value: 'price', label: 'Price', type: 'number' },
  { value: 'rank', label: 'Rank', type: 'number' },
  { value: 'attempts', label: 'Attempts', type: 'number' },
  { value: 'before', label: 'Seen before', type: 'date' },
  { value: 'after', label: 'Seen after', type: 'date' },
];

const managedProcesses = new Map();
const serverRuntimeOptions = { port: Number.parseInt(process.env.MARKETPLACE_PORT || '21435', 10) || 21435 };

function defaultRemoteWorkerHostUrl(options = {}) {
  const configured = String(process.env.MARKETPLACE_REMOTE_WORKER_HOST_URL || '').trim();
  if (configured) return configured;
  const port = Number.parseInt(String(options.port || serverRuntimeOptions.port || process.env.MARKETPLACE_PORT || '21435'), 10) || 21435;
  return `http://127.0.0.1:${port}`;
}

function getCredentialProfilesForUi() {
  try {
    return listCredentialProfiles(DEFAULT_CREDENTIALS_PATH);
  } catch (error) {
    return {
      credentialsPath: DEFAULT_CREDENTIALS_PATH,
      activeProfileId: '',
      profiles: [],
      error: error.message,
    };
  }
}

function credentialProfileOptions(credentials = getCredentialProfilesForUi()) {
  const active = credentials.profiles.find((profile) => profile.id === credentials.activeProfileId);
  return [
    {
      value: '',
      label: active ? `Active (${active.label || active.email || active.id})` : 'Active credential',
      args: [],
    },
    ...credentials.profiles.map((profile) => ({
      value: profile.id,
      label: profile.active
        ? `${profile.label || profile.email || profile.id} (active)`
        : profile.label || profile.email || profile.id,
      args: ['--credentials-profile', profile.id],
    })),
  ];
}

function fieldsForWorkflow(workflow, options = {}) {
  return (workflow.fields || []).map((field) => {
    if (workflow.script === 'remote-worker' && field.id === 'hostUrl') {
      return {
        ...field,
        defaultValue: field.defaultValue || defaultRemoteWorkerHostUrl(options),
      };
    }
    if (field.id !== CREDENTIAL_PROFILE_FIELD.id) {
      return field;
    }
    return {
      ...field,
      options: typeof options.credentialOptions === 'function'
        ? options.credentialOptions()
        : options.credentialOptions || credentialProfileOptions(),
    };
  });
}

function buildWorkflowDefinitions(options = {}) {
  let credentialOptionsCache = null;
  const getCredentialOptions = () => {
    if (!credentialOptionsCache) {
      credentialOptionsCache = credentialProfileOptions();
    }
    return credentialOptionsCache;
  };
  return Object.entries(WORKFLOWS).map(([id, workflow]) => {
    const fields = fieldsForWorkflow(workflow, {
      credentialOptions: getCredentialOptions,
      port: options.port,
    });
    return {
      id,
      label: workflow.label,
      script: workflow.script,
      source: workflow.source || 'facebook',
      workerType: workflow.workerType || '',
      strategy: workflow.strategy || '',
      runtimeModel: workflow.runtimeModel || 'managed_process',
      deprecated: workflow.deprecated === true,
      deprecationReason: workflow.deprecationReason || '',
      replacementWorkflowId: workflow.replacementWorkflowId || '',
      fields,
      defaultArgs: buildDefaultArgsFromFields(fields),
    };
  });
}

function defaultDraftFromFields(fields = []) {
  const draft = {};
  for (const field of fields) {
    if (field.kind === 'boolean') {
      draft[field.id] = Boolean(field.defaultValue);
    } else if (field.kind === 'choice') {
      draft[field.id] = field.defaultValue ?? field.options?.[0]?.value ?? '';
    } else {
      draft[field.id] = field.defaultValue ?? '';
    }
  }
  return draft;
}

function workflowFieldActive(field, draft = {}) {
  const rule = field?.activeWhen;
  if (!rule) {
    return true;
  }
  const actual = draft[rule.field];
  if (Object.prototype.hasOwnProperty.call(rule, 'equals')) {
    return actual === rule.equals;
  }
  if (Array.isArray(rule.oneOf)) {
    return rule.oneOf.includes(actual);
  }
  if (Object.prototype.hasOwnProperty.call(rule, 'notEquals')) {
    return actual !== rule.notEquals;
  }
  return true;
}

function buildDefaultArgsFromFields(fields = []) {
  const args = [];
  const draft = defaultDraftFromFields(fields);
  for (const field of fields) {
    if (!workflowFieldActive(field, draft)) {
      continue;
    }
    if (field.kind === 'boolean') {
      if (field.defaultValue && field.flag) {
        args.push(field.flag);
      }
      continue;
    }

    if (field.kind === 'choice') {
      const option = (field.options || []).find((item) => item.value === field.defaultValue);
      args.push(...(option?.args || []));
      continue;
    }

    if (field.defaultValue !== undefined && field.defaultValue !== '') {
      args.push(field.flag, String(field.defaultValue));
    }
  }
  return args;
}

function nowIso() {
  return new Date().toISOString();
}

function elapsedMsSince(startedAt) {
  return Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
}

function logSlowSection(name, startedAt, details = {}) {
  const elapsedMs = elapsedMsSince(startedAt);
  if (elapsedMs < (details.thresholdMs || 250)) {
    return elapsedMs;
  }
  const detailText = Object.entries(details)
    .filter(([key]) => key !== 'thresholdMs')
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ');
  process.stderr.write(`[${nowIso()}] slow_section name=${name} elapsed_ms=${elapsedMs}${detailText ? ` ${detailText}` : ''}\n`);
  return elapsedMs;
}

function compactPerformanceApiRows(rows = []) {
  return rows.slice(0, 10).map((row) => ({
    path: String(row.path || ''),
    count: Number(row.count) || 0,
    p50Ms: Number(row.p50Ms) || 0,
    p95Ms: Number(row.p95Ms) || 0,
    maxMs: Number(row.maxMs) || 0,
  }));
}

function compactPerformanceStepRows(rows = []) {
  return rows.map((row) => ({
    name: String(row.name || ''),
    attempts: Number(row.attempts) || 0,
    ok: Number(row.ok) || 0,
    failed: Number(row.failed) || 0,
    skipped: Number(row.skipped) || 0,
    p50Ms: Number(row.p50Ms) || 0,
    p95Ms: Number(row.p95Ms) || 0,
    maxMs: Number(row.maxMs) || 0,
  }));
}

function normalizePerformanceReport(filePath, fileName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const stat = fs.statSync(filePath);
  return {
    file: fileName,
    updatedAt: stat.mtime.toISOString(),
    suite: String(parsed.suite || ''),
    timestamp: String(parsed.timestamp || stat.mtime.toISOString()),
    target: {
      url: String(parsed.target?.url || ''),
    },
    config: parsed.config || {},
    summary: {
      steps: compactPerformanceStepRows(parsed.summary?.steps || []),
      api: compactPerformanceApiRows(parsed.summary?.api || []),
      consoleIssueCount: Number(parsed.summary?.consoleIssueCount) || 0,
      failedRequestCount: Number(parsed.summary?.failedRequestCount) || 0,
      longTasks: parsed.summary?.longTasks || { count: 0, totalMs: 0, maxMs: 0 },
      maxCumulativeLayoutShift: Number(parsed.summary?.maxCumulativeLayoutShift) || 0,
    },
  };
}

function listPerformanceReports(options = {}) {
  const limit = Math.max(1, Math.min(Number.parseInt(options.limit || '10', 10) || 10, 50));
  if (!fs.existsSync(PERFORMANCE_REPORT_DIR)) {
    return { directory: PERFORMANCE_REPORT_DIR, reports: [] };
  }
  const files = fs.readdirSync(PERFORMANCE_REPORT_DIR)
    .filter((fileName) => fileName.endsWith('.json'))
    .map((fileName) => {
      const filePath = path.join(PERFORMANCE_REPORT_DIR, fileName);
      const stat = fs.statSync(filePath);
      return { fileName, filePath, mtimeMs: stat.mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, limit);
  const reports = files.flatMap(({ fileName, filePath }) => {
    try {
      return [normalizePerformanceReport(filePath, fileName)];
    } catch (error) {
      return [{
        file: fileName,
        updatedAt: new Date().toISOString(),
        error: error.message || 'Report could not be read.',
      }];
    }
  });
  return { directory: PERFORMANCE_REPORT_DIR, reports };
}

function performanceMonitorUrlForServer(options) {
  const loopbackHost = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host;
  const url = new URL(`http://${loopbackHost}:${options.port}/`);
  url.searchParams.set('token', options.adminToken);
  return url.toString();
}

function performanceReportFileName() {
  return `marketplace-ux-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

function runPerformanceMonitor(options, body = {}) {
  const timeoutMs = Math.max(5_000, Math.min(Number.parseInt(body.timeoutMs || '30000', 10) || 30_000, 120_000));
  const iterations = Math.max(1, Math.min(Number.parseInt(body.iterations || '1', 10) || 1, 3));
  const outputFile = performanceReportFileName();
  const outputPath = path.join(PERFORMANCE_REPORT_DIR, outputFile);
  const args = [
    path.join(process.cwd(), 'scripts', 'perf', 'marketplace-ux-monitor.js'),
    '--url',
    performanceMonitorUrlForServer(options),
    '--iterations',
    String(iterations),
    '--timeout-ms',
    String(timeoutMs),
    '--output',
    outputPath,
  ];

  if (body.skipWorkerDetail !== false) {
    args.push('--skip-worker-detail');
  }

  const hardTimeoutMs = Math.max(timeoutMs * 4, 90_000);
  fs.mkdirSync(PERFORMANCE_REPORT_DIR, { recursive: true });

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      if (!settled) {
        settled = true;
        reject(new Error(`Performance monitor timed out after ${Math.round(hardTimeoutMs / 1000)}s`));
      }
    }, hardTimeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 20_000) stdout = stdout.slice(-20_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `Performance monitor exited with code ${code}${signal ? ` signal ${signal}` : ''}`));
        return;
      }
      const report = fs.existsSync(outputPath)
        ? normalizePerformanceReport(outputPath, outputFile)
        : null;
      resolve({
        report,
        outputFile,
        stdout: stdout.trim().split('\n').slice(-20),
        stderr: stderr.trim().split('\n').filter(Boolean).slice(-20),
      });
    });
  });
}

function attachRequestTiming(request, response, requestUrl) {
  const startedAt = process.hrtime.bigint();
  response.on('finish', () => {
    const elapsedMs = elapsedMsSince(startedAt);
    const pathName = requestUrl.pathname;
    const tracked = pathName === '/healthz'
      || pathName === '/api/workflows'
      || pathName === '/api/workflows/start'
      || pathName === '/api/performance/run';
    if (!tracked && elapsedMs < 250) {
      return;
    }
    if (pathName === '/healthz' && elapsedMs < 250) {
      return;
    }
    process.stderr.write(
      `[${nowIso()}] request_timing method=${request.method} path=${pathName} status=${response.statusCode} elapsed_ms=${elapsedMs}\n`,
    );
  });
}

function workflowTypeForId(workflowId) {
  return WORKFLOWS[workflowId]?.workerType || 'worker';
}

function isRemoteWorkerProvisioningWorkflow(workflow = {}) {
  return workflow.runtimeModel === 'remote_outbox' || workflow.script === 'remote-worker';
}

function isRemoteWorkflowRun(run = {}) {
  const workflowId = String(run.workflow_id || run.workflowId || '').trim();
  const script = String(run.script || '').trim();
  return script === 'remote-worker' || workflowId.startsWith('remote-');
}

function workerTypeForWorkflowRun(run = {}) {
  const workflowId = String(run.workflow_id || run.workflowId || '').trim();
  if (isRemoteWorkflowRun(run)) {
    const session = String(run.run_id || run.id || '').trim();
    if (session.startsWith('remote-session-')) {
      return 'remote_worker';
    }
  }
  return workflowTypeForId(workflowId);
}

function workflowConcurrencyLimit(workflowId, workerType) {
  if (Object.prototype.hasOwnProperty.call(WORKFLOW_CONCURRENCY_LIMITS, workflowId)) {
    return WORKFLOW_CONCURRENCY_LIMITS[workflowId];
  }
  if (Object.prototype.hasOwnProperty.call(WORKER_TYPE_CONCURRENCY_LIMITS, workerType)) {
    return WORKER_TYPE_CONCURRENCY_LIMITS[workerType];
  }
  return Number.POSITIVE_INFINITY;
}

function workflowConcurrencyScope(workflowId, workerType) {
  if (Object.prototype.hasOwnProperty.call(WORKFLOW_CONCURRENCY_LIMITS, workflowId)) {
    return 'workflow';
  }
  if (Object.prototype.hasOwnProperty.call(WORKER_TYPE_CONCURRENCY_LIMITS, workerType)) {
    return 'workerType';
  }
  return 'none';
}

function isBrowserWorkerType(workerType) {
  return BROWSER_WORKER_TYPES.has(String(workerType || ''));
}

function isExclusiveBrowserWorkerType(workerType) {
  return EXCLUSIVE_BROWSER_WORKER_TYPES.has(String(workerType || ''));
}

function isManagedStatusActive(status) {
  return status === 'starting' || status === 'running' || status === 'stopping' || status === 'stop_failed';
}

function pidIsAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function appendProcessLog(record, chunk) {
  const text = String(chunk || '');
  if (!text) {
    return;
  }

  record.logs.push(...text.split(/\r?\n/).filter(Boolean).map((line) => `[${nowIso()}] ${line}`));
  if (record.logs.length > 400) {
    record.logs.splice(0, record.logs.length - 400);
  }
}

function scheduleManagedProcessSync(db, record, options = {}) {
  if (!record) {
    return;
  }
  if (options.immediate) {
    if (record.syncTimer) {
      clearTimeout(record.syncTimer);
      record.syncTimer = null;
    }
    record.syncPending = false;
    syncWorkflowRun(db, record, options.changes || {});
    return;
  }
  record.syncPending = true;
  if (record.syncTimer) {
    return;
  }
  record.syncTimer = setTimeout(() => {
    record.syncTimer = null;
    if (!record.syncPending) {
      return;
    }
    record.syncPending = false;
    syncWorkflowRun(db, record, options.changes || {});
  }, options.delayMs ?? 750);
}

function buildManagedProcessRecord(workflowId, args) {
  const workflow = WORKFLOWS[workflowId];
  const id = `${workflowId}-${Date.now()}`;
  return {
    id,
    workflowId,
    label: workflow.label,
    script: workflow.script,
    args,
    pid: null,
    status: 'starting',
    startedAt: nowIso(),
    exitedAt: '',
    exitCode: null,
    signal: '',
    logs: [],
    child: null,
    stopRequested: false,
    syncPending: false,
    syncTimer: null,
  };
}

function syncWorkflowRun(db, record, changes = {}) {
  updateWorkflowRun(db, record.id, {
    workflowId: record.workflowId,
    label: record.label,
    script: record.script,
    args: record.args,
    pid: record.pid,
    status: record.status,
    exitedAt: record.exitedAt,
    exitCode: record.exitCode,
    signal: record.signal,
    osAlive: pidIsAlive(record.pid),
    logs: record.logs,
    ...changes,
  });
}

function syncWorkflowRunWithLifecycleEvent(db, record, changes = {}, eventOptions = {}) {
  return updateWorkflowRunWithLifecycleEvent(db, record.id, {
    workflowId: record.workflowId,
    label: record.label,
    script: record.script,
    args: record.args,
    pid: record.pid,
    status: record.status,
    exitedAt: record.exitedAt,
    exitCode: record.exitCode,
    signal: record.signal,
    osAlive: pidIsAlive(record.pid),
    logs: record.logs,
    ...changes,
  }, eventOptions);
}

function workflowLifecycleEventForStatus(status, options = {}) {
  const normalizedStatus = String(status || '').trim();
  const workflowId = String(options.workflowId || '').trim();
  const workflow = WORKFLOWS[workflowId] || {};
  const workerType = workflow.workerType || workflowTypeForId(workflowId);
  const strategy = workflow.strategy || '';
  const baseContent = {
    workerType,
    strategy,
    workflowId,
    ...(options.pid ? { pid: options.pid } : {}),
    ...(options.script ? { script: options.script } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
  };

  switch (normalizedStatus) {
    case 'running':
      return {
        eventType: 'worker_started',
        status: 'running',
        content: {
          ...baseContent,
          ...(Array.isArray(options.args) ? { args: options.args } : {}),
        },
      };
    case 'stopping':
      return {
        eventType: 'shutdown_requested',
        status: 'stopping',
        content: {
          ...baseContent,
          signal: options.signal || 'SIGTERM',
        },
      };
    case 'exited':
      return {
        eventType: 'worker_completed',
        status: 'exited',
        content: {
          ...baseContent,
          reason: options.reason || 'process_exited',
          ...(Number.isFinite(options.exitCode) ? { exitCode: options.exitCode } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      };
    case 'terminated':
      return {
        eventType: 'worker_completed',
        status: 'terminated',
        content: {
          ...baseContent,
          reason: options.reason || 'shutdown',
          ...(Number.isFinite(options.exitCode) ? { exitCode: options.exitCode } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      };
    case 'failed':
    case 'error':
    case 'lost':
    case 'stop_failed':
      return {
        eventType: 'worker_failed',
        status: normalizedStatus,
        content: {
          ...baseContent,
          reason: options.reason || normalizedStatus,
          ...(Number.isFinite(options.exitCode) ? { exitCode: options.exitCode } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        error: options.error || '',
      };
    default:
      return null;
  }
}

function appendWorkflowLifecycleEvent(db, runId, lifecycleEvent, options = {}) {
  if (!lifecycleEvent) {
    return null;
  }
  return appendWorkflowEvent(db, {
    workflowRunId: runId,
    eventType: lifecycleEvent.eventType,
    eventAt: options.eventAt || nowIso(),
    status: lifecycleEvent.status,
    content: lifecycleEvent.content,
    error: lifecycleEvent.error || '',
  });
}

function insertWorkflowRunWithLifecycleEvent(db, run, options = {}) {
  return runTransaction(db, () => {
    const inserted = insertWorkflowRun(db, run);
    const lifecycleEvent = workflowLifecycleEventForStatus(inserted.status, {
      workflowId: inserted.workflow_id,
      args: inserted.args,
      pid: inserted.pid,
      script: inserted.script,
      reason: options.reason,
      eventAt: options.eventAt,
    });
    appendWorkflowLifecycleEvent(db, inserted.run_id, lifecycleEvent, options);
    return inserted;
  });
}

function updateWorkflowRunWithLifecycleEvent(db, runId, changes = {}, options = {}) {
  return runTransaction(db, () => {
    const updated = updateWorkflowRun(db, runId, changes);
    if (!updated) {
      return null;
    }
    const lifecycleEvent = workflowLifecycleEventForStatus(updated.status, {
      workflowId: updated.workflow_id,
      args: updated.args,
      pid: updated.pid,
      script: updated.script,
      signal: updated.signal || changes.signal || options.signal,
      exitCode: updated.exit_code,
      reason: options.reason,
      error: options.error,
    });
    appendWorkflowLifecycleEvent(db, updated.run_id, lifecycleEvent, options);
    return updated;
  });
}

function publicProcessRecord(record) {
  const logs = record.logs || [];
  return {
    id: record.id,
    workflowId: record.workflowId,
    workerType: workerTypeForWorkflowRun(record),
    label: record.label,
    script: record.script,
    args: record.args,
    pid: record.pid,
    status: record.status,
    startedAt: record.startedAt,
    exitedAt: record.exitedAt,
    exitCode: record.exitCode,
    signal: record.signal,
    osCheckedAt: record.osCheckedAt || '',
    osAlive: Boolean(record.osAlive),
    managed: record.managed !== false,
    runtimeStats: runtimeStatsFromLogs(logs),
    latestAction: latestActionFromLogs(logs),
    failureSummary: failureSummaryFromLogs(logs),
    logCount: logs.length,
  };
}

function publicWorkflowRunRecord(run, options = {}) {
  const logs = run.logs || [];
  return {
    id: run.run_id,
    workflowId: run.workflow_id,
    workerType: workerTypeForWorkflowRun(run),
    label: run.label,
    script: run.script,
    args: run.args,
    pid: run.pid,
    status: run.status,
    startedAt: run.started_at,
    exitedAt: run.exited_at,
    exitCode: run.exit_code,
    signal: run.signal,
    osCheckedAt: run.os_checked_at,
    osAlive: run.os_alive,
    managed: managedProcesses.has(run.run_id),
    runtimeStats: runtimeStatsFromLogs(logs),
    latestAction: latestActionFromLogs(logs),
    failureSummary: failureSummaryFromLogs(logs),
    logCount: logs.length,
    ...(options.includeLogs ? { logs: logs.slice(-120) } : {}),
  };
}

function publicWorkflowRunLiveRecord(run) {
  return {
    id: run.run_id,
    workflowId: run.workflow_id,
    workerType: workerTypeForWorkflowRun(run),
    label: run.label,
    script: run.script,
    pid: run.pid,
    status: run.status,
    startedAt: run.started_at,
    updatedAt: run.updated_at,
    exitedAt: run.exited_at,
    exitCode: run.exit_code,
    signal: run.signal,
    osCheckedAt: run.os_checked_at,
    osAlive: run.os_alive,
    managed: managedProcesses.has(run.run_id),
    logCount: run.log_count || 0,
  };
}

function publicWorkflowRunRecordWithStats(db, run, options = {}) {
  const record = publicWorkflowRunRecord(run, options);
  const includeLatestEvents = options.includeLatestEvents === true;
  const workerIds = includeLatestEvents ? resolveWorkerEventIdsForRun(db, run.run_id) : null;
  const eventStats = includeLatestEvents
    ? getWorkerAuditEventStats(db, run.run_id, { workerIds, includeLatestEvents: true })
    : getWorkerAuditEventStats(db, run.run_id, { cacheOnly: true });
  record.runtimeStats = runtimeStatsFromEventStats(eventStats, record.runtimeStats);
  record.eventStats = includeLatestEvents
    ? eventStats
    : {
      total: eventStats.total,
      listingTotal: eventStats.listingTotal,
      workflow: eventStats.workflow,
      done: eventStats.done,
      skipped: eventStats.skipped,
      error: eventStats.error,
      started: eventStats.started,
      collector: eventStats.collector,
      workerIds: eventStats.workerIds,
    };
  return record;
}

function stripLogPrefix(line) {
  return String(line || '').replace(/^\[[^\]]+\]\s*/, '').replace(/^\[[^\]]+\]\s*/, '');
}

function latestActionFromLogs(logs = []) {
  return logs.slice().reverse().find((line) => /job_start|job_done|job_error|job_bypassed|backlog_sleep|backlog_item_sleep|backlog_exit|cycle_start|cycle_done|collector_sleep|collector_exit|round_start|round_done|search_explorer_sleep|search_explorer_exit/.test(line))
    || logs[logs.length - 1]
    || '';
}

function failureSummaryFromLogs(logs = []) {
  const line = logs.slice().reverse().find((item) => /process_marketplace_homepage_backlog_error|error/i.test(item)
    && !/process_exit|npm error|^\[[^\]]+\]\s*>/.test(item));
  return stripLogPrefix(line || '').replace(/^process_marketplace_homepage_backlog_error\s+/, '').trim();
}

function runtimeStatsFromLogs(logs = []) {
  const stats = {
    attempted: 0,
    done: 0,
    bypassed: 0,
    errors: 0,
    sleeps: 0,
    currentListingId: '',
    observed: 0,
    appended: 0,
    updated: 0,
    unchanged: 0,
    rejected: 0,
    collectorErrors: 0,
  };
  for (const line of logs) {
    const listingMatch = line.match(/listing_id=([^\s]+)/);
    const collectedMatch = line.match(/\bcollected=(\d+)/);
    const newMatch = line.match(/\bnew=(\d+)/);
    const sameMatch = line.match(/\bexisting_same=(\d+)/);
    const updatedMatch = line.match(/\bexisting_updated=(\d+)/);
    const filteredMatch = line.match(/\b(?:filtered|ignored|rejected)=(\d+)/);
    const queryMatch = line.match(/\bquery="([^"]+)"/);
    if (/job_start/.test(line)) {
      stats.attempted += 1;
      stats.currentListingId = listingMatch?.[1] || stats.currentListingId;
    } else if (/job_done/.test(line)) {
      stats.done += 1;
      stats.currentListingId = '';
    } else if (/job_bypassed/.test(line)) {
      stats.bypassed += 1;
      stats.currentListingId = '';
    } else if (/job_error/.test(line)) {
      stats.errors += 1;
      stats.currentListingId = '';
    } else if (/backlog_sleep|backlog_item_sleep/.test(line)) {
      stats.sleeps += 1;
    } else if (/cycle_start/.test(line)) {
      stats.attempted += 1;
      stats.currentListingId = 'feed';
    } else if (/round_start/.test(line)) {
      stats.attempted += 1;
      stats.currentListingId = queryMatch?.[1] ? `search: ${queryMatch[1]}` : 'search';
    } else if (/cycle_done|round_done/.test(line)) {
      const collected = collectedMatch ? Number.parseInt(collectedMatch[1], 10) : 0;
      const appended = newMatch ? Number.parseInt(newMatch[1], 10) : 0;
      const unchanged = sameMatch ? Number.parseInt(sameMatch[1], 10) : 0;
      const updated = updatedMatch ? Number.parseInt(updatedMatch[1], 10) : 0;
      const rejected = filteredMatch ? Number.parseInt(filteredMatch[1], 10) : 0;
      stats.observed += collected;
      stats.appended += appended;
      stats.updated += updated;
      stats.unchanged += unchanged;
      stats.rejected += rejected;
      stats.done += collected;
      stats.bypassed += unchanged + rejected;
      if (newMatch) {
        stats.currentListingId = `${newMatch[1]} new`;
      } else {
        stats.currentListingId = '';
      }
    } else if (/collector_sleep|search_explorer_sleep/.test(line)) {
      stats.sleeps += 1;
      stats.currentListingId = 'sleeping';
    } else if (/collector_exit|search_explorer_exit/.test(line)) {
      stats.currentListingId = '';
    } else if (/collect_marketplace_search_explorer_error|collector_.*error|search_explorer_.*error/.test(line)) {
      stats.errors += 1;
      stats.collectorErrors += 1;
    }
  }
  return stats;
}

function runtimeStatsFromEventStats(eventStats, fallbackStats = {}) {
  const collector = eventStats?.collector || {};
  const hasAuditStats = Boolean(eventStats && (
    eventStats.listingTotal > 0
    || eventStats.workflow > 0
    || eventStats.started > 0
    || eventStats.done > 0
    || eventStats.skipped > 0
    || eventStats.error > 0
    || collector.observed > 0
  ));
  if (!hasAuditStats) {
    return fallbackStats || { attempted: 0, done: 0, bypassed: 0, errors: 0, sleeps: 0, currentListingId: '' };
  }
  return {
    attempted: eventStats.started || 0,
    done: eventStats.done || 0,
    bypassed: eventStats.skipped || 0,
    errors: eventStats.error || 0,
    sleeps: fallbackStats.sleeps || 0,
    currentListingId: fallbackStats.currentListingId || '',
    observed: collector.observed || fallbackStats.observed || 0,
    appended: collector.appended || fallbackStats.appended || 0,
    updated: collector.updated || fallbackStats.updated || 0,
    unchanged: collector.unchanged || fallbackStats.unchanged || 0,
    rejected: collector.rejected || fallbackStats.rejected || 0,
    collectorErrors: collector.errors || fallbackStats.collectorErrors || 0,
    source: 'events',
  };
}

function publicWorkflowRunRecords(db, runs, options = {}) {
  if (options.includeStats === false) {
    return runs.map((run) => publicWorkflowRunRecord(run));
  }
  return runs.map((run) => publicWorkflowRunRecordWithStats(db, run));
}

function reconcileWorkflowRuns(db, options = {}) {
  const now = nowIso();
  const runs = listWorkflowRuns(db, { limit: 50 });
  for (const run of runs) {
    const active = isManagedStatusActive(run.status);
    const remote = isRemoteWorkflowRun(run);
    const alive = remote ? Boolean(run.os_alive) : pidIsAlive(run.pid);
    const managed = managedProcesses.get(run.run_id);

    if (remote) {
      continue;
    }

    if (managed) {
      managed.osAlive = alive;
      managed.osCheckedAt = now;
      syncWorkflowRun(db, managed, { osCheckedAt: now, osAlive: alive });
      continue;
    }

    if (active && !alive) {
      const nextStatus = run.status === 'stopping' ? 'terminated' : 'lost';
      updateWorkflowRunWithLifecycleEvent(db, run.run_id, {
        status: nextStatus,
        exitedAt: now,
        osCheckedAt: now,
        osAlive: false,
        logs: [
          ...(run.logs || []),
          `[${now}] workflow_reconciled status=${nextStatus} reason=process_missing previous_status=${run.status || ''} pid=${run.pid || ''}`,
        ],
      }, {
        eventAt: now,
        reason: 'process_missing',
      });
    } else {
      updateWorkflowRun(db, run.run_id, {
        osCheckedAt: now,
        osAlive: alive,
      });
    }
  }

  return publicWorkflowRunRecords(db, listWorkflowRuns(db, { limit: 50 }), options);
}

function reconcileWorkflowRunById(db, runId) {
  const run = getWorkflowRun(db, runId);
  if (!run) {
    return null;
  }
  const now = nowIso();
  const managed = managedProcesses.get(run.run_id);
  const remote = isRemoteWorkflowRun(run);
  const alive = remote ? Boolean(run.os_alive) : pidIsAlive(managed?.pid || run.pid);

  if (remote) {
    return getWorkflowRunLive(db, run.run_id);
  }

  if (managed) {
    managed.osAlive = alive;
    managed.osCheckedAt = now;
    syncWorkflowRun(db, managed, { osCheckedAt: now, osAlive: alive });
    return getWorkflowRunLive(db, run.run_id);
  }

  if (isManagedStatusActive(run.status) && !alive) {
    const nextStatus = run.status === 'stopping' ? 'terminated' : 'lost';
    updateWorkflowRunWithLifecycleEvent(db, run.run_id, {
      status: nextStatus,
      exitedAt: now,
      osCheckedAt: now,
      osAlive: false,
      logs: [
        ...(run.logs || []),
        `[${now}] workflow_reconciled status=${nextStatus} reason=process_missing previous_status=${run.status || ''} pid=${run.pid || ''}`,
      ],
    }, {
      eventAt: now,
      reason: 'process_missing',
    });
  } else {
    updateWorkflowRun(db, run.run_id, {
      osCheckedAt: now,
      osAlive: alive,
    });
  }

  return getWorkflowRunLive(db, run.run_id);
}

function listManagedProcesses(db, options = {}) {
  if (options.reconcile === false) {
    return publicWorkflowRunRecords(db, listWorkflowRuns(db, { limit: 50 }), options);
  }
  return reconcileWorkflowRuns(db, options);
}

function getRunningManagedProcesses(db) {
  const runs = reconcileWorkflowRuns(db);
  return runs.filter((record) => isManagedStatusActive(record.status) && (record.osAlive || record.managed));
}

function getWorkflowRuntimeSummary(db, options = {}) {
  const reconcile = options.reconcile !== false;
  const runs = reconcile
    ? reconcileWorkflowRuns(db, { includeStats: false })
    : publicWorkflowRunRecords(db, listWorkflowRuns(db, { limit: 50 }), { includeStats: false });
  const statuses = runs.reduce((accumulator, run) => {
    const status = run.status || 'unknown';
    accumulator[status] = (accumulator[status] || 0) + 1;
    return accumulator;
  }, {});
  const activeRuns = runs.filter((run) => isManagedStatusActive(run.status));
  const workingRuns = activeRuns.filter((run) => run.osAlive || run.managed);
  return {
    working: workingRuns.length,
    active: activeRuns.length,
    totalRecent: runs.length,
    running: statuses.running || 0,
    starting: statuses.starting || 0,
    stopping: statuses.stopping || 0,
    lost: statuses.lost || 0,
    failed: (statuses.failed || 0) + (statuses.error || 0),
  };
}

function countListingsForSummaryQuery(db, query) {
  const countQuery = buildCountQuery({ query });
  return {
    total: db.prepare(countQuery.sql).get(...countQuery.params).total || 0,
    parsedQuery: countQuery.parsedQuery,
  };
}

function compactHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function getListingsDataVersion(db) {
  const row = db.prepare(`
    SELECT
      COUNT(*) AS listing_count,
      COALESCE(MAX(last_seen_at), '') AS latest_seen_at,
      COALESCE(MAX(detail_completed_at), '') AS latest_completed_at
    FROM homepage_listings
  `).get();
  const statusRows = db.prepare(`
    SELECT
      detail_status AS status,
      COUNT(*) AS count,
      COALESCE(SUM(detail_attempts), 0) AS attempts,
      COALESCE(MAX(detail_started_at), '') AS latest_started_at,
      COALESCE(MAX(detail_completed_at), '') AS latest_completed_at
    FROM homepage_listings
    GROUP BY detail_status
    ORDER BY detail_status ASC
  `).all();
  return compactHash([
    row.listing_count || 0,
    row.latest_seen_at || '',
    row.latest_completed_at || '',
    JSON.stringify(statusRows),
  ].join('|'));
}

function getSummaryDataVersion(db, options = {}) {
  const listingVersion = options.listingsDataVersion || getListingsDataVersion(db);
  const saved = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), '') AS latest_updated_at
    FROM saved_queries
  `).get();
  const cards = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), '') AS latest_updated_at
    FROM summary_query_cards
  `).get();
  const resolve = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), '') AS latest_updated_at
    FROM resolve_queue_items
  `).get();
  return compactHash(JSON.stringify({
    listingVersion,
    savedCount: saved.count || 0,
    savedUpdatedAt: saved.latest_updated_at || '',
    cardCount: cards.count || 0,
    cardUpdatedAt: cards.latest_updated_at || '',
    resolveCount: resolve.count || 0,
    resolveUpdatedAt: resolve.latest_updated_at || '',
  }));
}

function queryCountCacheKey(source, query, dataVersion) {
  return compactHash(JSON.stringify({
    source: String(source || 'listings'),
    query: String(query || '').trim(),
    dataVersion,
  }));
}

function countListingsForSummaryQueryCached(db, query, options = {}) {
  const source = String(options.source || 'listings').trim() || 'listings';
  const normalizedQuery = String(query || '').trim();
  const dataVersion = options.dataVersion || getListingsDataVersion(db);
  const queryHash = compactHash(normalizedQuery);
  const cacheKey = queryCountCacheKey(source, normalizedQuery, dataVersion);
  const cached = db.prepare(`
    SELECT *
    FROM query_count_cache
    WHERE cache_key = ?
  `).get(cacheKey);
  if (cached) {
    return {
      total: cached.count || 0,
      cached: true,
      cacheKey,
      dataVersion,
      computedAt: cached.computed_at,
      elapsedMs: cached.elapsed_ms || 0,
      error: cached.error || '',
    };
  }

  const startedAt = process.hrtime.bigint();
  const counted = countListingsForSummaryQuery(db, normalizedQuery);
  const elapsedMs = elapsedMsSince(startedAt);
  const computedAt = nowIso();
  db.prepare(`
    INSERT INTO query_count_cache (
      cache_key,
      source,
      query,
      query_hash,
      data_version,
      count,
      computed_at,
      elapsed_ms,
      error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
    ON CONFLICT(cache_key) DO UPDATE SET
      count = excluded.count,
      computed_at = excluded.computed_at,
      elapsed_ms = excluded.elapsed_ms,
      error = ''
  `).run(
    cacheKey,
    source,
    normalizedQuery,
    queryHash,
    dataVersion,
    counted.total || 0,
    computedAt,
    elapsedMs,
  );
  db.prepare(`
    DELETE FROM query_count_cache
    WHERE cache_key NOT IN (
      SELECT cache_key
      FROM query_count_cache
      ORDER BY computed_at DESC
      LIMIT 2000
    )
  `).run();
  return {
    ...counted,
    cached: false,
    cacheKey,
    dataVersion,
    computedAt,
    elapsedMs,
    error: '',
  };
}

function listSummaryQueryCardsWithCounts(db, options = {}) {
  const dataVersion = options.dataVersion || getListingsDataVersion(db);
  return listSummaryQueryCards(db).map((card) => {
    try {
      const result = countListingsForSummaryQueryCached(db, card.query, { dataVersion, source: 'summary-card' });
      return {
        ...card,
        value: result.total,
        error: '',
        cache: {
          cached: result.cached === true,
          computedAt: result.computedAt,
          elapsedMs: result.elapsedMs,
          dataVersion: result.dataVersion,
        },
      };
    } catch (error) {
      return {
        ...card,
        value: 0,
        error: error.message || 'Summary query could not be counted.',
      };
    }
  });
}

function listSavedQueriesWithCachedCounts(db, options = {}) {
  const dataVersion = options.dataVersion || getListingsDataVersion(db);
  const includeAll = options.includeAll === true;
  return listSavedQueries(db)
    .filter((item) => includeAll || item.showInOverview === true)
    .map((item) => {
      const query = String(item.query || '').trim();
      try {
        const counted = countListingsForSummaryQueryCached(db, query, { dataVersion, source: 'saved-query' });
        return {
          id: item.id,
          label: item.label,
          query,
          value: counted.total,
          showInOverview: item.showInOverview === true,
          source: 'saved-query',
          error: '',
          cache: {
            cached: counted.cached === true,
            computedAt: counted.computedAt,
            elapsedMs: counted.elapsedMs,
            dataVersion: counted.dataVersion,
          },
        };
      } catch (error) {
        return {
          id: item.id,
          label: item.label,
          query,
          value: 0,
          showInOverview: item.showInOverview === true,
          source: 'saved-query',
          error: error.message || 'Query could not be counted.',
        };
      }
    });
}

function computeSummaryPayload(db, options = {}) {
  const total = db.prepare('SELECT COUNT(*) AS total FROM homepage_listings').get().total;
  const latest = db.prepare('SELECT MAX(last_seen_at) AS latest_seen_at FROM homepage_listings').get();
  const listingsDataVersion = options.listingsDataVersion || getListingsDataVersion(db);
  return {
    dbPath: options.dbPath,
    totalRows: total,
    latestSeenAt: latest.latest_seen_at,
    queueCounts: getHomepageListingCounts(db),
    resolveQueueCounts: getResolveQueueCounts(db),
    summaryCards: listSummaryQueryCardsWithCounts(db, { dataVersion: listingsDataVersion }),
    savedQueryCards: listSavedQueriesWithCachedCounts(db, {
      dataVersion: listingsDataVersion,
      includeAll: options.savedQueriesIncludeAll === true,
    }),
  };
}

async function countListingsWithStore(listingReadStore, query) {
  try {
    const normalized = String(query || '').trim();
    if (typeof listingReadStore.countListings === 'function') {
      return { total: await listingReadStore.countListings({ query: normalized }), error: '' };
    }
    const result = await listingReadStore.listListings({ query: normalized, limit: 1, offset: 0 });
    return { total: Number(result.total || 0), error: '' };
  } catch (error) {
    return { total: 0, error: error.message || 'Query could not be counted.' };
  }
}

async function computePostgresSummaryPayload(db, listingReadStore, options = {}) {
  const [totalResult, latestResult, queueCounts, resolveQueueCounts, summaryCards, savedQueries] = await Promise.all([
    db.pool.query('SELECT COUNT(*)::int AS total FROM homepage_listings'),
    db.pool.query('SELECT MAX(last_seen_at) AS latest_seen_at FROM homepage_listings'),
    db.stores.listings.getHomepageListingCounts(),
    db.stores.resolveQueue.getResolveQueueCounts(),
    db.stores.config.listSummaryQueryCards(),
    db.stores.config.listSavedQueries(),
  ]);
  const includeAll = options.savedQueriesIncludeAll === true;
  if (options.deferCounts === true) {
    // the page counts each card itself (GET /api/query/count), so one slow query never
    // holds back the others or the built-in tiles
    const pending = { value: null, pending: true, error: '' };
    return {
      dbPath: 'postgres',
      totalRows: Number(totalResult.rows?.[0]?.total || 0),
      latestSeenAt: latestResult.rows?.[0]?.latest_seen_at || null,
      queueCounts,
      resolveQueueCounts,
      countsDeferred: true,
      summaryCards: summaryCards.map((card) => ({ ...card, ...pending })),
      savedQueryCards: savedQueries
        .filter((item) => includeAll || item.showInOverview === true)
        .map((item) => ({
          id: item.id,
          label: item.label,
          query: String(item.query || '').trim(),
          showInOverview: item.showInOverview === true,
          source: 'saved-query',
          ...pending,
        })),
      cache: { cached: false, computedAt: nowIso(), elapsedMs: 0, dataVersion: 'postgres-live' },
      auth: options.auth || {},
    };
  }
  const countedSummaryCards = await Promise.all(summaryCards.map(async (card) => {
    const counted = await countListingsWithStore(listingReadStore, card.query);
    return {
      ...card,
      value: counted.total,
      error: counted.error,
      cache: { cached: false, computedAt: nowIso(), elapsedMs: 0, dataVersion: 'postgres-live' },
    };
  }));
  const countedSavedQueryCards = await Promise.all(savedQueries
    .filter((item) => includeAll || item.showInOverview === true)
    .map(async (item) => {
      const counted = await countListingsWithStore(listingReadStore, item.query);
      return {
        id: item.id,
        label: item.label,
        query: String(item.query || '').trim(),
        value: counted.total,
        showInOverview: item.showInOverview === true,
        source: 'saved-query',
        error: counted.error,
        cache: { cached: false, computedAt: nowIso(), elapsedMs: 0, dataVersion: 'postgres-live' },
      };
    }));
  return {
    dbPath: 'postgres',
    totalRows: Number(totalResult.rows?.[0]?.total || 0),
    latestSeenAt: latestResult.rows?.[0]?.latest_seen_at || null,
    queueCounts,
    resolveQueueCounts,
    summaryCards: countedSummaryCards,
    savedQueryCards: countedSavedQueryCards,
    cache: { cached: false, computedAt: nowIso(), elapsedMs: 0, dataVersion: 'postgres-live' },
    auth: options.auth || {},
  };
}

function getSummaryProjection(db, options = {}) {
  const dataVersion = options.dataVersion || getSummaryDataVersion(db);
  const savedQueryScope = options.savedQueriesIncludeAll === true ? 'all' : 'pinned';
  const cacheKey = `summary:${savedQueryScope}:${dataVersion}`;
  const cached = db.prepare(`
    SELECT *
    FROM summary_projection_cache
    WHERE cache_key = ?
  `).get(cacheKey);
  if (cached) {
    try {
      return {
        ...JSON.parse(cached.summary_json),
        workerStats: getWorkflowRuntimeSummary(db, { reconcile: options.reconcile }),
        auth: options.auth,
        cache: {
          type: 'summary-projection',
          cached: true,
          savedQueryScope,
          computedAt: cached.computed_at,
          elapsedMs: cached.elapsed_ms || 0,
          dataVersion,
          error: cached.error || '',
        },
      };
    } catch (error) {
      // Fall through and recompute if an older cache row is malformed.
    }
  }

  const startedAt = process.hrtime.bigint();
  const summary = computeSummaryPayload(db, options);
  const elapsedMs = elapsedMsSince(startedAt);
  const computedAt = nowIso();
  const payload = {
    ...summary,
    workerStats: getWorkflowRuntimeSummary(db, { reconcile: options.reconcile }),
    auth: options.auth,
    cache: {
      type: 'summary-projection',
      cached: false,
      savedQueryScope,
      computedAt,
      elapsedMs,
      dataVersion,
      error: '',
    },
  };
  db.prepare(`
    INSERT INTO summary_projection_cache (
      cache_key,
      data_version,
      summary_json,
      computed_at,
      elapsed_ms,
      error
    ) VALUES (?, ?, ?, ?, ?, '')
    ON CONFLICT(cache_key) DO UPDATE SET
      summary_json = excluded.summary_json,
      computed_at = excluded.computed_at,
      elapsed_ms = excluded.elapsed_ms,
      error = ''
  `).run(
    cacheKey,
    dataVersion,
    JSON.stringify(summary),
    computedAt,
    elapsedMs,
  );
  db.prepare(`
    DELETE FROM summary_projection_cache
    WHERE cache_key NOT IN (
      SELECT cache_key
      FROM summary_projection_cache
      ORDER BY computed_at DESC
      LIMIT 200
    )
  `).run();
  return payload;
}

function ensureManagedWorkerIdArg(args, runId, workflow) {
  const supportsWorkerId = WORKFLOW_SCRIPTS_WITH_WORKER_ID.has(workflow.script)
    || fieldsForWorkflow(workflow)
    .some((field) => field.flag === '--worker-id'
      || field.args?.includes?.('--worker-id')
      || field.options?.some((option) => option.args?.includes?.('--worker-id')));
  if (!supportsWorkerId) {
    return args;
  }

  if (args.includes('--worker-id')) {
    return args;
  }

  return [...args, '--worker-id', runId];
}

function argsWithoutManagedWorkerId(args) {
  const cleaned = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--worker-id') {
      index += 1;
      continue;
    }
    cleaned.push(args[index]);
  }
  return cleaned;
}

function normalizeWorkflowArgs(value) {
  if (Array.isArray(value)) {
    return value.map((arg) => String(arg)).filter(Boolean);
  }

  if (typeof value !== 'string') {
    return [];
  }

  return value.match(/(?:[^\s"]+|"[^"]*")+/g)
    ?.map((arg) => arg.replace(/^"|"$/g, ''))
    .filter(Boolean) || [];
}

function workflowArgError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizeArgToken(arg) {
  return String(arg || '').trim();
}

function validateFlagToken(flag) {
  if (!/^--[a-z0-9][a-z0-9-]*$/i.test(flag)) {
    throw workflowArgError(`Unsafe workflow argument flag: ${flag || '(empty)'}`);
  }
}

function assertSafeWorkflowArgValue(flag, value) {
  const text = String(value ?? '');
  if (!text || text.startsWith('--')) {
    throw workflowArgError(`Missing value for workflow argument ${flag}`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(text)) {
    throw workflowArgError(`Unsafe control character in workflow argument ${flag}`);
  }
  if (/^[=+@]/u.test(text) || /^-[-+=@]/u.test(text)) {
    throw workflowArgError(`Unsafe workflow argument value for ${flag}`);
  }
  if (text.length > 2000) {
    throw workflowArgError(`Workflow argument value is too long for ${flag}`);
  }
}

function validateNumberFieldValue(flag, value, field = {}) {
  assertSafeWorkflowArgValue(flag, value);
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    throw workflowArgError(`Expected numeric value for workflow argument ${flag}`);
  }
  if (field.min !== undefined && numeric < Number(field.min)) {
    throw workflowArgError(`Expected ${flag} to be >= ${field.min}`);
  }
  if (field.max !== undefined && numeric > Number(field.max)) {
    throw workflowArgError(`Expected ${flag} to be <= ${field.max}`);
  }
}

function validateEnumValue(flag, value, allowedValues) {
  assertSafeWorkflowArgValue(flag, value);
  if (!allowedValues.has(String(value))) {
    throw workflowArgError(`Unexpected value for workflow argument ${flag}`);
  }
}

function validateWorkflowPathValue(flag, value, rootDir) {
  assertSafeWorkflowArgValue(flag, value);
  const resolved = path.resolve(String(value));
  const root = path.resolve(rootDir);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw workflowArgError(`Workflow argument ${flag} must stay under ${root}`);
  }
}

function validateKeywordTargetsValue(flag, value) {
  const text = String(value ?? '');
  if (!text || text.startsWith('--')) {
    throw workflowArgError(`Missing value for workflow argument ${flag}`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(text)) {
    throw workflowArgError(`Unsafe control character in workflow argument ${flag}`);
  }
  if (text.length > 12000) {
    throw workflowArgError(`Workflow argument value is too long for ${flag}`);
  }
  let rows;
  try {
    rows = JSON.parse(text);
  } catch (error) {
    throw workflowArgError(`Expected ${flag} to be JSON: ${error.message}`);
  }
  if (!Array.isArray(rows)) {
    throw workflowArgError(`Expected ${flag} to be a JSON array`);
  }
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} to be an object`);
    }
    if (!String(row.keyword || row.query || '').trim()) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} to include keyword`);
    }
    for (const name of ['minPrice', 'maxPrice', 'daysSinceListed', 'maxItems']) {
      const raw = row[name] ?? row[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];
      if (raw === undefined || raw === null || raw === '') {
        continue;
      }
      const numeric = Number(raw);
      if (!Number.isFinite(numeric) || numeric < 1) {
        throw workflowArgError(`Expected ${flag} row ${index + 1} ${name} to be >= 1`);
      }
    }
    if (row.minPrice !== undefined && row.maxPrice !== undefined && Number(row.maxPrice) < Number(row.minPrice)) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} maxPrice to be >= minPrice`);
    }
  }
}

function validateSearchQueryTargetsValue(flag, value) {
  assertSafeWorkflowArgValue(flag, value);
  const text = String(value || '').trim();
  if (!text || text.startsWith('--')) {
    throw workflowArgError(`Missing value for workflow argument ${flag}`);
  }
  if (text.length > 12000) {
    throw workflowArgError(`Workflow argument value is too long for ${flag}`);
  }
  let rows;
  try {
    rows = JSON.parse(text);
  } catch (error) {
    throw workflowArgError(`Expected ${flag} to be JSON: ${error.message}`);
  }
  if (!Array.isArray(rows)) {
    throw workflowArgError(`Expected ${flag} to be a JSON array`);
  }
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} to be an object`);
    }
    if (!String(row.keyword || row.query || '').trim()) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} to include keyword`);
    }
    const minPrice = row.minPrice ?? row.min_price;
    const maxPrice = row.maxPrice ?? row.max_price;
    for (const [name, raw] of [['minPrice', minPrice], ['maxPrice', maxPrice]]) {
      if (raw === undefined || raw === null || raw === '') {
        continue;
      }
      const numeric = Number(raw);
      if (!Number.isFinite(numeric) || numeric < 0) {
        throw workflowArgError(`Expected ${flag} row ${index + 1} ${name} to be >= 0`);
      }
    }
    if (minPrice !== undefined && minPrice !== '' && maxPrice !== undefined && maxPrice !== '' && Number(maxPrice) < Number(minPrice)) {
      throw workflowArgError(`Expected ${flag} row ${index + 1} maxPrice to be >= minPrice`);
    }
  }
}

function workflowArgSpec(workflow, options = {}) {
  const booleanFlags = new Set();
  const valueValidators = new Map();

  const addBooleanFlag = (flag) => {
    if (!flag) return;
    validateFlagToken(flag);
    booleanFlags.add(flag);
  };
  const addValueFlag = (flag, validator) => {
    if (!flag) return;
    validateFlagToken(flag);
    valueValidators.set(flag, validator);
  };

  const workflowFields = fieldsForWorkflow(workflow);
  const hasCredentialProfileField = workflowFields.some((field) => field.id === CREDENTIAL_PROFILE_FIELD.id);

  for (const field of workflowFields) {
    if (field.kind === 'boolean') {
      addBooleanFlag(field.flag);
      continue;
    }
    if (field.kind === 'choice') {
      for (const option of field.options || []) {
        const optionArgs = Array.isArray(option.args) ? option.args : [];
        for (let index = 0; index < optionArgs.length; index += 1) {
          const flag = String(optionArgs[index] || '');
          if (!flag.startsWith('--')) {
            continue;
          }
          const next = optionArgs[index + 1];
          if (next && !String(next).startsWith('--')) {
            const allowedValues = new Set(
              (field.options || [])
                .flatMap((item) => item.args || [])
                .filter((item, itemIndex, allArgs) => itemIndex > 0 && String(allArgs[itemIndex - 1]) === flag),
            );
            addValueFlag(flag, (value) => validateEnumValue(flag, value, allowedValues));
            index += 1;
          } else {
            addBooleanFlag(flag);
          }
        }
      }
      continue;
    }
    if (field.kind === 'number') {
      addValueFlag(field.flag, (value) => validateNumberFieldValue(field.flag, value, field));
      continue;
    }
    if (field.editor === 'keywordTargets') {
      addValueFlag(field.flag, (value) => validateKeywordTargetsValue(field.flag, value));
      continue;
    }
    if (field.editor === 'searchQueryTargets') {
      addValueFlag(field.flag, (value) => validateSearchQueryTargetsValue(field.flag, value));
      continue;
    }
    addValueFlag(field.flag, (value) => assertSafeWorkflowArgValue(field.flag, value));
  }

  if (hasCredentialProfileField) {
    addValueFlag('--credentials-profile', (value) => {
      assertSafeWorkflowArgValue('--credentials-profile', value);
      normalizeCredentialProfileId(value);
    });
  }

  if (workflow.id === 'search-explore' || workflow.id === 'ebay-search-collect' || workflow.id === 'goofish-search-explore' || workflow.id === 'remote-goofish-search-explore') {
    addValueFlag('--queries', (value) => assertSafeWorkflowArgValue('--queries', value));
    addValueFlag('--seed-queries', (value) => assertSafeWorkflowArgValue('--seed-queries', value));
    addValueFlag('--seed-query-targets', (value) => validateSearchQueryTargetsValue('--seed-query-targets', value));
  }

  for (const flag of COMMON_WORKER_SCREENSHOT_VALUE_FLAGS) {
    if (flag === '--worker-screenshot-format') {
      addValueFlag(flag, (value) => validateEnumValue(flag, value, new Set(['jpeg', 'jpg', 'png'])));
    } else {
      addValueFlag(flag, (value) => validateNumberFieldValue(flag, value, { min: 1, max: 100 }));
    }
  }

  if (workflow.script === 'marketplace:home:process') {
    for (const flag of PROCESS_SCREENSHOT_BOOLEAN_FLAGS) {
      addBooleanFlag(flag);
    }
    for (const flag of PROCESS_SCREENSHOT_VALUE_FLAGS) {
      if (flag === '--screenshot-format') {
        addValueFlag(flag, (value) => validateEnumValue(flag, value, new Set(['jpeg', 'jpg', 'png'])));
      } else {
        addValueFlag(flag, (value) => validateNumberFieldValue(flag, value, {
          min: flag.includes('quality') ? 1 : 0,
          max: flag.includes('quality') ? 100 : undefined,
        }));
      }
    }
  }

  if (options.allowInternalArgs && workflow.script === 'marketplace:home:process') {
    addBooleanFlag('--use-credentials');
    addBooleanFlag('--drain');
    addValueFlag('--listing-id-file', (value) => validateWorkflowPathValue('--listing-id-file', value, RESOLVE_BATCH_DIR));
  }

  return { booleanFlags, valueValidators };
}

function validateWorkflowArgs(workflow, args, options = {}) {
  const { booleanFlags, valueValidators } = workflowArgSpec(workflow, options);
  const normalized = normalizeWorkflowArgs(args).map(normalizeArgToken).filter(Boolean);
  const safeArgs = [];

  for (let index = 0; index < normalized.length; index += 1) {
    const flag = normalized[index];
    validateFlagToken(flag);
    if (booleanFlags.has(flag)) {
      safeArgs.push(flag);
      continue;
    }
    const validator = valueValidators.get(flag);
    if (!validator) {
      throw workflowArgError(`Unsupported workflow argument: ${flag}`);
    }
    const value = normalized[index + 1];
    validator(value);
    safeArgs.push(flag, String(value));
    index += 1;
  }

  return safeArgs;
}

function validateWorkflowStartArgs(workflowId, args, options = {}) {
  const workflow = WORKFLOWS[workflowId];
  if (!workflow) {
    throw workflowArgError(`Unknown workflow: ${workflowId}`);
  }
  return validateWorkflowArgs(workflow, args, options);
}

function normalizeScreenshotRuntimeArgs(value) {
  const args = normalizeWorkflowArgs(value);
  const normalized = [];
  const valuedFlags = new Set([
    '--screenshot-format',
    '--screenshot-quality',
    '--artifact-budget-kb',
    '--worker-screenshot-format',
    '--worker-screenshot-quality',
  ]);
  const booleanFlags = new Set([
    '--screenshot-full-page',
    '--full-page-screenshot',
    '--screenshot-viewport',
    '--viewport-screenshot',
  ]);

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (booleanFlags.has(flag)) {
      normalized.push(flag);
      continue;
    }
    if (!valuedFlags.has(flag)) {
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      continue;
    }
    normalized.push(flag, value);
    index += 1;
  }

  return normalized;
}

function normalizeListingIds(value) {
  const source = Array.isArray(value) ? value : [value];
  return [...new Set(source
    .flatMap((item) => String(item || '').split(','))
    .map((item) => item.trim())
    .filter(Boolean))];
}

function placeholdersFor(values) {
  return values.map(() => '?').join(', ');
}

function getBacklogListingIdsByIds(db, listingIds) {
  const ids = normalizeListingIds(listingIds);
  if (ids.length === 0) {
    return [];
  }

  return db.prepare(`
    SELECT listing_id
    FROM homepage_listings
    WHERE listing_id IN (${placeholdersFor(ids)})
      AND detail_status IN ('pending', 'error', 'processing')
    ORDER BY
      CASE detail_status
        WHEN 'pending' THEN 0
        WHEN 'error' THEN 1
        ELSE 2
      END,
      COALESCE(last_seen_rank, 999999) ASC,
      last_seen_at DESC,
      first_seen_at ASC
  `).all(...ids).map((row) => row.listing_id);
}

function getListingIdsByIds(db, listingIds) {
  const ids = normalizeListingIds(listingIds);
  if (ids.length === 0) {
    return [];
  }

  return db.prepare(`
    SELECT listing_id
    FROM homepage_listings
    WHERE listing_id IN (${placeholdersFor(ids)})
    ORDER BY last_seen_at DESC, first_seen_at ASC
  `).all(...ids).map((row) => row.listing_id);
}

function getBacklogListingIdsByQuery(db, options = {}) {
  const query = buildListingIdsQuery({
    query: options.query || '',
    sort: options.sort || '',
    sortDirection: options.sortDirection || options.sortDir || '',
    excludeListingIds: options.excludeListingIds || [],
    backlogOnly: true,
  });
  return db.prepare(query.sql).all(...query.params).map((row) => row.listing_id);
}

function cryptoRandomSuffix() {
  return Math.random().toString(36).slice(2, 10);
}


// The resolve dispatch below originally only spoke SQLite (db.prepare), which
// throws "db.prepare is not a function" on the PostgreSQL runtime. These
// variants pick the right dialect; the SQLite versions are kept for that path.
async function getBacklogListingIdsByIdsAsync(db, listingIds) {
  const ids = normalizeListingIds(listingIds);
  if (ids.length === 0) return [];
  if (!isPostgresRuntimeDb(db)) return getBacklogListingIdsByIds(db, ids);
  const { rows } = await db.pool.query(`
    SELECT listing_id
    FROM homepage_listings
    WHERE listing_id = ANY($1::text[])
      AND detail_status IN ('pending', 'error', 'processing')
    ORDER BY
      CASE detail_status
        WHEN 'pending' THEN 0
        WHEN 'error' THEN 1
        ELSE 2
      END,
      COALESCE(last_seen_rank, 999999) ASC,
      last_seen_at DESC,
      first_seen_at ASC
  `, [ids]);
  return rows.map((row) => row.listing_id);
}

async function getListingIdsByIdsAsync(db, listingIds) {
  const ids = normalizeListingIds(listingIds);
  if (ids.length === 0) return [];
  if (!isPostgresRuntimeDb(db)) return getListingIdsByIds(db, ids);
  const { rows } = await db.pool.query(`
    SELECT listing_id
    FROM homepage_listings
    WHERE listing_id = ANY($1::text[])
    ORDER BY last_seen_at DESC, first_seen_at ASC
  `, [ids]);
  return rows.map((row) => row.listing_id);
}

async function getListingIdsByQueryAsync(db, options = {}) {
  const backlogOnly = options.backlogOnly !== false;
  if (!isPostgresRuntimeDb(db)) {
    if (backlogOnly) return getBacklogListingIdsByQuery(db, options);
    const res = queryHomepageListings(db, {
      query: options.query || '',
      sort: options.sort || '',
      sortDirection: options.sortDirection || options.sortDir || '',
      limit: Math.min(Math.max(1, Number(options.limit) || RESOLVE_BATCH_MAX), RESOLVE_BATCH_MAX),
      offset: 0,
    });
    const excluded = new Set(options.excludeListingIds || []);
    return (res.items || []).map((row) => row.listing_id).filter((id) => id && !excluded.has(id));
  }
  const query = buildPostgresListingIdsQuery({
    query: options.query || '',
    sort: options.sort || '',
    sortDirection: options.sortDirection || options.sortDir || '',
    excludeListingIds: options.excludeListingIds || [],
    backlogOnly,
    ...(options.limit ? { limit: options.limit } : {}),
  });
  const { rows } = await db.pool.query(query.sql, query.params);
  return rows.map((row) => row.listing_id);
}

async function getBacklogListingIdsByQueryAsync(db, options = {}) {
  return getListingIdsByQueryAsync(db, { ...options, backlogOnly: true });
}

function startManagedWorkflow(db, workflowId, extraArgs = [], options = {}) {
  const workflow = WORKFLOWS[workflowId];
  if (!workflow) {
    const error = new Error(`Unknown workflow: ${workflowId}`);
    error.statusCode = 400;
    throw error;
  }
  if (isRemoteWorkerProvisioningWorkflow(workflow)) {
    const error = new Error('Remote worker services are started by a sysadmin on the worker host.');
    error.statusCode = 403;
    throw error;
  }

  const running = getRunningManagedProcesses(db);
  const workerType = workflow.workerType || 'worker';
  const limit = workflowConcurrencyLimit(workflowId, workerType);
  const limitScope = workflowConcurrencyScope(workflowId, workerType);
  const runningForLimit = limitScope === 'workflow'
    ? running.filter((record) => record.workflowId === workflowId)
    : limitScope === 'workerType'
      ? running.filter((record) => (record.workerType || workflowTypeForId(record.workflowId)) === workerType)
      : [];
  if (Number.isFinite(limit) && runningForLimit.length >= limit) {
    const limitLabel = limitScope === 'workflow' ? workflow.label : `${workerType} worker`;
    const error = new Error(`${limitLabel} limit reached: ${runningForLimit.length}/${limit} running`);
    error.statusCode = 409;
    throw error;
  }
  const browserConflict = running.find((record) => {
    const runningWorkerType = record.workerType || workflowTypeForId(record.workflowId);
    if (!isBrowserWorkerType(workerType) || !isBrowserWorkerType(runningWorkerType)) {
      return false;
    }
    return isExclusiveBrowserWorkerType(workerType) || isExclusiveBrowserWorkerType(runningWorkerType);
  });
  if (browserConflict) {
    const error = new Error(
      `Interactive browser worker conflict: ${browserConflict.label || browserConflict.workflowId || browserConflict.id}. `
      + 'Profile onboarder needs exclusive browser access; stop it or wait until it finishes before starting another browser worker.',
    );
    error.statusCode = 409;
    throw error;
  }

  const rawInitialArgs = extraArgs.length > 0 ? extraArgs : buildDefaultArgsFromFields(fieldsForWorkflow(workflow));
  const initialArgs = validateWorkflowArgs(workflow, rawInitialArgs, {
    allowInternalArgs: options.allowInternalArgs === true,
  });
  const record = buildManagedProcessRecord(workflowId, initialArgs);
  const args = ensureManagedWorkerIdArg(initialArgs, record.id, workflow);
  record.args = args;
  const workflowEnv = { ...process.env };
  delete workflowEnv.MARKETPLACE_ADMIN_TOKEN;
  delete workflowEnv.MARKETPLACE_READONLY_TOKEN;
  const child = spawn('npm', ['run', workflow.script, '--', ...args], {
    cwd: process.cwd(),
    env: workflowEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  record.child = child;
  record.pid = child.pid;
  record.status = 'running';
  appendProcessLog(record, `started ${workflow.script} ${args.join(' ')}`);
  record.osAlive = pidIsAlive(record.pid);
  record.osCheckedAt = nowIso();

  insertWorkflowRunWithLifecycleEvent(db, {
    runId: record.id,
    workflowId: record.workflowId,
    label: record.label,
    script: record.script,
    args: record.args,
    pid: record.pid,
    status: record.status,
    startedAt: record.startedAt,
    updatedAt: record.osCheckedAt,
    osAlive: record.osAlive,
    logs: record.logs,
  });

  child.stdout.on('data', (chunk) => {
    appendProcessLog(record, chunk);
    scheduleManagedProcessSync(db, record);
  });
  child.stderr.on('data', (chunk) => {
    appendProcessLog(record, chunk);
    scheduleManagedProcessSync(db, record);
  });
  child.on('error', (error) => {
    record.status = 'error';
    record.exitedAt = nowIso();
    appendProcessLog(record, `process_error ${error.message}`);
    updateWorkflowRunWithLifecycleEvent(db, record.id, {
      workflowId: record.workflowId,
      label: record.label,
      script: record.script,
      args: record.args,
      pid: record.pid,
      status: record.status,
      exitedAt: record.exitedAt,
      exitCode: record.exitCode,
      signal: record.signal,
      osAlive: false,
      osCheckedAt: nowIso(),
      logs: record.logs,
    }, {
      reason: 'process_error',
      error: error.message,
    });
  });
  child.on('exit', (code, signal) => {
    record.status = record.stopRequested || record.status === 'stopping'
      ? 'terminated'
      : code === 0
        ? 'exited'
        : 'failed';
    record.exitedAt = nowIso();
    record.exitCode = code;
    record.signal = signal || '';
    record.child = null;
    appendProcessLog(record, `process_exit code=${code} signal=${signal || ''}`);
    updateWorkflowRunWithLifecycleEvent(db, record.id, {
      workflowId: record.workflowId,
      label: record.label,
      script: record.script,
      args: record.args,
      pid: record.pid,
      status: record.status,
      exitedAt: record.exitedAt,
      exitCode: record.exitCode,
      signal: record.signal,
      osAlive: false,
      osCheckedAt: nowIso(),
      logs: record.logs,
    }, {
      reason: record.status === 'terminated' ? 'shutdown' : 'process_exit',
    });
  });

  managedProcesses.set(record.id, record);
  return publicProcessRecord(record);
}

function stopManagedWorkflow(db, processId) {
  const record = managedProcesses.get(processId);
  const run = getWorkflowRun(db, processId);
  if (!record && !run) {
    const error = new Error(`Unknown process: ${processId}`);
    error.statusCode = 404;
    throw error;
  }

  if (!record) {
    const alive = pidIsAlive(run.pid);
    if (alive && isManagedStatusActive(run.status)) {
      const stopRequestedAt = nowIso();
      updateWorkflowRunWithLifecycleEvent(db, processId, {
        status: 'stopping',
        osCheckedAt: stopRequestedAt,
        osAlive: true,
        logs: [...run.logs, `[${stopRequestedAt}] stop requested`],
      }, {
        eventAt: stopRequestedAt,
        reason: 'stop_requested',
        signal: 'SIGTERM',
      });
      try {
        if (process.platform === 'win32') {
          process.kill(run.pid, 'SIGTERM');
        } else {
          process.kill(-run.pid, 'SIGTERM');
        }
      } catch (error) {
        const stopFailedAt = nowIso();
        updateWorkflowRunWithLifecycleEvent(db, processId, {
          status: 'stop_failed',
          osCheckedAt: stopFailedAt,
          osAlive: pidIsAlive(run.pid),
          logs: [...run.logs, `[${stopRequestedAt}] stop requested`, `[${stopFailedAt}] stop_signal_error ${error.message}`],
        }, {
          eventAt: stopFailedAt,
          reason: 'stop_signal_error',
          error: error.message,
        });
        return publicWorkflowRunRecord(getWorkflowRun(db, processId));
      }
      return publicWorkflowRunRecord(getWorkflowRun(db, processId));
    }
    const nextStatus = alive
      ? 'stopping'
      : run.status === 'stopping'
        ? 'terminated'
        : 'lost';
    updateWorkflowRunWithLifecycleEvent(db, processId, {
      status: nextStatus,
      exitedAt: nextStatus === 'terminated' || nextStatus === 'lost' ? nowIso() : run.exited_at,
      osCheckedAt: nowIso(),
      osAlive: alive,
      logs: alive ? [...run.logs, `[${nowIso()}] stop requested`] : run.logs,
    }, {
      reason: alive
        ? 'stop_requested'
        : nextStatus === 'terminated'
          ? 'shutdown'
          : 'process_missing',
    });
    return publicWorkflowRunRecord(getWorkflowRun(db, processId));
  }

  if (!record.child || (record.status !== 'running' && record.status !== 'starting')) {
    syncWorkflowRun(db, record);
    return publicProcessRecord(record);
  }

  record.status = 'stopping';
  record.stopRequested = true;
  appendProcessLog(record, 'stop requested');
  syncWorkflowRunWithLifecycleEvent(db, record, {}, { reason: 'stop_requested', signal: 'SIGTERM' });
  try {
    if (process.platform === 'win32') {
      record.child.kill('SIGTERM');
    } else {
      const group = -record.child.pid;
      process.kill(group, 'SIGTERM');
      // harmless safety net: a stopped (SIGSTOP) process only acts on SIGTERM once continued
      try { process.kill(group, 'SIGCONT'); } catch {}
      // Playwright's own SIGTERM handler closes the browser but does not exit the
      // process, so a worker could linger without its browser: force it after a grace period.
      setTimeout(() => {
        try {
          process.kill(group, 0);
        } catch {
          return; // whole group already gone
        }
        appendProcessLog(record, 'stop_escalated SIGKILL after 8s');
        try { process.kill(group, 'SIGKILL'); } catch {}
      }, 8000).unref();
    }
  } catch (error) {
    appendProcessLog(record, `stop_signal_error ${error.message}`);
    record.status = 'stop_failed';
    syncWorkflowRunWithLifecycleEvent(db, record, {
      osCheckedAt: nowIso(),
      osAlive: pidIsAlive(record.pid),
    }, {
      reason: 'stop_signal_error',
      error: error.message,
    });
    return publicProcessRecord(record);
  }
  return publicProcessRecord(record);
}

function restartManagedWorkflow(db, processId) {
  const run = getWorkflowRun(db, processId);
  if (!run) {
    const error = new Error(`Unknown process: ${processId}`);
    error.statusCode = 404;
    throw error;
  }

  const workflow = WORKFLOWS[run.workflow_id];
  if (!workflow) {
    const error = new Error(`Unknown workflow: ${run.workflow_id}`);
    error.statusCode = 400;
    throw error;
  }

  const restartArgs = argsWithoutManagedWorkerId(run.args || []);
  const restarted = startManagedWorkflow(db, run.workflow_id, restartArgs, {
    allowInternalArgs: true,
  });
  return {
    ...restarted,
    restartedFrom: run.run_id,
  };
}

const DEFAULT_JSON_MAX_BYTES = 4 * 1024 * 1024;
const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'SAMEORIGIN',
});

async function readRequestJson(request, { maxBytes = DEFAULT_JSON_MAX_BYTES } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body is too large.'), { statusCode: 413 });
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('Invalid JSON request.'), { statusCode: 400 });
  }
}

const GZIP_MIN_BYTES = 1024;

function writeJson(response, statusCode, payload) {
  // kept for the server-error recorder (createServer), which sees only the status otherwise
  if (statusCode >= 500 && payload && payload.error) response.marketplaceErrorMessage = String(payload.error);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptEncoding = String(response.req?.headers?.['accept-encoding'] || '');
  if (body.length >= GZIP_MIN_BYTES && /\bgzip\b/.test(acceptEncoding)) {
    const compressed = zlib.gzipSync(body);
    response.writeHead(statusCode, {
      ...SECURITY_HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'content-length': compressed.length,
    });
    response.end(compressed);
    return;
  }
  response.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
  });
  response.end(body);
}

function normalizeBoundedInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function tokenFromRequest(request, requestUrl) {
  const queryToken = requestUrl.searchParams.get('token') || requestUrl.searchParams.get('apiToken');
  if (queryToken) {
    return queryToken;
  }

  const headerToken = request.headers['x-api-token'];
  if (headerToken) {
    return Array.isArray(headerToken) ? headerToken[0] : headerToken;
  }

  const authorization = request.headers.authorization || '';
  const match = String(authorization).match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function accessForRequest(options, request, requestUrl) {
  const token = tokenFromRequest(request, requestUrl);
  if (token && options.adminToken && timingSafeEqualText(token, options.adminToken)) {
    return { role: 'admin', canWrite: true };
  }
  if (token && options.readOnlyToken && timingSafeEqualText(token, options.readOnlyToken)) {
    return { role: 'readonly', canWrite: false };
  }
  return { role: '', canWrite: false };
}

function authPayloadForAccess(access) {
  const canWrite = Boolean(access.canWrite);
  return {
    role: access.role,
    capabilities: {
      canRead: Boolean(access.role),
      canWrite,
      canManageQueue: canWrite,
      canManageWorkers: canWrite,
      canManageCredentials: canWrite,
      canManageHistory: canWrite,
    },
  };
}

function csvEscape(value) {
  const text = String(value ?? '');
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function renderCsv(rows, fields) {
  return [
    fields.join(','),
    ...rows.map((row) => fields.map((field) => csvEscape(row[field] ?? '')).join(',')),
  ].join('\n');
}

function readTradingHistoryFields() {
  return parseCsv(fs.readFileSync(TRADING_HISTORY_SCHEMA_PATH, 'utf8'))
    .map((row) => row.field_name)
    .filter(Boolean);
}

function rowLookupValue(row, names) {
  const entries = Object.entries(row || {});
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(row || {}, name) && row[name] !== '') {
      return row[name];
    }
    const match = entries.find(([key, value]) => key.toLowerCase() === name.toLowerCase() && value !== '');
    if (match) {
      return match[1];
    }
  }
  return '';
}

function rowLooksSold(row = {}) {
  const statusText = String(rowLookupValue(row, ['inventory_status', 'sale_status', 'status', 'decision', 'outcome']) || '').toLowerCase();
  return statusText === 'sold'
    || statusText === 'sold_profitable'
    || statusText === 'sold_break_even'
    || statusText === 'loss'
    || Boolean(rowLookupValue(row, ['sold_at', 'sold_price_cad', 'sold_price', 'sold']));
}

function normalizeInventoryStatus(row = {}) {
  const status = String(rowLookupValue(row, ['inventory_status', 'sale_status', 'status']) || '').trim().toLowerCase();
  if (status === 'hold' || status === 'listed' || status === 'sold') {
    return status;
  }
  if (rowLooksSold(row)) {
    return 'sold';
  }
  if (rowLookupValue(row, ['listed_at', 'list_price_cad', 'price_cad', 'price'])) {
    return 'listed';
  }
  return 'hold';
}

function normalizeRowsToFields(rows, fields) {
  const aliases = {
    inventory_status: ['sale_status', 'status', 'inventory status'],
    purchase_price_cad: ['cost', 'cost_cad', 'purchase_price', 'purchase price', 'purchase'],
    list_price_cad: ['price_cad', 'price', 'list_price', 'list price', 'listed', 'listed_cad'],
    sold_price_cad: ['sold', 'sold_cad', 'sold_price', 'sold price'],
    purchase_at: ['date', 'purchased', 'purchased_at', 'purchase date'],
    listed_at: ['listed date', 'listed_date'],
    sold_at: ['sold date', 'sold_date'],
    subcategory: ['kind', 'type'],
  };
  return rows.map((row) => Object.fromEntries(fields.map((field) => {
    const exact = row?.[field];
    if (exact !== undefined && exact !== '') {
      return [field, exact];
    }
    if (field === 'inventory_status') {
      return [field, normalizeInventoryStatus(row)];
    }
    if (field === 'sold_price_cad' && rowLooksSold(row)) {
      return [field, rowLookupValue(row, aliases.sold_price_cad) || rowLookupValue(row, ['price_cad', 'price'])];
    }
    if (field === 'list_price_cad' && rowLooksSold(row)) {
      return [field, rowLookupValue(row, aliases.list_price_cad)];
    }
    return [field, rowLookupValue(row, aliases[field] || [])];
  })));
}

function parseTradingHistoryCsv(text, fields = readTradingHistoryFields()) {
  return normalizeRowsToFields(parseCsv(text), fields);
}

function historyDbRowsToCsvRows(rows, fields) {
  return rows.map((row) => {
    const data = row.data || {};
    const normalized = Object.fromEntries(fields.map((field) => [field, data[field] ?? '']));
    if (!normalized.inventory_status) {
      normalized.inventory_status = normalizeInventoryStatus(normalized);
    }
    if (Array.isArray(row.listing_links)) {
      normalized._listing_links = row.listing_links;
    }
    return normalized;
  });
}

async function attachPurchaseHistoryListingLinks(db, rows, documentId) {
  const links = await purchaseHistoryStore(db).listPurchaseHistoryListingLinks({ documentId });
  const linksByRecord = links.reduce((accumulator, link) => {
    accumulator[link.record_id] ||= [];
    accumulator[link.record_id].push(link);
    return accumulator;
  }, {});
  return rows.map((row) => ({
    ...row,
    listing_links: linksByRecord[row.record_id] || [],
  }));
}

async function ensurePurchaseHistorySeedDocument(db, fields = readTradingHistoryFields()) {
  let documents = await purchaseHistoryStore(db).listPurchaseHistoryDocuments();
  if (documents.length > 0) {
    return documents;
  }

  const seeded = await purchaseHistoryStore(db).createPurchaseHistoryDocument({
    documentId: DEFAULT_PURCHASE_HISTORY_DOCUMENT_ID,
    name: 'Inventory Import',
    description: 'Seeded from output/trading-history.normalized.csv',
  });

  if (fs.existsSync(PURCHASE_HISTORY_CSV_PATH)) {
    const rows = parseTradingHistoryCsv(fs.readFileSync(PURCHASE_HISTORY_CSV_PATH, 'utf8'), fields);
    if (rows.length > 0) {
      await purchaseHistoryStore(db).upsertPurchaseHistoryRows(seeded.document_id, rows);
    }
  }

  documents = await purchaseHistoryStore(db).listPurchaseHistoryDocuments();
  return documents;
}

async function selectedPurchaseHistoryDocument(db, requestedDocumentId, fields = readTradingHistoryFields()) {
  const documents = await ensurePurchaseHistorySeedDocument(db, fields);
  if (!documents.length) {
    return null;
  }
  if (requestedDocumentId) {
    const requested = documents.find((document) => document.document_id === requestedDocumentId)
      || await purchaseHistoryStore(db).getPurchaseHistoryDocument(requestedDocumentId);
    if (requested) {
      return requested;
    }
  }
  return documents[0];
}

function nextPurchaseHistoryRecordId(rows) {
  const prefix = `manual-history-${new Date().getFullYear()}-`;
  const next = rows.reduce((max, row) => {
    const match = String(row.record_id || '').match(/^manual-history-\d{4}-(\d+)$/);
    return match ? Math.max(max, Number.parseInt(match[1], 10)) : max;
  }, 0) + 1;
  return `${prefix}${String(next).padStart(3, '0')}`;
}

function parseHistoryNumber(value) {
  const text = String(value ?? '').replace(/[$,%\s,]/g, '');
  if (!text) {
    return null;
  }
  const number = Number.parseFloat(text);
  return Number.isFinite(number) ? number : null;
}

function formatHistoryNumber(value, digits = 2) {
  if (!Number.isFinite(value)) {
    return '';
  }
  return String(Number(value.toFixed(digits)));
}

function daysBetweenDates(startDate, endDate) {
  if (!startDate || !endDate) {
    return '';
  }
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return '';
  }
  return String(Math.round((end - start) / 86400000));
}

function applyPurchaseHistoryCalculations(row) {
  const purchase = parseHistoryNumber(row.purchase_price_cad);
  let sold = parseHistoryNumber(row.sold_price_cad);
  const list = parseHistoryNumber(row.list_price_cad);
  const inventoryStatus = normalizeInventoryStatus(row);
  const isSold = inventoryStatus === 'sold';
  row.inventory_status = inventoryStatus;
  const extraCostFields = [
    'fees_cad',
    'shipping_cad',
    'tax_cad',
    'travel_cost_cad',
    'repair_cost_cad',
    'other_cost_cad',
  ];
  const extraCosts = extraCostFields
    .map((field) => parseHistoryNumber(row[field]) || 0)
    .reduce((sum, value) => sum + value, 0);
  const netCost = purchase !== null || extraCosts > 0 ? (purchase || 0) + extraCosts : null;
  if (netCost !== null) {
    row.net_cost_cad = formatHistoryNumber(netCost, 0);
  }

  if (isSold && sold === null && list !== null) {
    sold = list;
    row.sold_price_cad = formatHistoryNumber(sold, 0);
  }

  const expectedSell = (isSold ? sold : null) ?? list;
  if (expectedSell !== null) {
    row.expected_sell_price_cad = formatHistoryNumber(expectedSell, 0);
  }
  if (expectedSell !== null && netCost !== null) {
    row.expected_net_margin_cad = formatHistoryNumber(expectedSell - netCost, 0);
  }
  if (isSold && sold !== null && netCost !== null) {
    const profit = sold - netCost;
    row.realized_profit_cad = formatHistoryNumber(profit, 0);
    row.roi_percent = netCost > 0 ? formatHistoryNumber((profit / netCost) * 100, 1) : '';
    row.outcome = profit > 0 ? 'sold_profitable' : profit < 0 ? 'loss' : 'sold_break_even';
    row.decision = 'sold';
  } else if (!isSold) {
    row.realized_profit_cad = '';
    row.roi_percent = '';
    if (!row.outcome || row.outcome === 'sold_profitable' || row.outcome === 'sold_break_even' || row.outcome === 'loss') {
      row.outcome = 'pending';
    }
    if (row.decision === 'sold') {
      row.decision = 'bought';
    }
  } else if (!row.outcome) {
    row.outcome = 'pending';
  }

  const startDate = row.listed_at || row.purchase_at || row.decision_at;
  row.days_to_sell = daysBetweenDates(startDate, row.sold_at);
  return row;
}

function sanitizePurchaseHistoryRow(input, fields, existingRows) {
  const row = Object.fromEntries(fields.map((field) => [field, String(input?.[field] ?? '').trim()]));
  const now = new Date().toISOString();
  row.record_id ||= nextPurchaseHistoryRecordId(existingRows);
  row.record_version ||= '1';
  row.record_source ||= 'manual';
  row.source_platform ||= 'other';
  row.transaction_type ||= 'buy';
  row.inventory_status ||= normalizeInventoryStatus(row);
  row.decision ||= row.inventory_status === 'sold' ? 'sold' : 'bought';
  row.outcome ||= 'pending';
  row.category ||= 'camera_gear';
  row.subcategory ||= 'camera_body';
  row.bundle_type ||= 'single';
  row.seller_type ||= 'unknown';
  row.location_region ||= 'BC';
  row.location_country ||= 'CA';
  row.confidence_score ||= '0.75';
  row.price_confidence_score ||= row.sold_price_cad ? '0.9' : '0.7';
  row.identity_confidence_score ||= '0.85';
  row.condition_risk_score ||= '0.2';
  row.seller_risk_score ||= '0.1';
  row.watchlist_match ||= 'true';
  row.created_at ||= now;
  row.updated_at = now;
  if (!row.title) {
    row.title = [row.brand, row.model, row.variant].filter(Boolean).join(' ');
  }
  if (!row.canonical_key) {
    row.canonical_key = [row.brand, row.model, row.mount]
      .filter(Boolean)
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }
  return applyPurchaseHistoryCalculations(row);
}

async function purchaseHistoryPayload(db, access, requestedDocumentId = '') {
  const fields = readTradingHistoryFields();
  const documents = await ensurePurchaseHistorySeedDocument(db, fields);
  const document = await selectedPurchaseHistoryDocument(db, requestedDocumentId, fields);
  const dbRows = document
    ? await attachPurchaseHistoryListingLinks(db, await purchaseHistoryStore(db).listPurchaseHistoryRows(document.document_id), document.document_id)
    : [];
  const rows = historyDbRowsToCsvRows(dbRows, fields);
  return {
    fields,
    documents,
    document,
    rows,
    stats: {
      totalRows: rows.length,
    },
    auth: authPayloadForAccess(access),
  };
}

function relationshipLabel(value) {
  return value === 'same_listing' ? 'same listing' : 'same model';
}

async function addManualListingLink(db, body = {}) {
  const documentId = String(body.documentId || body.document_id || '').trim();
  const recordId = String(body.recordId || body.record_id || '').trim();
  const sourceUrl = String(body.url || body.href || '').trim();
  const listingId = extractListingId(sourceUrl);
  if (!documentId || !recordId) {
    const error = new Error('Choose an inventory record before linking a listing.');
    error.statusCode = 400;
    throw error;
  }
  if (!listingId) {
    const error = new Error('Expected a Facebook Marketplace item URL.');
    error.statusCode = 400;
    throw error;
  }
  const href = canonicalizeListingUrl(sourceUrl);
  const relationshipType = String(body.relationshipType || body.relationship_type || 'same_model')
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_') === 'same_listing'
    ? 'same_listing'
    : 'same_model';
  const linkedAt = new Date().toISOString();
  const inventoryRow = (await purchaseHistoryStore(db).listPurchaseHistoryRows(documentId)).find((row) => row.record_id === recordId);
  if (!inventoryRow) {
    const error = new Error(`Unknown purchase history record: ${recordId}`);
    error.statusCode = 404;
    throw error;
  }
  const inventoryData = inventoryRow.data || {};
  const title = inventoryData.title || inventoryRow.title || [inventoryData.brand, inventoryData.model].filter(Boolean).join(' ');
  const listingCard = {
    listingId,
    href,
    title,
    text: [
      relationshipLabel(relationshipType),
      inventoryData.brand || '',
      inventoryData.model || '',
      inventoryData.mount || '',
    ].filter(Boolean).join(' / '),
    source: 'manual',
    sourceKeyword: relationshipType,
  };
  const listingOptions = { source: 'manual', sourceKeyword: relationshipType, seenAt: linkedAt };
  const listingResult = isPostgresRuntimeDb(db)
    ? await db.stores.listings.upsertHomepageListingWithStatus(listingCard, listingOptions)
    : upsertHomepageListingWithStatus(db, listingCard, listingOptions);
  const listingEvent = {
    listingId,
    eventType: 'listing_observed',
    eventAt: linkedAt,
    workerId: 'manual',
    sourceUrl: href,
    status: listingResult.row?.detail_status || 'pending',
    content: {
      listingId,
      href,
      source: 'manual',
      relationshipType,
      documentId,
      recordId,
    },
  };
  if (isPostgresRuntimeDb(db)) await db.stores.workerEvents.appendListingEvent(listingEvent);
  else appendListingEvent(db, listingEvent);
  const link = await purchaseHistoryStore(db).upsertPurchaseHistoryListingLink({
    documentId,
    recordId,
    listingId,
    href,
    relationshipType,
    note: body.note || '',
  }, {
    linkedAt,
  });
  const fetch = null; // a resolve task is queued by the route when asked
  return {
    listing: listingResult.row,
    link,
    fetch,
  };
}

async function addManualBacklogListing(db, body = {}) {
  const sourceUrl = String(body.url || body.href || '').trim();
  const listingId = extractListingId(sourceUrl);
  if (!listingId) {
    const error = new Error('Expected a Facebook Marketplace item URL.');
    error.statusCode = 400;
    throw error;
  }
  const href = canonicalizeListingUrl(sourceUrl);
  const addedAt = new Date().toISOString();
  const title = String(body.title || '').trim();
  const sourceKeyword = String(body.sourceKeyword || body.source_keyword || 'manual_url').trim() || 'manual_url';
  const listingResult = upsertHomepageListingWithStatus(db, {
    listingId,
    href,
    title,
    text: title || 'Manually added Marketplace URL',
    source: 'manual',
    sourceKeyword,
  }, {
    source: 'manual',
    sourceKeyword,
    seenAt: addedAt,
  });
  appendListingEvent(db, {
    listingId,
    eventType: 'listing_observed',
    eventAt: addedAt,
    workerId: 'manual',
    sourceUrl: href,
    status: listingResult.row?.detail_status || 'pending',
    content: {
      listingId,
      href,
      source: 'manual',
      sourceKeyword,
    },
  });
  const fetch = null; // a resolve task is queued by the route when asked
  return {
    listing: listingResult.row,
    outcome: listingResult.outcome,
    fetch,
  };
}

function writeCsv(response, filename, rows, fields) {
  response.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
  });
  response.end(`${renderCsv(rows, fields)}\n`);
}

function readListingsResultStats(db, options = {}) {
  const queries = buildListingsStatsQueries(options);
  const rows = (query) => db.prepare(query.sql).all(...query.params);
  return {
    ...summarizeListingPriceCounts(rows(queries.priceCounts)),
    statusCounts: normalizeCountRows(rows(queries.statusCounts)),
    sourceCounts: normalizeCountRows(rows(queries.sourceCounts)),
  };
}

function createSqliteListingReadStore(db) {
  return {
    dialect: 'sqlite',
    async listListings(options = {}) {
      const listingsQuery = buildListingsQuery(options);
      const countQuery = buildCountQuery({
        query: options.query || '',
        excludeListingIds: options.excludeListingIds,
      });
      const rows = db.prepare(listingsQuery.sql).all(...listingsQuery.params);
      const total = db.prepare(countQuery.sql).get(...countQuery.params).total;
      return {
        query: options.query || '',
        parsedQuery: listingsQuery.parsedQuery,
        sort: listingsQuery.parsedQuery.sort,
        sortDirection: listingsQuery.parsedQuery.sortDirection,
        limit: listingsQuery.limit,
        offset: listingsQuery.offset,
        total,
        rows,
      };
    },
    async countListings(options = {}) {
      const countQuery = buildCountQuery({ query: options.query || '', excludeListingIds: options.excludeListingIds });
      return Number(db.prepare(countQuery.sql).get(...countQuery.params).total || 0);
    },
    async readListingsResultStats(options = {}) {
      return readListingsResultStats(db, options);
    },
  };
}

function normalizeListingReadStoreMode(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[_-]+/g, '_');
  if (['postgres', 'postgresql', 'pg'].includes(normalized)) return 'postgres';
  if (['', 'sqlite', 'sqlite3', 'local'].includes(normalized)) return 'sqlite';
  throw new Error(`Unsupported listing read store mode: ${value}`);
}

function listingReadStoreModeForOptions(options = {}) {
  if (options.listingReadStoreMode) {
    return normalizeListingReadStoreMode(options.listingReadStoreMode);
  }
  if (process.env.MARKETPLACE_LISTING_READ_POSTGRES === '1') {
    return 'postgres';
  }
  return normalizeListingReadStoreMode(process.env.MARKETPLACE_LISTING_READ_STORE || 'sqlite');
}

function createListingReadStore(options = {}, db) {
  if (options.listingReadStore) {
    return options.listingReadStore;
  }
  const mode = listingReadStoreModeForOptions(options);
  if (mode === 'postgres') {
    const readerOptions = {
      ...(options.listingReadPostgresReaderOptions || {}),
    };
    if (options.listingReadPostgresPool) {
      readerOptions.pool = options.listingReadPostgresPool;
    }
    if (options.listingReadPostgresUrl) {
      readerOptions.connectionString = options.listingReadPostgresUrl;
    }
    return createMarketplacePostgresReader(readerOptions);
  }
  return createSqliteListingReadStore(db);
}

function writeAuthError(response, access) {
  if (!access.role) {
    writeJson(response, 401, { error: 'Missing or invalid API token' });
    return;
  }
  writeJson(response, 403, { error: 'Read-only token cannot perform this action' });
}

function writeRemoteWorkerAuthError(response, code = 'invalid_worker_token', message = 'Missing or invalid worker token.') {
  writeJson(response, 401, {
    error: {
      code,
      message,
    },
  });
}

function remoteWorkerTokenForOptions(options) {
  return String(options.workerToken || process.env.MARKETPLACE_REMOTE_WORKER_TOKEN || process.env.MARKETPLACE_WORKER_TOKEN || '').trim();
}

function remoteWorkerAccessForRequest(options, request) {
  const expectedToken = remoteWorkerTokenForOptions(options);
  const parsed = parseWorkerAuthorization(request.headers.authorization || '');
  if (!expectedToken || parsed.scheme !== 'bearer' || !timingSafeEqualText(parsed.token, expectedToken)) {
    return {
      ok: false,
      error: {
        code: 'invalid_worker_token',
        message: 'Missing or invalid worker token.',
      },
    };
  }
  return { ok: true };
}

function normalizeRemoteWorkerStoreMode(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[_-]+/g, '_');
  if (['postgres', 'postgresql', 'pg'].includes(normalized)) return 'postgres';
  if (['', 'sqlite', 'sqlite3', 'local'].includes(normalized)) return 'sqlite';
  throw new Error(`Unsupported remote worker store mode: ${value}`);
}

function remoteWorkerStoreModeForOptions(options = {}) {
  if (options.remoteWorkerStoreMode) {
    return normalizeRemoteWorkerStoreMode(options.remoteWorkerStoreMode);
  }
  if (process.env.MARKETPLACE_REMOTE_WORKER_POSTGRES === '1') {
    return 'postgres';
  }
  return normalizeRemoteWorkerStoreMode(process.env.MARKETPLACE_REMOTE_WORKER_STORE || 'sqlite');
}


function createRemoteWorkerApiStore(options = {}, db) {
  if (options.remoteWorkerStore) {
    return options.remoteWorkerStore;
  }
  const mode = remoteWorkerStoreModeForOptions(options);
  if (mode === 'postgres') {
    const storeOptions = {
      ...(options.remoteWorkerPostgresStoreOptions || {}),
    };
    if (options.remoteWorkerPostgresPool) {
      storeOptions.pool = options.remoteWorkerPostgresPool;
    }
    if (options.remoteWorkerPostgresUrl) {
      storeOptions.connectionString = options.remoteWorkerPostgresUrl;
    }
    return createRemoteWorkerPostgresStore(storeOptions);
  }
  return createSqliteRemoteWorkerStore(db);
}

function remoteWorkerHealthState(row = {}) {
  const endedAt = String(row.ended_at || '').trim();
  const runtimeState = String(row.runtime_state || '').trim();
  const livenessState = String(row.liveness_state || '').trim();
  const lastSeenMs = Date.parse(row.last_seen_at || '');
  const ageMs = Number.isFinite(lastSeenMs) ? Date.now() - lastSeenMs : Infinity;
  const activeClaims = Number(row.active_claim_count || 0);
  const queuedCommands = Number(row.queued_command_count || 0);
  const pendingEvents = Number(row.pending_event_count || 0);

  if (endedAt) return 'ended';
  if (livenessState === 'offline' || ageMs > 5 * 60 * 1000) return 'offline';
  if (ageMs > 2 * 60 * 1000) return 'stale';
  if (['working', 'starting', 'stopping'].includes(runtimeState) || activeClaims > 0) return 'working';
  if (pendingEvents > 0) return 'syncing';
  if (queuedCommands > 0) return 'queued';
  if (['idle', 'waiting', 'sleeping', ''].includes(runtimeState)) return 'standby';
  return runtimeState;
}

function remoteWorkerAgeSeconds(row = {}) {
  const lastSeenMs = Date.parse(row.last_seen_at || '');
  if (!Number.isFinite(lastSeenMs)) return null;
  return Math.max(0, Math.round((Date.now() - lastSeenMs) / 1000));
}

function isPostgresRuntimeDb(db) {
  return Boolean(db && db.dialect === 'postgres' && db.stores && db.pool);
}

// Trade & Match documents, rows, links and events: the PostgreSQL store on a
// PostgreSQL runtime, the synchronous SQLite functions otherwise. Always await.
const SQLITE_PURCHASE_HISTORY = {
  createPurchaseHistoryDocument,
  listPurchaseHistoryDocuments,
  getPurchaseHistoryDocument,
  listPurchaseHistoryRows,
  upsertPurchaseHistoryRows,
  mergePurchaseHistoryDocuments,
  listPurchaseHistoryListingLinks,
  upsertPurchaseHistoryListingLink,
  listPurchaseHistoryEvents,
};

function purchaseHistoryStore(db) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory;
  return Object.fromEntries(Object.entries(SQLITE_PURCHASE_HISTORY)
    .map(([name, fn]) => [name, async (...args) => fn(db, ...args)]));
}

function remoteWorkerUiRow(row) {
  const displayState = remoteWorkerHealthState(row);
  return {
    sessionId: row.session_id,
    workerId: row.worker_id,
    workerType: row.worker_type,
    strategy: row.strategy,
    workerVersion: row.worker_version || '',
    sourceId: row.source_id || '',
    status: row.status || '',
    livenessState: row.liveness_state || '',
    runtimeState: row.runtime_state || '',
    displayState,
    standby: displayState === 'standby',
    lastLocalSequence: row.last_local_sequence || 0,
    lastAckedSequence: row.last_acked_sequence || 0,
    pendingEventCount: row.pending_event_count || 0,
    activeClaimCount: row.active_claim_count || 0,
    queuedCommandCount: row.queued_command_count || 0,
    eventCount: row.event_count || 0,
    latestEventType: row.latest_event_type || '',
    latestEventAt: row.latest_event_at || '',
    registeredAt: row.registered_at || '',
    lastSeenAt: row.last_seen_at || '',
    lastSeenAgeSeconds: remoteWorkerAgeSeconds(row),
    updatedAt: row.updated_at || '',
    endedAt: row.ended_at || '',
    lastError: row.last_error || '',
    capabilities: parseSafeJsonObject(row.capabilities_json || '{}'),
  };
}

async function listRemoteWorkersForUiAsync(db, options = {}) {
  if (!isPostgresRuntimeDb(db)) return listRemoteWorkersForUi(db, options);
  const limit = normalizeBoundedInteger(options.limit, 100, 1, 250);
  const result = await db.pool.query(`
    SELECT
      s.*,
      (
        SELECT COUNT(*)
        FROM remote_worker_claims c
        WHERE c.session_id = s.session_id
          AND c.status IN ('claimed', 'renewed')
          AND c.expires_at > $1
      ) AS active_claim_count,
      (
        SELECT COUNT(*)
        FROM remote_worker_commands cmd
        WHERE cmd.status = 'queued'
          AND (cmd.session_id = '' OR cmd.session_id = s.session_id)
          AND (cmd.worker_id = '' OR cmd.worker_id = s.worker_id)
          AND (cmd.worker_type = '' OR cmd.worker_type = s.worker_type)
          AND (cmd.strategy = '' OR cmd.strategy = s.strategy)
      ) AS queued_command_count,
      (
        SELECT COUNT(*)
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
      ) AS event_count,
      (
        SELECT e.event_type
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
        ORDER BY e.event_at DESC, e.received_at DESC
        LIMIT 1
      ) AS latest_event_type,
      (
        SELECT MAX(e.event_at)
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
      ) AS latest_event_at
    FROM remote_worker_sessions s
    ORDER BY COALESCE(NULLIF(s.last_seen_at, ''), s.registered_at) DESC
    LIMIT $2
  `, [new Date().toISOString(), limit]);
  return (result.rows || []).map(remoteWorkerUiRow);
}

async function listWorkflowRunsForUiAsync(db, options = {}) {
  if (!isPostgresRuntimeDb(db)) {
    return publicWorkflowRunRecords(db, listWorkflowRuns(db, { limit: 50 }), options);
  }
  const runs = await db.stores.workflow.listWorkflowRuns({ limit: 50 });
  return publicWorkflowRunRecords(db, runs, { ...options, includeStats: false });
}

async function refreshResolveQueueRunStatusesAsync(db) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.refreshResolveQueueRunStatuses();
  return refreshResolveQueueRunStatuses(db);
}

async function listSummaryQueryCardsAsync(db) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.listSummaryQueryCards();
  return listSummaryQueryCards(db);
}

async function upsertSummaryQueryCardAsync(db, card) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.upsertSummaryQueryCard(card);
  return upsertSummaryQueryCard(db, card);
}

async function deleteSummaryQueryCardAsync(db, cardId) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.deleteSummaryQueryCard(cardId);
  return deleteSummaryQueryCard(db, cardId);
}

async function listWorkerParameterProfilesAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.listWorkerParameterProfiles(options);
  return listWorkerParameterProfiles(db, options);
}
async function upsertWorkerParameterProfileAsync(db, profile) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.upsertWorkerParameterProfile(profile);
  return upsertWorkerParameterProfile(db, profile);
}
async function deleteWorkerParameterProfileAsync(db, profileId) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.deleteWorkerParameterProfile(profileId);
  return deleteWorkerParameterProfile(db, profileId);
}
async function listSavedQueriesAsync(db) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.listSavedQueries();
  return listSavedQueries(db);
}

async function upsertSavedQueryAsync(db, query) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.upsertSavedQuery(query);
  return upsertSavedQuery(db, query);
}

async function setSavedQueryOverviewAsync(db, queryId, showInOverview) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.setSavedQueryOverview(queryId, showInOverview);
  return setSavedQueryOverview(db, queryId, showInOverview);
}

async function setSavedQueryPositionsAsync(db, queryIds) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.setSavedQueryPositions(queryIds);
  return setSavedQueryPositions(db, queryIds);
}

// The watchlist API.
//   GET    /api/watchlist                 the items (with their listing) and counts
//   GET    /api/watchlist/ids             the watched listing ids (for the Watch buttons)
//   POST   /api/watchlist                 { listingId, note?, targetPrice? } follow a listing
//   PATCH  /api/watchlist/:id             { note?, status?, targetPrice? }
//   DELETE /api/watchlist/:id             stop following
//   POST   /api/watchlist/:id/check       check it at the next timer round
//   POST   /api/watchlist/seen            { listingId? } the changes were looked at
//   GET    /api/watchlist/:id/events      what changed, newest first
//   POST   /api/watchlist/schedule        make the checking schedule again (after it was deleted)
// Following a listing makes the checking schedule when there is none.
async function handleWatchlist(request, response, requestUrl, access, store, checks) {
  const path = requestUrl.pathname.slice('/api/watchlist'.length).replace(/^\//, '');
  const [rawId, action] = path.split('/');
  const listingId = rawId ? decodeURIComponent(rawId) : '';
  const write = !['GET', 'HEAD'].includes(request.method);
  if (write && !access.canWrite) {
    writeAuthError(response, access);
    return;
  }
  const notFound = () => writeJson(response, 404, { error: `Not on the watchlist: ${listingId}` });
  if (request.method === 'GET' && !listingId) {
    writeJson(response, 200, { items: await store.list(), counts: await store.counts(), checks: await checks.describe() });
  } else if (request.method === 'GET' && listingId === 'ids') {
    writeJson(response, 200, { ids: await store.watchedIds(), counts: await store.counts() });
  } else if (request.method === 'POST' && !listingId) {
    const body = await readRequestJson(request);
    const item = await store.add({ listingId: body.listingId, note: body.note, targetPrice: body.targetPrice });
    const { created } = await checks.ensure();
    writeJson(response, 201, { item, checks: await checks.describe(), scheduleCreated: created });
  } else if (request.method === 'POST' && listingId === 'schedule') {
    const { created } = await checks.ensure();
    writeJson(response, created ? 201 : 200, { checks: await checks.describe(), scheduleCreated: created });
  } else if (request.method === 'POST' && listingId === 'seen') {
    const body = await readRequestJson(request);
    await store.markSeen(body.listingId || null);
    writeJson(response, 200, { counts: await store.counts() });
  } else if (request.method === 'GET' && action === 'events') {
    writeJson(response, 200, { events: await store.listEvents(listingId) });
  } else if (request.method === 'POST' && action === 'check') {
    const item = await store.checkSoon(listingId);
    if (!item) return notFound();
    writeJson(response, 200, { item });
  } else if (request.method === 'PATCH' && listingId && !action) {
    const item = await store.update(listingId, await readRequestJson(request));
    if (!item) return notFound();
    writeJson(response, 200, { item });
  } else if (request.method === 'DELETE' && listingId && !action) {
    const item = await store.remove(listingId);
    if (!item) return notFound();
    writeJson(response, 200, { removed: item });
  } else {
    writeJson(response, 405, { error: `${request.method} ${requestUrl.pathname} is not a watchlist action.` });
  }
}

// The saved views as YAML (GET), or a YAML document checked (dryRun, the default) or applied
// (POST). An apply writes the planned creates and updates, the tile order, then any prune.
async function handleSavedQueriesYaml(request, response, requestUrl, db, access) {
  if (request.method === 'GET') {
    const queries = await listSavedQueriesAsync(db);
    const yaml = exportSavedQueriesYaml(queries);
    if (requestUrl.searchParams.get('format') === 'yaml') {
      response.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
      response.end(yaml);
    } else {
      writeJson(response, 200, { yaml, count: queries.length });
    }
    return;
  }
  if (!access.canWrite) {
    writeAuthError(response, access);
    return;
  }
  const body = await readRequestJson(request);
  const dryRun = body.dryRun !== false;
  const prune = body.prune === true;
  const parsed = parseSavedQueriesYaml(typeof body.yaml === 'string' ? body.yaml : '');
  const existing = await listSavedQueriesAsync(db);
  const plan = planSavedQueryDiff(existing, parsed.queries, { prune });
  if (parsed.errors.length) {
    writeJson(response, 400, { ok: false, dryRun: true, error: parsed.errors.join(' | '), errors: parsed.errors, plan });
    return;
  }
  if (dryRun || !planHasChanges(plan)) {
    writeJson(response, 200, { ok: true, dryRun: true, errors: [], plan });
    return;
  }
  const desired = new Map(parsed.queries.map((entry) => [entry.key, entry]));
  const placed = new Map(plan.positions.map((key, index) => [key, index + 1]));
  for (const { key } of [...plan.create, ...plan.update]) {
    const entry = desired.get(key);
    await upsertSavedQueryAsync(db, { id: key, label: entry.label, query: entry.query, showInOverview: entry.pinned, position: placed.get(key) });
  }
  let pruned = 0;
  for (const { key } of plan.prune) {
    if (await deleteSavedQueryAsync(db, key)) pruned += 1;
  }
  await setSavedQueryPositionsAsync(db, plan.positions);
  writeJson(response, 200, {
    ok: true,
    dryRun: false,
    applied: { created: plan.create.length, updated: plan.update.length, pruned, reordered: Boolean(plan.order) },
    plan,
  });
}

async function deleteSavedQueryAsync(db, queryId) {
  if (isPostgresRuntimeDb(db)) return db.stores.config.deleteSavedQuery(queryId);
  return deleteSavedQuery(db, queryId);
}

async function countBacklogCandidatesAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.listings.countBacklogCandidates(options);
  return countBacklogCandidates(db, options);
}

async function listBacklogCandidatesAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.listings.listBacklogCandidates(options);
  return listBacklogCandidates(db, options);
}

async function listResolveQueueItemsAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.listResolveQueueItems(options);
  return listResolveQueueItems(db, options);
}

async function listListingResolverAssignmentsAsync(db, listingIds = []) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.listListingResolverAssignments(listingIds);
  return listListingResolverAssignments(db, listingIds);
}

async function listResolveQueueEventsAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.listResolveQueueEvents(options);
  return listResolveQueueEvents(db, options);
}

async function getResolveQueueCountsAsync(db) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.getResolveQueueCounts();
  return getResolveQueueCounts(db);
}

async function clearResolveQueueItemsAsync(db, listingIds = [], options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.clearResolveQueueItems(listingIds, options);
  return clearResolveQueueItems(db, listingIds, options);
}

async function markResolveQueueDispatchedAsync(db, listingIds = [], workflowRunId = '', options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.resolveQueue.markResolveQueueDispatched(listingIds, workflowRunId, options);
  return markResolveQueueDispatched(db, listingIds, workflowRunId, options);
}

async function listPurchaseHistoryMatchQueueAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory.listPurchaseHistoryMatchQueue(options);
  return listPurchaseHistoryMatchQueue(db, options);
}

async function listRandomPurchaseHistoryMatchesAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory.listRandomPurchaseHistoryMatches(options);
  return listRandomPurchaseHistoryMatches(db, options);
}

async function countPurchaseHistoryMatchQueueAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory.countPurchaseHistoryMatchQueue(options);
  return countPurchaseHistoryMatchQueue(db, options);
}

async function updatePurchaseHistoryMatchQueueStatusAsync(db, match = {}, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory.updatePurchaseHistoryMatchQueueStatus(match, options);
  return updatePurchaseHistoryMatchQueueStatus(db, match, options);
}

async function scanPurchaseHistoryListingMatchesAsync(db, options = {}) {
  if (isPostgresRuntimeDb(db)) return db.stores.purchaseHistory.scanPurchaseHistoryListingMatches(options);
  return scanPurchaseHistoryListingMatches(db, options);
}

function listRemoteWorkersForUi(db, options = {}) {
  const limit = normalizeBoundedInteger(options.limit, 100, 1, 250);
  const rows = db.prepare(`
    SELECT
      s.*,
      (
        SELECT COUNT(*)
        FROM remote_worker_claims c
        WHERE c.session_id = s.session_id
          AND c.status IN ('claimed', 'renewed')
          AND c.expires_at > ?
      ) AS active_claim_count,
      (
        SELECT COUNT(*)
        FROM remote_worker_commands cmd
        WHERE cmd.status = 'queued'
          AND (cmd.session_id = '' OR cmd.session_id = s.session_id)
          AND (cmd.worker_id = '' OR cmd.worker_id = s.worker_id)
          AND (cmd.worker_type = '' OR cmd.worker_type = s.worker_type)
          AND (cmd.strategy = '' OR cmd.strategy = s.strategy)
      ) AS queued_command_count,
      (
        SELECT COUNT(*)
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
      ) AS event_count,
      (
        SELECT e.event_type
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
        ORDER BY e.event_at DESC, e.received_at DESC
        LIMIT 1
      ) AS latest_event_type,
      (
        SELECT MAX(e.event_at)
        FROM remote_worker_event_ingest e
        WHERE e.session_id = s.session_id
      ) AS latest_event_at
    FROM remote_worker_sessions s
    ORDER BY COALESCE(NULLIF(s.last_seen_at, ''), s.registered_at) DESC
    LIMIT ?
  `).all(new Date().toISOString(), limit);

  return rows.map(remoteWorkerUiRow);
}

function getRemoteWorkerForUi(db, sessionId) {
  return listRemoteWorkersForUi(db, { limit: 250 })
    .find((worker) => worker.sessionId === String(sessionId || '').trim()) || null;
}

function createRemoteWorkerUiCommand(db, sessionId, body = {}) {
  const session = getRemoteWorkerSession(db, sessionId);
  if (!session) {
    const error = new Error(`Unknown remote worker session: ${sessionId}`);
    error.statusCode = 404;
    error.code = 'remote_worker_session_not_found';
    throw error;
  }
  const commandType = String(body.commandType || body.type || body.command || '').trim();
  const allowed = new Set(['drain', 'resume', 'shutdown']);
  if (!allowed.has(commandType)) {
    const error = new Error(`Unsupported remote worker UI command: ${commandType || '(empty)'}`);
    error.statusCode = 400;
    error.code = 'unsupported_remote_worker_command';
    throw error;
  }
  if (commandType === 'resume' && parseSafeJsonObject(session.capabilities_json).resumeControl !== true) {
    throw workflowArgError('Update this worker before sending a Resume command.');
  }
  const commandId = createRemoteWorkerCommand(db, {
    sessionId: session.session_id,
    workerId: session.worker_id,
    workerType: session.worker_type,
    strategy: session.strategy,
    commandType,
    payload: body.payload || {},
    priority: 100,
  });
  return {
    commandId,
    commandType,
    worker: getRemoteWorkerForUi(db, session.session_id),
  };
}

function createRemoteWorkerCommand(db, command = {}) {
  const commandType = String(command.commandType || command.command_type || command.type || '').trim();
  if (!commandType) {
    throw new Error('remote worker command requires commandType');
  }
  const now = command.createdAt || new Date().toISOString();
  const commandId = String(command.commandId || command.command_id || buildRemoteCommandId()).trim();
  db.prepare(`
    INSERT INTO remote_worker_commands (
      command_id,
      session_id,
	      worker_id,
	      worker_type,
	      strategy,
	      type,
	      command_type,
	      payload_json,
	      priority,
	      status,
	      created_at
	    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
	  `).run(
	    commandId,
	    String(command.sessionId || command.session_id || '').trim(),
	    String(command.workerId || command.worker_id || '').trim(),
	    String(command.workerType || command.worker_type || '').trim(),
	    String(command.strategy || '').trim(),
	    commandType,
	    commandType,
	    safeJson(command.payload || {}),
	    Number.isFinite(command.priority) ? command.priority : 0,
    now,
  );
  wakeTaskWorkers();
  return commandId;
}


function remoteTaskSpecForWorkflow(workflowId, workflow = {}) {
  const id = String(workflowId || '').trim();
  if (id === 'home-collect' || id === 'remote-home-collect') {
    return {
      taskType: 'collect_search_results',
      taskSource: 'marketplace-workflow',
      entityType: 'collection_run',
      workerType: 'collector',
      strategy: 'feed',
      source: 'facebook',
    };
  }
  if (id === 'search-explore' || id === 'remote-search-explore') {
    return {
      taskType: 'collect_search_results',
      taskSource: 'marketplace-workflow',
      entityType: 'collection_run',
      workerType: 'collector',
      strategy: 'explorer',
      source: 'facebook',
    };
  }
  if (id === 'goofish-search-explore' || id === 'remote-goofish-search-explore') {
    return {
      taskType: 'collect_search_results',
      taskSource: 'marketplace-workflow',
      entityType: 'collection_run',
      workerType: 'collector',
      strategy: 'goofish_search',
      source: 'goofish',
    };
  }
  if (id === 'backlog-resolve' || id === 'backlog-worker') {
    return {
      taskType: 'resolve_backlog_listing',
      taskSource: 'marketplace-workflow',
      entityType: 'resolve_queue',
      workerType: 'resolver',
      strategy: workflow.strategy || (id === 'backlog-worker' ? 'queue' : 'filtered'),
      source: 'facebook',
    };
  }
  return null;
}

function remoteWorkerSupportsTaskProtocol(worker = {}) {
  const capabilities = worker.capabilities && typeof worker.capabilities === 'object' ? worker.capabilities : {};
  return capabilities.commands === true && capabilities.leasedFacebookResolve !== true
    && (capabilities.apiVersion === 'v2' || capabilities.taskEnvelope === true || capabilities.localOutbox === true);
}

function isAssignableRemoteWorker(worker = {}) {
  return worker.displayState === 'standby' && remoteWorkerSupportsTaskProtocol(worker);
}

function remoteWorkerUnavailableReason(worker = {}) {
  if (!worker.sessionId) return 'missing_session';
  if (worker.displayState !== 'standby') return `not_standby:${worker.displayState || 'unknown'}`;
  if (!remoteWorkerSupportsTaskProtocol(worker)) return 'missing_task_protocol';
  return '';
}

function buildRemoteTaskEnvelope(workflowId, workflow, spec, safeArgs, body = {}) {
  const now = new Date().toISOString();
  return normalizeTaskEnvelope({
    exchangeType: 'task',
    schemaVersion: 'remote-worker-task@1',
    taskId: `task-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`,
    taskSource: spec.taskSource || 'marketplace-workflow',
    taskType: spec.taskType,
    workerType: spec.workerType,
    strategy: spec.strategy || '',
    dedupeKey: `${workflowId}:${crypto.createHash('sha256').update(safeJson(safeArgs)).digest('hex')}`,
    entityType: spec.entityType || 'workflow_run',
    entityId: workflowId,
    lease: {
      requestedSeconds: 900,
    },
    payload: {
      workflowId,
      workflowLabel: workflow.label || workflowId,
      source: spec.source || workflow.source || '',
      workerType: spec.workerType,
      strategy: spec.strategy || '',
      adapterArgs: safeArgs,
      listings: Array.isArray(body.listings) ? body.listings : [],
      requestedBy: 'web-ui',
      requestedAt: now,
    },
    createdAt: now,
  });
}

function buildScheduledGoofishTask(id, body) {
  const workflowId = 'goofish-search-explore';
  const workflow = WORKFLOWS[workflowId];
  const args = validateWorkflowStartArgs(workflowId, body.args || []);
  const accepted = new Set([
    '--query', '--min-price', '--max-price', '--max-pages', '--max-items',
    '--collect-all', '--page-delay-seconds', '--max-runtime-seconds', '--homepage-search', '--direct-search',
  ]);
  for (const arg of args) {
    if (arg.startsWith('--') && !accepted.has(arg)) throw workflowArgError(`Unsupported scheduled search option: ${arg}`);
  }
  if (args.filter((arg) => arg === '--query').length !== 1 || !args[args.indexOf('--query') + 1]?.trim()) {
    throw workflowArgError('Scheduled Goofish work needs one search query.');
  }
  const maxItemsIndex = args.indexOf('--max-items');
  const maxItems = maxItemsIndex === -1 ? 120 : Number(args[maxItemsIndex + 1]);
  if (maxItems > 500) throw workflowArgError('Scheduled Goofish searches can collect at most 500 listings per attempt.');
  for (const [flag, maximum] of [['--max-pages', 20], ['--max-runtime-seconds', 600], ['--page-delay-seconds', 60]]) {
    const index = args.indexOf(flag);
    if (index !== -1 && Number(args[index + 1]) > maximum) {
      throw workflowArgError(`Scheduled Goofish option ${flag} must be at most ${maximum}.`);
    }
  }
  const boundedArgs = args.filter((arg) => arg !== '--collect-all');
  if (maxItemsIndex === -1) boundedArgs.push('--max-items', String(maxItems));
  const task = buildRemoteTaskEnvelope(workflowId, workflow, remoteTaskSpecForWorkflow(workflowId, workflow), boundedArgs);
  task.taskId = id;
  // Creation time belongs to the envelope, not to the idempotent task inputs.
  delete task.payload.requestedAt;
  return task;
}

// Tasks for the Tasks page, by kind. Goofish search keeps its explorer arguments; the
// Facebook kinds run the homepage collector once in a task worker's own browser, either
// on the Marketplace feed or on one keyword search.
const FACEBOOK_TASK_DEFAULT_ITEMS = 60;
const FACEBOOK_TASK_MAX_ITEMS = 300;

function taskMaxItems(body, fallback, maximum) {
  if (body.maxItems == null || body.maxItems === '') return fallback;
  const value = Number(body.maxItems);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw workflowArgError(`Collect between 1 and ${maximum} listings per run.`);
  }
  return value;
}

// The area and radius of a Facebook task: always an area (a plain Marketplace search shows
// San Francisco), Vancouver unless one is given, and a radius only when one is chosen.
// A pasted Marketplace URL gives both.
function facebookTaskArea(body = {}) {
  const raw = body.area ?? body.location ?? '';
  const fromUrl = typeof raw === 'string' && /^https?:\/\//i.test(raw.trim()) ? facebookAreaFromUrl(raw) : null;
  const area = normalizeFacebookArea(raw) || FACEBOOK_DEFAULT_AREA;
  const radiusKm = normalizeRadiusKm(body.radiusKm ?? body.radius_km ?? null) ?? fromUrl?.radiusKm ?? null;
  return { area, radiusKm };
}

function buildMarketplaceTask(id, body = {}) {
  const kind = body.kind || 'goofish_search';
  // eBay search and explore run through eBay's API (marketplace-ebay-tasks.js)
  if (isEbayStrategy(kind)) return buildEbayTask(id, body);
  if (kind === 'goofish_search') {
    const query = String(body.query || '').trim();
    const args = Array.isArray(body.args) ? body.args : [
      '--query', query,
      ...(body.maxItems != null && body.maxItems !== '' ? ['--max-items', String(taskMaxItems(body, 120, 500))] : []),
    ];
    return buildScheduledGoofishTask(id, { ...body, args });
  }
  if (kind === 'resolve_query') {
    const query = String(body.query || '').trim().slice(0, 1000);
    const scope = ['unresolved', 'all', 'force', 'recheck', WATCHLIST_SCOPE].includes(String(body.scope || 'unresolved').trim().toLowerCase())
      ? String(body.scope || 'unresolved').trim().toLowerCase()
      : 'unresolved';
    const maxItems = taskMaxItems(body, 50, 200);
    // the watchlist scope is not a search: its listings are the watched ones that are due
    const label = String(body.label || body.groupLabel || (scope === WATCHLIST_SCOPE ? WATCHLIST_SCHEDULE.label
      : (query ? `Resolve: ${query.slice(0, 60)}` : `Resolve filtered (${maxItems})`))).trim().slice(0, 120);
    const dedupeInput = { query, scope, maxItems };
    return normalizeTaskEnvelope({
      exchangeType: 'task',
      schemaVersion: 'remote-worker-task@1',
      taskId: id,
      taskSource: 'marketplace-workflow',
      taskType: 'resolve_backlog_listing',
      workerType: 'resolver',
      strategy: 'resolve_query',
      dedupeKey: `resolve_query:${crypto.createHash('sha256').update(safeJson(dedupeInput)).digest('hex')}`,
      entityType: 'workflow_run',
      entityId: 'resolve_query',
      lease: { requestedSeconds: 900 },
      payload: {
        kind: 'resolve_query',
        workflowLabel: label,
        query,
        scope,
        maxItems,
        workerType: 'resolver',
        strategy: 'resolve_query',
        requestedBy: 'web-ui',
      },
    });
  }
  if (kind === 'facebook_explore') {
    const seedQueries = parseSeedQueries(body.seedQueries ?? body.query);
    if (!seedQueries.length) throw workflowArgError('Facebook explore needs at least one seed keyword.');
    const { area, radiusKm } = facebookTaskArea(body);
    const randomWalksBetweenSeeds = parseRandomWalksBetweenSeeds(body.randomWalksBetweenSeeds);
    const maxItems = taskMaxItems(body, FACEBOOK_TASK_DEFAULT_ITEMS, FACEBOOK_TASK_MAX_ITEMS);
    const adapterArgs = buildFacebookExploreAdapterArgs({ query: seedQueries[0], area, radiusKm, maxItems });
    const dedupeInput = { seedQueries, area, radiusKm, randomWalksBetweenSeeds, maxItems };
    return normalizeTaskEnvelope({
      exchangeType: 'task',
      schemaVersion: 'remote-worker-task@1',
      taskId: id,
      taskSource: 'marketplace-workflow',
      taskType: 'collect_search_results',
      workerType: 'collector',
      strategy: kind,
      dedupeKey: `${kind}:${crypto.createHash('sha256').update(safeJson(dedupeInput)).digest('hex')}`,
      entityType: 'workflow_run',
      entityId: kind,
      lease: { requestedSeconds: 900 },
      payload: {
        kind,
        workflowLabel: 'Facebook explore',
        source: 'search',
        // the task's label; the worker searches every seed and its random walks
        query: seedQueries.join(', ').slice(0, 300),
        seedQueries,
        area,
        radiusKm,
        randomWalksBetweenSeeds,
        maxItems,
        workerType: 'collector',
        strategy: kind,
        adapterArgs,
        requestedBy: 'web-ui',
      },
    });
  }
  if (kind !== 'facebook_homepage' && kind !== 'facebook_search') throw workflowArgError('Unknown kind of task.');
  const search = kind === 'facebook_search';
  const query = String(body.query || '').trim().slice(0, 300);
  if (search && !query) throw workflowArgError('A Facebook search needs keywords.');
  const maxItems = taskMaxItems(body, FACEBOOK_TASK_DEFAULT_ITEMS, FACEBOOK_TASK_MAX_ITEMS);
  const { area, radiusKm } = facebookTaskArea(body);
  const adapterArgs = [
    ...(search ? ['--keyword-targets', JSON.stringify([{ keyword: query, area, ...(radiusKm ? { radiusKm } : {}) }])] : []),
    '--area', area,
    ...(radiusKm ? ['--radius-km', String(radiusKm)] : []),
    '--max-items', String(maxItems),
    '--max-runtime-seconds', '300',
  ];
  return normalizeTaskEnvelope({
    exchangeType: 'task',
    schemaVersion: 'remote-worker-task@1',
    taskId: id,
    taskSource: 'marketplace-workflow',
    taskType: 'collect_search_results',
    workerType: 'collector',
    strategy: kind,
    dedupeKey: `${kind}:${crypto.createHash('sha256').update(safeJson(adapterArgs)).digest('hex')}`,
    entityType: 'workflow_run',
    entityId: kind,
    lease: { requestedSeconds: 900 },
    payload: {
      kind,
      workflowLabel: search ? 'Facebook search' : 'Facebook homepage',
      source: search ? 'search' : 'homepage',
      query: search ? query : '',
      area,
      radiusKm,
      maxItems,
      workerType: 'collector',
      strategy: kind,
      adapterArgs,
      requestedBy: 'web-ui',
    },
  });
}

// Idle task workers wait in a long poll; a command for a worker ends that wait so the
// worker reads the command at once.
const taskWorkerWakeHooks = new Set();
function wakeTaskWorkers() {
  for (const wake of taskWorkerWakeHooks) wake();
}

// The SQLite createRemoteWorkerCommand throws on the PostgreSQL runtime; the
// PostgreSQL store already implements the same insert, it was just never wired
// up here.
async function createRemoteWorkerCommandAsync(db, remoteWorkerStore, command) {
  if (isPostgresRuntimeDb(db)) {
    if (!remoteWorkerStore || typeof remoteWorkerStore.createRemoteWorkerCommand !== 'function') {
      throw new Error('Remote worker command store is unavailable for the PostgreSQL runtime.');
    }
    const created = await remoteWorkerStore.createRemoteWorkerCommand(command);
    wakeTaskWorkers();
    return typeof created === 'string' ? created : (created && (created.commandId || created.command_id));
  }
  return createRemoteWorkerCommand(db, command);
}

async function chooseRemoteWorkerForTask(db, options = {}) {
  const requestedSessionId = String(
    options.sessionId
      || options.remoteWorkerSessionId
      || options.remoteTargetSessionId
      || options.assignedWorkerSessionId
      || '',
  ).trim();
  const workers = await listRemoteWorkersForUiAsync(db, { limit: 250 });
  if (requestedSessionId) {
    const selected = workers.find((worker) => worker.sessionId === requestedSessionId);
    if (!selected) {
      const error = new Error(`Unknown remote worker session: ${requestedSessionId}`);
      error.statusCode = 404;
      error.code = 'remote_worker_session_not_found';
      throw error;
    }
    const unavailableReason = remoteWorkerUnavailableReason(selected);
    if (unavailableReason) {
      const error = new Error(`Remote worker is not assignable: ${selected.workerId || selected.sessionId} (${unavailableReason})`);
      error.statusCode = 409;
      error.code = 'remote_worker_not_assignable';
      throw error;
    }
    return selected;
  }
  const candidates = workers
    .filter((worker) => isAssignableRemoteWorker(worker))
    .sort((left, right) => {
      if ((left.pendingEventCount || 0) !== (right.pendingEventCount || 0)) {
        return (left.pendingEventCount || 0) - (right.pendingEventCount || 0);
      }
      return (left.queuedCommandCount || 0) - (right.queuedCommandCount || 0);
    });
  if (!candidates.length) {
    const error = new Error('No online remote worker is available for assignment.');
    error.statusCode = 409;
    error.code = 'no_remote_worker_available';
    throw error;
  }
  return candidates[0];
}

async function createRemoteWorkflowTaskCommand(db, workflowId, args = [], body = {}, remoteWorkerStore = null) {
  const workflow = WORKFLOWS[workflowId];
  if (!workflow) {
    const error = new Error(`Unknown workflow: ${workflowId}`);
    error.statusCode = 400;
    throw error;
  }
  const spec = remoteTaskSpecForWorkflow(workflowId, workflow);
  if (!spec) {
    const error = new Error('Remote worker services are started by a sysadmin on the worker host. This workflow does not define an assignable remote task yet.');
    error.statusCode = 403;
    error.code = 'remote_workflow_not_assignable';
    throw error;
  }
  const safeArgs = validateWorkflowStartArgs(workflowId, args);
  const worker = await chooseRemoteWorkerForTask(db, body);
  const task = buildRemoteTaskEnvelope(workflowId, workflow, spec, safeArgs, body);
  const commandId = await createRemoteWorkerCommandAsync(db, remoteWorkerStore, {
    sessionId: worker.sessionId,
    workerId: worker.workerId,
    commandType: 'execute_task',
    payload: {
      task,
      workflowId,
      workflowLabel: workflow.label || workflowId,
      requestedBy: 'web-ui',
    },
    priority: 20,
  });
  return {
    commandId,
    commandType: 'execute_task',
    taskType: task.taskType,
    task,
    workflowId,
    strategy: spec.strategy,
    worker,
  };
}

async function handleRemoteWorkerApi(request, response, requestUrl, options, remoteWorkerStore, { onHeartbeat } = {}) {
  if (!requestUrl.pathname.startsWith('/api/v2/remote-workers/')) {
    return false;
  }
  const access = remoteWorkerAccessForRequest(options, request);
  if (!access.ok) {
    writeRemoteWorkerAuthError(response, access.error.code, access.error.message);
    return true;
  }

  try {
    if (requestUrl.pathname === '/api/v2/remote-workers/sessions' && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 201, await remoteWorkerStore.registerRemoteWorkerSession(body));
      return true;
    }

    const heartbeatMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/heartbeat$/);
    if (heartbeatMatch && request.method === 'POST') {
      const sessionId = decodeURIComponent(heartbeatMatch[1]);
      const body = await readRequestJson(request);
      const reply = await remoteWorkerStore.updateRemoteWorkerHeartbeat(sessionId, body);
      const hosts = Array.isArray(body?.hosts) && onHeartbeat
        ? await onHeartbeat(sessionId, body)
        : null;
      writeJson(response, 200, hosts ? { ...reply, hosts } : reply);
      return true;
    }

    const eventsMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/events$/);
    if (eventsMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.ingestRemoteWorkerEvents(decodeURIComponent(eventsMatch[1]), body));
      return true;
    }

    const ingestEventsMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/ingest-events$/);
    if (ingestEventsMatch && request.method === 'GET') {
      writeJson(response, 200, {
        events: await remoteWorkerStore.listRemoteWorkerIngestEvents(decodeURIComponent(ingestEventsMatch[1])),
      });
      return true;
    }

    const artifactsMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/artifacts$/);
    if (artifactsMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.ingestRemoteWorkerArtifacts(decodeURIComponent(artifactsMatch[1]), body));
      return true;
    }

    const claimsMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/claims$/);
    if (claimsMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.claimRemoteWorkerWork(decodeURIComponent(claimsMatch[1]), body));
      return true;
    }

    const leaseRenewMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/leases\/([^/]+)\/renew$/);
    if (leaseRenewMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.renewRemoteWorkerLease(
        decodeURIComponent(leaseRenewMatch[1]),
        decodeURIComponent(leaseRenewMatch[2]),
        body,
      ));
      return true;
    }

    const leaseCompleteMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/leases\/([^/]+)\/complete$/);
    if (leaseCompleteMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.completeRemoteWorkerLease(
        decodeURIComponent(leaseCompleteMatch[1]),
        decodeURIComponent(leaseCompleteMatch[2]),
        body,
      ));
      return true;
    }

    const commandsMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/commands$/);
    if (commandsMatch && request.method === 'GET') {
      writeJson(response, 200, await remoteWorkerStore.listRemoteWorkerCommands(decodeURIComponent(commandsMatch[1]), {
        limit: requestUrl.searchParams.get('limit'),
      }));
      return true;
    }

    const commandAckMatch = requestUrl.pathname.match(/^\/api\/v2\/remote-workers\/sessions\/([^/]+)\/commands\/([^/]+)\/ack$/);
    if (commandAckMatch && request.method === 'POST') {
      const body = await readRequestJson(request);
      writeJson(response, 200, await remoteWorkerStore.ackRemoteWorkerCommand(
        decodeURIComponent(commandAckMatch[1]),
        decodeURIComponent(commandAckMatch[2]),
        body,
      ));
      return true;
    }
  } catch (error) {
    writeJson(response, error.statusCode || 400, {
      error: {
        code: error.code || 'remote_worker_api_error',
        message: error.message,
      },
      rejected: error.rejected || undefined,
    });
    return true;
  }

  writeJson(response, 404, {
    error: {
      code: 'remote_worker_route_not_found',
      message: `Unknown remote worker API route: ${requestUrl.pathname}`,
    },
  });
  return true;
}

function contentTypeForPath(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    default:
      return 'application/octet-stream';
  }
}

function isPublicScriptOrStylePath(filePath) {
  // the app icons are public too: a browser asks for a favicon without the page's token
  if (/^icons\/[a-z0-9-]+\.png$/.test(filePath)) return true;
  return ['.css', '.js', '.mjs'].includes(path.extname(filePath).toLowerCase());
}

function requireReadAccess(response, access) {
  if (access.role) {
    return true;
  }
  writeAuthError(response, access);
  return false;
}

function serveStaticFrontend(response, relativePath, request = null, requestUrl = null) {
  const requestedPath = path.resolve(FRONTEND_DIR, relativePath);
  const relative = path.relative(FRONTEND_DIR, requestedPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    writeJson(response, 404, { error: 'Not found' });
    return;
  }

  if (!fs.existsSync(requestedPath) || !fs.statSync(requestedPath).isFile()) {
    writeJson(response, 404, { error: 'Not found' });
    return;
  }

  // Pages are always re-fetched, so a deploy shows up on the next load (the scripts and
  // styles they link carry a ?v= version, so those may stay cached).
  const headers = { ...SECURITY_HEADERS, 'content-type': contentTypeForPath(requestedPath) };
  if (/\.html$/i.test(requestedPath)) {
    // Pages get their words filled in from strings/<lang>.json (marketplace-ui-strings.js).
    headers['cache-control'] = 'no-cache';
    headers.vary = 'accept-language, cookie';
    const page = renderUiPageForRequest(fs.readFileSync(requestedPath, 'utf8'), request, requestUrl, {
      dir: path.join(FRONTEND_DIR, 'strings'),
    });
    response.writeHead(200, headers);
    response.end(page);
    return;
  }
  response.writeHead(200, headers);
  fs.createReadStream(requestedPath).pipe(response);
}

function serveVendorAsset(response, relativePath) {
  const vendorRoot = path.join(process.cwd(), 'node_modules', 'tabulator-tables', 'dist');
  const requestedPath = path.resolve(vendorRoot, relativePath);
  const relative = path.relative(vendorRoot, requestedPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    writeJson(response, 404, { error: 'Not found' });
    return;
  }

  if (!fs.existsSync(requestedPath) || !fs.statSync(requestedPath).isFile()) {
    writeJson(response, 404, { error: 'Not found' });
    return;
  }

  response.writeHead(200, { ...SECURITY_HEADERS, 'content-type': contentTypeForPath(requestedPath) });
  fs.createReadStream(requestedPath).pipe(response);
}

function formatPathLink(filePath) {
  if (!filePath) {
    return '';
  }

  const relativePath = filePath.startsWith(process.cwd())
    ? filePath.slice(process.cwd().length).replace(/^\/+/, '')
    : filePath;
  return `/files/${relativePath.split(path.sep).map(encodeURIComponent).join('/')}`;
}

function isPriceLike(value) {
  // a price as cards show it: CA$150, $1,200, ¥6.50, ￥88, €20, a range, a sale price next
  // to the old one, or free. Goofish card text starts with its price (¥…), Facebook's with CA$/$.
  const text = String(value || '').trim();
  const money = String.raw`(?:CA\$|US\$|CN¥|RMB\s?|\$|¥|￥|€|£)`;
  const amount = String.raw`[\d,]+(?:\.\d+)?`;
  return new RegExp(`^${money}\\s*${amount}$`, 'i').test(text)
    || new RegExp(`^${money}?\\s*${amount}\\s*(?:-|to|–|—|~)\\s*${money}?\\s*${amount}$`, 'i').test(text)
    || new RegExp(`^${money}\\s*${amount}\\s*${money}\\s*${amount}$`, 'i').test(text)
    || /^(?:free|免费|免費)$/i.test(text);
}

function isFreshnessLike(value) {
  return /^(?:just listed|new listing|today|yesterday|listed .* ago|刚刚上架|刚刚发布|剛剛上架|剛剛發布)$/i
    .test(String(value || '').trim());
}

function displayTitleForRow(row) {
  if (row.detail_title) {
    return row.detail_title;
  }

  const candidates = String(row.card_text || '')
    .split(/\s+\|\s+|\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (row.card_title) {
    candidates.push(String(row.card_title).trim());
  }

  return candidates.find((line) => !isPriceLike(line) && !isFreshnessLike(line))
    || row.card_title
    || row.listing_id
    || '';
}

const ALLOWED_ARTIFACT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.md']);

function resolveFilePathFromRequest(urlPath) {
  let relativePath;
  try {
    relativePath = decodeURIComponent(urlPath.replace(/^\/files\//, ''));
  } catch {
    return null;
  }
  if (!relativePath || relativePath.includes('\0')) return null;
  const artifactsRoot = path.resolve(process.cwd(), 'artifacts');
  const resolvedPath = relativePath.startsWith('/')
    ? path.resolve(relativePath)
    : path.resolve(process.cwd(), relativePath);
  const extension = path.extname(resolvedPath).toLowerCase();
  if (!ALLOWED_ARTIFACT_EXTENSIONS.has(extension)) {
    return null;
  }
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(artifactsRoot);
    realTarget = fs.realpathSync(resolvedPath);
  } catch {
    return null;
  }
  const rel = path.relative(realRoot, realTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return realTarget;
}

function enrichRowPaths(row) {
  return {
    ...row,
    displayTitle: displayTitleForRow(row),
    screenshotPath: row.screenshot_path,
    snapshotPath: row.snapshot_path,
    screenshotUrl: formatPathLink(row.screenshot_path),
    snapshotUrl: formatPathLink(row.snapshot_path),
  };
}

function enrichEventPaths(event) {
  if (!event) {
    return null;
  }
  const screenshotPath = event?.screenshot_path || event?.content?.screenshotPath || event?.content?.screenshot_path || event?.listing?.screenshot_path || '';
  const snapshotPath = event?.snapshot_path || event?.content?.snapshotPath || event?.content?.snapshot_path || event?.listing?.snapshot_path || '';
  return {
    ...event,
    screenshotPath,
    snapshotPath,
    screenshotUrl: formatPathLink(screenshotPath),
    snapshotUrl: formatPathLink(snapshotPath),
  };
}

function enrichMatchQueueItemPaths(item) {
  if (!item) {
    return item;
  }
  return {
    ...item,
    screenshotPath: item.screenshot_path || '',
    snapshotPath: item.snapshot_path || '',
    screenshotUrl: formatPathLink(item.screenshot_path),
    snapshotUrl: formatPathLink(item.snapshot_path),
  };
}

function safeWorkerPathSegment(workerId) {
  return String(workerId || 'worker')
    .replace(/[^a-z0-9_.-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 160) || 'worker';
}

function listWorkerScreenshots(workerId, options = {}) {
  const limit = options.limit || 100;
  const directory = path.join(WORKER_SCREENSHOT_ROOT, safeWorkerPathSegment(workerId));
  let entries = [];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  return entries
    .filter((entry) => entry.isFile() && /\.(?:png|jpe?g)$/i.test(entry.name))
    .map((entry) => {
      const filePath = path.join(directory, entry.name);
      const stat = fs.statSync(filePath);
      return {
        name: entry.name,
        path: filePath,
        url: formatPathLink(filePath),
        capturedAt: stat.mtime.toISOString(),
        size: stat.size,
      };
    })
    .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt))
    .slice(0, limit);
}

function startPurchaseHistoryMatchScanner(db, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs)
    ? Math.max(30_000, options.intervalMs)
    : HISTORY_MATCH_SCAN_INTERVAL_MS;
  const scheduler = createWorkerScheduler({
    logger: (event) => {
      if (event.type === 'worker_scheduler_job_error') {
        process.stderr.write(
          `[${new Date().toISOString()}] ${event.type} job_id=${event.jobId} elapsed_ms=${event.elapsedMs} error=${JSON.stringify(event.error || '')}\n`,
        );
      }
    },
  });

  return scheduler.scheduleEvery('history-match-scan', intervalMs, async () => {
    const startedAt = process.hrtime.bigint();
    try {
      const result = await scanPurchaseHistoryListingMatchesAsync(db, {
        limit: HISTORY_MATCH_SCAN_BATCH_SIZE,
        actor: 'history-watch-scheduler',
      });
      logSlowSection('history_match_scan', startedAt, {
        scanned: result.scanned,
        matched: result.matched,
        queued: result.queued,
      });
      if (result.matched > 0 || result.queued > 0) {
        process.stdout.write(
          `[${new Date().toISOString()}] history_match_scan scanned=${result.scanned} matched=${result.matched} queued=${result.queued}\n`,
        );
      }
    } catch (error) {
      process.stderr.write(
        `[${new Date().toISOString()}] history_match_scan_error ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }, {
    initialDelayMs: Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : intervalMs,
  });
}

// The worker's JPEG of the listing page, sent with the task result: its own files are
// out of the dashboard's reach. Stored under artifacts/ so /files can serve it.
function saveTaskScreenshot(attempt, listingId, screenshot) {
  if (!screenshot || typeof screenshot.data !== 'string') return '';
  const bytes = Buffer.from(screenshot.data, 'base64');
  if (bytes.length < 4 || bytes.length > MAX_TASK_SCREENSHOT_BYTES
    || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return ''; // the detail itself is still good without a picture
  }
  const safe = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
  const dir = path.join(TASK_SCREENSHOT_ROOT, safe(listingId));
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${safe(attempt.leaseId)}.jpg`);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

async function listListingMediaAsync(db, listingId) {
  if (isPostgresRuntimeDb(db)) {
    return createMarketplaceListingMediaPostgresStore({ pool: db.pool }).listListingMedia(listingId, { limit: 32 });
  }
  return listListingMedia(db, listingId, { limit: 32 });
}

// Photos for the listing pane: the site's own image URLs, or files a worker captured here.
function listingPhotoItem(row) {
  const url = /^https:\/\//i.test(row.source_url) ? row.source_url : formatPathLink(row.artifact_path);
  if (!url || row.media_type !== 'image') return null;
  return {
    url,
    alt: row.alt_text || '',
    major: Boolean(row.metadata?.major),
    ...(row.media_key === 'search_card:0' && { card: true }),
  };
}

// a listing's photos for its pane: the search card's thumbnail only while it has no
// photos of its own (from a resolve)
function listingPanePhotos(rows) {
  const items = rows.map(listingPhotoItem).filter(Boolean);
  return items.some((item) => !item.card) ? items.filter((item) => !item.card) : items;
}

async function projectQueuedDetail(client, attempt, worker, detail, postgresStore) {
  const listingId = attempt.task.entityId;
  const listing = attempt.task.payload.listing;
  const sourceContent = detail?.listingContent;
  const kind = classifyListingUrl(listing.href);
  if (!sourceContent || kind.type !== 'detail' || sourceContent.site !== kind.site
    || String(sourceContent.itemId) !== kind.itemId
    || typeof detail.title !== 'string' || !detail.title.trim()) {
    throw workflowArgError('The captured detail does not match the requested listing.');
  }
  // Keep the shared fields and remote media references. Worker filesystem paths
  // are private to the browser host and cannot be served by the dashboard.
  const content = sharedListingContent();
  for (const key of Object.keys(content)) {
    if (typeof sourceContent[key] === 'string') content[key] = sourceContent[key].slice(0, 12000);
  }
  content.itemId = kind.itemId;
  content.photos = (Array.isArray(sourceContent.photos) ? sourceContent.photos : [])
    .filter((photo) => typeof photo?.url === 'string' && /^https:\/\//i.test(photo.url))
    .slice(0, 32).map(({ url, major }) => ({ url: url.slice(0, 2048), major: Boolean(major) }));
  content.attributes = (Array.isArray(sourceContent.attributes) ? sourceContent.attributes : [])
    .slice(0, 80).filter((attribute) => typeof attribute?.name === 'string' && typeof attribute?.value === 'string')
    .map(({ name, value }) => ({ name: name.slice(0, 200), value: value.slice(0, 1000) }));
  content.tags = (Array.isArray(sourceContent.tags) ? sourceContent.tags : [])
    .filter((tag) => typeof tag === 'string').slice(0, 50).map((tag) => tag.slice(0, 150));
  for (const key of Object.keys(content.stats)) {
    if (Number.isFinite(sourceContent.stats?.[key])) content.stats[key] = sourceContent.stats[key];
  }
  const record = { title: detail.title.slice(0, 500), listingContent: content, capturedFrom: 'task_resolver' };
  const screenshotPath = saveTaskScreenshot(attempt, listingId, detail.screenshot);
  if (screenshotPath) record.screenshotPath = screenshotPath;
  const inactive = INACTIVE_STATUSES.has(content.availabilityStatus);
  let previousListing = null;
  try {
    if (postgresStore) {
      const media = createMarketplaceListingMediaPostgresStore({ pool: client });
      const listings = createMarketplaceHomepageListingsPostgresStore({ pool: client, mediaStore: media });
      previousListing = await listings.getHomepageListing(listingId);
    } else {
      previousListing = getHomepageListing(client, listingId);
    }
  } catch {}
  if (postgresStore) {
    const media = createMarketplaceListingMediaPostgresStore({ pool: client });
    const listings = createMarketplaceHomepageListingsPostgresStore({ pool: client, mediaStore: media });
    if (inactive) {
      await listings.markHomepageListingInactive(listingId, content.availabilityStatus, record, content.availabilityReason);
    } else {
      // PostgreSQL's normalizer reads detail_listed_ago, including exact time.
      await listings.markHomepageListingProcessed(listingId, { ...record, listingContent: {
        ...content, listedAgo: content.listedAgo || content.listedAt,
      } });
    }
    const items = detailMediaItems(record);
    if (items.length) await media.upsertListingMediaForListing(listingId, items, { source: `${kind.site}_detail_photo` });
  } else {
    storeListingDetail(client, listingId, record);
  }
  const event = {
    eventId: `${attempt.leaseId}:${listingId}:detail`,
    eventScope: 'listing',
    eventType: inactive ? 'detail_capture_bypassed' : 'detail_capture_succeeded',
    eventAt: nowIso(),
    listingId,
    workerType: 'resolver',
    strategy: attempt.task.strategy,
    status: inactive ? content.availabilityStatus : 'done',
  };
  const payload = buildDetailEventContent(listing, record, worker.worker_id);
  const session = { ...worker, session_id: attempt.task.taskId };
  if (postgresStore) await postgresStore.projectRemoteWorkerEvent(session, event, payload, client);
  else projectRemoteWorkerEvent(client, session, event, payload);
  return {
    kind: 'detail',
    listingId,
    previousListing,
    nextStatus: inactive ? content.availabilityStatus : 'done',
    inactive,
    detailRecord: record,
    content,
  };
}

// One listing event, trimmed for the activity list (the full content stays in the audit log).
// The price shown on a search card: "US$ 12 | Title | Place" -> "US$ 12"
function cardTextPrice(cardText) {
  const first = String(cardText || '').split('|')[0].trim();
  return /\d/.test(first) && /[$€£¥₩]|free/i.test(first) && first.length <= 24 ? first : '';
}

// One line of a listing's timeline, with the few facts worth showing (never the page HTML).
function listingActivityEvent(row) {
  const content = row.content && typeof row.content === 'object' ? row.content : parseSafeJsonObject(row.content_json);
  const error = String(row.error || content.errorMessage || '');
  const detail = content.detail && typeof content.detail === 'object' ? content.detail : {};
  const details = {
    strategy: String(content.strategy || ''),
    rank: Number.isInteger(content.rank) ? content.rank : null,
    price: String(detail.price || content.price || cardTextPrice(content.cardText) || ''),
    previousPrice: String(detail.previousPrice || ''),
    sourceKeyword: String(content.sourceKeyword || ''),
    querySource: String(content.querySource || ''),
    round: Number.isInteger(content.exploreRound) ? content.exploreRound : null,
  };
  return {
    source: 'listing',
    eventId: row.event_id,
    eventType: row.event_type,
    eventAt: row.event_at,
    status: row.status || '',
    taskId: row.workflow_run_id || '',
    workerId: row.worker_id || '',
    actor: '',
    attempt: Number(row.attempt) || 0,
    error,
    errorCode: error ? (content.errorCode || classifyErrorCode(error)) : '',
    outcome: content.outcome || '',
    willRetry: content.willRetry === true,
    details: Object.fromEntries(Object.entries(details).filter(([, value]) => value !== '' && value !== null)),
  };
}

// The resolve queue's record of the listing: added, requeued, cleared, dismissed, and by whom.
function resolveQueueActivityEvent(row) {
  const content = row.content && typeof row.content === 'object' ? row.content : parseSafeJsonObject(row.content_json);
  return {
    source: 'resolve_queue',
    eventId: row.event_id,
    eventType: row.event_type,
    eventAt: row.event_at,
    status: row.status || '',
    taskId: row.workflow_run_id || '',
    workerId: '',
    actor: row.actor || '',
    attempt: 0,
    error: row.error || '',
    errorCode: row.error ? classifyErrorCode(row.error) : '',
    outcome: '',
    willRetry: false,
    details: content.previousStatus ? { previousStatus: String(content.previousStatus) } : {},
  };
}

// listing events + resolve queue events, newest first, each with the task behind it
// (kind, query, explore seed or random walk) when there is one
async function listingTimeline({ listingEvents, queueEvents, taskSummaries, limit }) {
  const events = [
    ...listingEvents.map(listingActivityEvent),
    ...queueEvents.map(resolveQueueActivityEvent),
  ].sort((left, right) => String(right.eventAt).localeCompare(String(left.eventAt))).slice(0, limit);
  let tasks = new Map();
  try {
    tasks = await taskSummaries(events.map((event) => event.taskId));
  } catch (_) {
    // the timeline still shows without task context (e.g. a database without the task tables)
  }
  return events.map((event) => {
    const task = tasks.get(event.taskId);
    return task ? { ...event, task } : event;
  });
}

// A resolve that failed goes on the listing's timeline (and the task's events, under the
// task ID), with the reason's code, so a listing still pending can say why. The listing
// row itself is left alone: the task may retry, and a refresh of a resolved listing
// that fails must not undo it.
// A failed resolve: on the listing's timeline, with the page it ended on, and what that
// says about the listing (resolveFailureOutcome): gone (out of the backlog), worth one more
// try later, or one more failed attempt.
// -> { failure, outcome, previousListing } (failure is kept on the task's result)
async function projectTaskFailure(client, attempt, worker, failure, postgres) {
  if (attempt?.task?.taskType !== 'resolve_backlog_listing') return null;
  const listingId = String(attempt.task.entityId || '').trim();
  if (!listingId) return null;
  const message = String(failure.error || 'Unknown error').slice(0, 2048);
  const errorCode = failure.errorCode || classifyErrorCode(message);
  const evidence = failure.evidence || null;
  const screenshotPath = evidence?.screenshot ? saveTaskScreenshot(attempt, listingId, evidence.screenshot) : '';
  const listings = postgres
    ? createMarketplaceHomepageListingsPostgresStore({ pool: client, mediaStore: createMarketplaceListingMediaPostgresStore({ pool: client }) })
    : null;
  let previousListing = null;
  try {
    previousListing = listings ? await listings.getHomepageListing(listingId) : getHomepageListing(client, listingId);
  } catch {}
  const origin = attempt.task.payload?.origin || {};
  const outcome = resolveFailureOutcome({
    errorCode,
    willRetry: Boolean(failure.willRetry),
    listing: previousListing,
    isRetry: origin.kind === 'hook' && Boolean(origin.retryOf),
    now: Date.now(),
  });
  if (outcome.kind === 'gone') {
    const gone = { reason: outcome.reason, screenshotPath: screenshotPath ? formatPathLink(screenshotPath) : '' };
    if (listings) await listings.markHomepageListingGone(listingId, gone);
    else markHomepageListingGone(client, listingId, gone);
  } else if (outcome.kind === 'error' && ['pending', 'processing', 'error'].includes(String(previousListing?.detail_status || ''))) {
    if (listings) await listings.markHomepageListingFailed(listingId, outcome.reason);
    else markHomepageListingFailed(client, listingId, outcome.reason);
  }
  const page = {
    ...(evidence?.finalUrl && { finalUrl: evidence.finalUrl }),
    ...(evidence?.pageTitle && { pageTitle: evidence.pageTitle }),
    ...(screenshotPath && { screenshot: formatPathLink(screenshotPath) }),
  };
  const recorded = {
    errorCode,
    ...page,
    ...(outcome.kind !== 'none' && {
      outcome: outcome.kind,
      outcomeReason: outcome.reason,
      ...(outcome.daysOutOfSearch != null && { daysOutOfSearch: outcome.daysOutOfSearch }),
      ...(outcome.listedDays != null && { listedDays: outcome.listedDays }),
      ...(outcome.lastSeenAt && { lastSeenAt: outcome.lastSeenAt }),
      ...(outcome.kind === 'retry' && { retryAt: new Date(Date.now() + RESOLVE_RETRY_DELAY_MS).toISOString() }),
    }),
  };
  const event = {
    eventId: `${attempt.leaseId}:${listingId}:failed`,
    workflowRunId: attempt.task.taskId,
    listingId,
    eventType: 'detail_capture_failed',
    eventAt: nowIso(),
    workerId: worker?.worker_id || '',
    sourceUrl: String(attempt.task.payload?.listing?.href || ''),
    attempt: Number(failure.attempt) || 0,
    status: failure.willRetry ? 'retrying' : 'failed',
    content: {
      workerType: 'resolver',
      strategy: attempt.task.strategy || '',
      listingId,
      errorCode,
      errorMessage: message,
      attempt: Number(failure.attempt) || 0,
      willRetry: Boolean(failure.willRetry),
      ...recorded,
    },
    error: message,
  };
  if (postgres) await createMarketplaceWorkerEventsPostgresStore({ pool: client }).appendListingEvent(event);
  else appendListingEvent(client, event);
  return { failure: recorded, outcome, previousListing };
}

// Where each collect strategy's listings live, so observations become listing rows.
const TASK_OBSERVATION_SITES = {
  goofish_search: {
    site: 'Goofish', idPattern: /^goofish:[0-9]{9,20}$/, profileKey: 'goofishProfileId', source: () => 'goofish',
    href: (listingId) => `https://www.goofish.com/item?id=${listingId.slice('goofish:'.length)}`,
  },
  facebook_homepage: {
    site: 'Facebook', idPattern: /^[0-9]{6,25}$/, profileKey: 'facebookProfileId', source: () => 'homepage',
    href: (listingId) => `https://www.facebook.com/marketplace/item/${listingId}/`,
  },
  facebook_search: {
    site: 'Facebook', idPattern: /^[0-9]{6,25}$/, profileKey: 'facebookProfileId', source: () => 'search',
    href: (listingId) => `https://www.facebook.com/marketplace/item/${listingId}/`,
  },
  facebook_explore: {
    site: 'Facebook', idPattern: /^[0-9]{6,25}$/, profileKey: 'facebookProfileId', source: () => 'search',
    href: (listingId) => `https://www.facebook.com/marketplace/item/${listingId}/`,
  },
  // eBay results come with what a resolve would find, so each is stored resolved as well
  ebay_search: {
    site: 'eBay', idPattern: EBAY_LISTING_ID, profileKey: '', source: () => 'ebay', storesDetail: true,
    href: (listingId, observation) => (EBAY_ITEM_URL.test(String(observation?.href || '')) ? observation.href : `https://www.ebay.ca/itm/${listingId.slice('ebay:'.length)}`),
  },
  ebay_explore: {
    site: 'eBay', idPattern: EBAY_LISTING_ID, profileKey: '', source: () => 'ebay', storesDetail: true,
    href: (listingId, observation) => (EBAY_ITEM_URL.test(String(observation?.href || '')) ? observation.href : `https://www.ebay.ca/itm/${listingId.slice('ebay:'.length)}`),
  },
};

// An eBay listing's resolved row, from the search result (new or changed listings, or one
// not resolved yet), with its photos and a detail event like a resolve's.
async function projectEbayDetail(client, attempt, worker, observation, projected, postgresStore) {
  const record = ebayDetailRecord(observation);
  if (!record) return;
  const listingId = observation.listingId;
  let listings = null;
  let media = null;
  if (postgresStore) {
    media = createMarketplaceListingMediaPostgresStore({ pool: client });
    listings = createMarketplaceHomepageListingsPostgresStore({ pool: client, mediaStore: media });
  }
  if (projected?.outcome === 'existing_same') {
    const current = listings ? await listings.getHomepageListing(listingId) : getHomepageListing(client, listingId);
    if (current?.detail_status === 'done') return;
  }
  if (listings) {
    await listings.markHomepageListingProcessed(listingId, { ...record, listingContent: { ...record.listingContent, listedAgo: record.listingContent.listedAt } });
    const items = detailMediaItems(record);
    if (items.length) await media.upsertListingMediaForListing(listingId, items, { source: 'ebay_api' });
  } else {
    storeListingDetail(client, listingId, record);
  }
  const event = {
    eventId: `${attempt.leaseId}:${listingId}:detail`,
    eventScope: 'listing',
    eventType: 'detail_capture_succeeded',
    eventAt: nowIso(),
    listingId,
    workerType: 'collector',
    strategy: attempt.task.strategy,
    status: 'done',
  };
  const payload = buildDetailEventContent({ listing_id: listingId, href: observation.href, source: 'ebay' }, record, worker.worker_id);
  const session = { ...worker, session_id: attempt.task.taskId };
  if (postgresStore) await postgresStore.projectRemoteWorkerEvent(session, event, payload, client);
  else projectRemoteWorkerEvent(client, session, event, payload);
}

async function projectTaskResults(client, attempt, worker, observations, detail, postgresStore) {
  if (attempt.task.taskType === 'resolve_backlog_listing') {
    return projectQueuedDetail(client, attempt, worker, detail, postgresStore);
  }
  if (detail) throw workflowArgError('Search tasks publish listing observations rather than details.');
  const taskId = attempt.task.taskId;
  const strategy = attempt.task.strategy || 'goofish_search';
  const site = TASK_OBSERVATION_SITES[strategy];
  if (!site) throw workflowArgError(`No listing projection for ${strategy} tasks.`);
  const profileId = site.profileKey ? parseSafeJsonObject(worker.capabilities_json)[site.profileKey] : '';
  const seen = new Set();
  let newCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  for (const observation of observations) {
    const listingId = observation?.listingId;
    if (typeof listingId !== 'string' || !site.idPattern.test(listingId) || seen.has(listingId)) {
      throw workflowArgError(`Expected distinct ${site.site} listing IDs.`);
    }
    seen.add(listingId);
    const event = {
      eventId: `${attempt.leaseId}:${listingId}`,
      eventScope: 'listing',
      eventType: 'listing_observed',
      eventAt: nowIso(),
      listingId,
      workerType: 'collector',
      strategy,
      status: 'observed',
    };
    const payload = {
      workerType: event.workerType,
      strategy: event.strategy,
      listingId,
      href: site.href(listingId, observation),
      source: site.source(),
      ...(profileId && { taskBrowserProfileId: profileId }),
      sourceKeyword: String(observation.query || '').slice(0, 300),
      cardTitle: String(observation.title || '').slice(0, 500),
      cardText: String(observation.text || '').slice(0, 4000),
      price: String(observation.price || '').slice(0, 100),
      rank: Number.isSafeInteger(observation.rank) ? observation.rank : null,
      // an explore cycle: which of its searches found the listing, a seed or a random walk
      ...(typeof observation.querySource === 'string' && observation.querySource && { querySource: observation.querySource.slice(0, 60) }),
      ...(Number.isSafeInteger(observation.round) && { exploreRound: observation.round }),
      // the card's photo (listing_media), so a listing has a picture before it is resolved.
      // One row per listing under a fixed key: card image URLs are re-signed on every
      // page load, so a key from the URL would add a copy at each sighting. It sorts after
      // the resolved page's own photos.
      photos: (Array.isArray(observation.photos) ? observation.photos : [])
        .filter((photo) => /^https:\/\//i.test(String(photo?.sourceUrl || '')) && String(photo.sourceUrl).length <= 2000)
        .slice(0, 1)
        .map((photo) => ({
          mediaKey: 'search_card:0',
          sourceUrl: String(photo.sourceUrl),
          altText: String(photo.altText || '').slice(0, 300),
          width: Number.isSafeInteger(photo.width) ? photo.width : 0,
          height: Number.isSafeInteger(photo.height) ? photo.height : 0,
          position: 99,
          source: 'search_card',
        })),
    };
    const session = { ...worker, session_id: taskId };
    const projected = postgresStore
      ? await postgresStore.projectRemoteWorkerEvent(session, event, payload, client)
      : projectRemoteWorkerEvent(client, session, event, payload);
    if (projected?.outcome === 'new') newCount += 1;
    else if (projected?.outcome === 'existing_updated') updatedCount += 1;
    else if (projected?.outcome === 'existing_same') unchangedCount += 1;
    if (site.storesDetail) await projectEbayDetail(client, attempt, worker, { ...observation, href: payload.href }, projected, postgresStore);
  }
  return {
    kind: 'collect',
    strategy,
    source: site.source(),
    query: String(attempt.task?.payload?.query || observations[0]?.query || '').trim(),
    observedIds: [...seen],
    newCount,
    updatedCount,
    unchangedCount,
  };
}

function createServer(options) {
  if (Number.isFinite(options.port)) {
    serverRuntimeOptions.port = options.port;
  }
  const dbOpenOptions = options.dbDialect ? { dbPath: options.dbPath, dialect: options.dbDialect, pool: options.postgresPool, connectionString: options.postgresUrl } : options.dbPath;
  const { db, dbPath } = openMarketplaceHomepageDatabase(dbOpenOptions);
  const remoteWorkerStore = createRemoteWorkerApiStore(options, db);
  const listingReadStore = createListingReadStore(options, db);
  const stopPurchaseHistoryMatchScanner = startPurchaseHistoryMatchScanner(db);
  const taskHooks = options.taskHooks || createTaskHookRegistry();
  // the watchlist: listings followed, each re-checked on its own schedule (a resolve of it)
  const watchlistStore = createWatchlistStore(db);
  if (!options.taskHooks) {
    taskHooks.register(createSoldTrackerHook());
    taskHooks.register(createWatchlistHook({ store: watchlistStore }));
  }
  let taskStore;
  const taskPostgresProjection = db.pool ? createRemoteWorkerPostgresStore({ pool: db.pool }) : null;
  function getTaskStore() {
    taskStore ||= openMarketplaceTaskStore({
      dbPath,
      pool: db.pool,
      projectTaskResults: async (client, task, worker, observations, detail) => {
        const projected = await projectTaskResults(client, task, worker, observations, detail, taskPostgresProjection);
        // Run post-projection lifecycle hooks after the transaction commits so hooks
        // can safely query DB / enqueue follow-up tasks without deadlocking the lease tx.
        if (projected?.kind === 'detail') {
          setImmediate(() => {
            void taskHooks.run('afterListingResolved', {
              db,
              postgres: Boolean(db.pool),
              task: task?.task,
              attempt: task,
              worker,
              listingId: projected.listingId,
              previousListing: projected.previousListing,
              nextStatus: projected.nextStatus,
              inactive: projected.inactive,
              detailRecord: projected.detailRecord,
              content: projected.content,
              submitResolveTasks,
            });
          });
        } else if (projected?.kind === 'collect') {
          setImmediate(() => {
            void taskHooks.run('afterCollectBatch', {
              db,
              postgres: Boolean(db.pool),
              task: task?.task,
              attempt: task,
              worker,
              strategy: projected.strategy,
              source: projected.source,
              query: projected.query,
              observedIds: projected.observedIds,
              newCount: projected.newCount,
              updatedCount: projected.updatedCount,
              unchangedCount: projected.unchangedCount,
              submitResolveTasks,
            });
          });
        }
        return projected;
      },
      projectTaskFailure: async (client, task, worker, failure) => {
        const projected = await projectTaskFailure(client, task, worker, failure, Boolean(db.pool));
        if (task?.task?.taskType === 'resolve_backlog_listing' && task?.task?.entityId) {
          const listingId = String(task.task.entityId).trim();
          // after the commit: the hook records a gone listing's last price and time on sale,
          // and a listing searches showed recently gets its one more try
          setImmediate(() => {
            void taskHooks.run('afterListingResolveFailed', {
              db,
              postgres: Boolean(db.pool),
              task: task.task,
              attempt: task,
              worker,
              listingId,
              previousListing: projected?.previousListing || null,
              error: failure?.error,
              errorCode: failure?.errorCode,
              willRetry: Boolean(failure?.willRetry),
              outcome: projected?.outcome || null,
            });
            if (projected?.outcome?.kind === 'retry' && projected.previousListing) {
              void submitListingResolveTask(projected.previousListing, {
                readyAt: projected.failure.retryAt,
                origin: { kind: 'hook', hook: 'sold-tracker', retryOf: task.task.taskId, label: 'Sold tracker: one more try at a listing the site did not show' },
              }).catch((error) => {
                process.stderr.write(`[${new Date().toISOString()}] resolve_retry_error ${listingId} ${error.message}\n`);
              });
            }
          });
        }
        return projected;
      },
      onResolveQuerySchedule: async ({ scheduleId, envelope }) => {
        const payload = envelope?.payload || {};
        const queryText = String(payload.query || '').trim();
        const scope = String(payload.scope || 'unresolved').trim().toLowerCase();
        const limit = Math.min(Math.max(1, Number(payload.maxItems) || 50), RESOLVE_BATCH_MAX);
        const queryLimit = scope === 'recheck' ? Math.min(limit * 4, RESOLVE_BATCH_MAX) : limit;
        // a watchlist round has no query (an empty one would match every listing): the
        // watchlist hook names the due listings
        let ids = scope === WATCHLIST_SCOPE ? [] : await getListingIdsByQueryAsync(db, {
          query: queryText,
          backlogOnly: scope === 'unresolved',
          limit: queryLimit,
        });
        const defaultLabel = String(payload.workflowLabel || (queryText ? `Scheduled: ${queryText.slice(0, 60)}` : `Scheduled resolve (${ids.length})`)).slice(0, 120);
        const piped = await taskHooks.pipe(
          'beforeResolveQuerySchedule',
          { candidateIds: ids.slice(0, queryLimit), force: scope === 'force', groupLabel: defaultLabel },
          { scheduleId, envelope, payload, db, postgres: Boolean(db.pool), limit },
        );
        const finalIds = (Array.isArray(piped.candidateIds) ? piped.candidateIds : []).slice(0, limit);
        if (!finalIds.length) return { groupId: '', groupLabel: piped.groupLabel || '', tasks: [], skipped: [], listingCount: 0 };
        const groupLabel = String(piped.groupLabel || defaultLabel).slice(0, 120);
        return submitResolveTasks(finalIds, { force: Boolean(piped.force), batch: groupLabel, groupLabel, scheduleId });
      },
    }).then((store) => {
      taskWorkerWakeHooks.add(store.wake);
      return store;
    }).catch((error) => {
      taskStore = null;
      throw error;
    });
    return taskStore;
  }
  // eBay search and explore tasks run here, through eBay's API, when the server has eBay keys
  // (EBAY_CLIENT_ID and EBAY_CLIENT_SECRET); a test passes its own client.
  const ebayClient = options.ebayClient || (options.ebayTaskWorker !== false && process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET
    ? createEbayBrowseClient({ log: (line) => process.stdout.write(`[${new Date().toISOString()}] ebay ${line}\n`) })
    : null);
  const ebayTaskWorker = ebayClient
    ? startEbayTaskWorker({
      getStore: getTaskStore,
      client: ebayClient,
      log: (line) => process.stdout.write(`[${new Date().toISOString()}] ${line}\n`),
      ...(options.ebayWorkerOptions || {}),
    })
    : null;
  // ---- resolving listings and Add URLs: everything becomes a task for the workers
  const RESOLVE_BATCH_MAX = 200;
  const RECENT_RESOLVE_MS = 24 * 3_600_000;
  const getListing = (listingId) => (db.pool ? db.stores.listings.getHomepageListing(listingId) : getHomepageListing(db, listingId));

  function makeResolveGroupId() {
    const digest = crypto.createHash('sha256').update(crypto.randomUUID()).digest();
    return `RG-${digest.readUIntBE(0, 5).toString(36).toUpperCase().padStart(6, '0').slice(-6)}`;
  }

  // One listing to resolve, as a task: preferring the browser that saw it, and never two
  // active resolves of one listing.
  async function submitListingResolveTask(listing, { batch = '', groupId = '', groupLabel = '', scheduleId = null, origin = null, readyAt = null } = {}) {
    const listingId = listing.listing_id;
    const kind = classifyListingUrl(listing.href);
    if (kind.type !== 'detail' || kind.listingId !== listingId || !['goofish', 'facebook'].includes(kind.site)) {
      throw Object.assign(new Error('No resolver is available for this marketplace listing.'), { statusCode: 400 });
    }
    const previous = db.pool
      ? await db.stores.workerEvents.getLatestListingEvent(listingId, { eventType: 'listing_observed' })
      : getLatestListingEvent(db, listingId, { eventType: 'listing_observed' });
    const provenance = previous?.content || parseSafeJsonObject(previous?.content_json);
    const labelText = String(groupLabel || batch || '').slice(0, 120);
    return (await getTaskStore()).submit({
      taskId: crypto.randomUUID(),
      taskSource: 'marketplace-workflow',
      taskType: 'resolve_backlog_listing',
      workerType: 'resolver',
      strategy: `${kind.site}_detail`,
      entityType: 'listing',
      entityId: listingId,
      payload: {
        workflowLabel: `Resolve ${kind.site === 'facebook' ? 'Facebook' : 'Goofish'} listing`,
        listingTitle: String(listing.card_title || listing.detail_title || '').slice(0, 500),
        listing: { listing_id: listingId, source: listing.source, href: kind.href, card_title: String(listing.card_title || '').slice(0, 500) },
        ...(labelText ? { batch: labelText.slice(0, 80) } : {}),
        ...(groupId ? { groupId: String(groupId).slice(0, 80), groupLabel: labelText || String(groupId).slice(0, 80) } : {}),
        // what asked for it (see taskOrigin): a schedule, a hook, Add Links, or a person's Resolve
        origin: origin || (scheduleId != null ? { kind: 'schedule' } : groupId ? { kind: 'resolve_batch' } : { kind: 'resolve' }),
      },
    }, {
      scheduleId,
      ...(readyAt && { readyAt }),
      activeKey: `listing-resolution:${listingId}`,
      preferredProfile: provenance.taskBrowserProfileId
        || previousLocalBrowserProfileId(previous?.worker_id, path.resolve('profiles')),
      preferredWorker: previous?.worker_id || null,
    });
  }

  // Many listings: skip ones resolved in the last day unless forced, and cap the batch.
  // The one repeating schedule that checks the watchlist (a resolve query of scope watchlist).
  async function findWatchlistSchedule() {
    const schedules = await (await getTaskStore()).listSchedules();
    return schedules.find((schedule) => schedule.task?.strategy === 'resolve_query'
      && String(schedule.task?.payload?.scope || '') === WATCHLIST_SCOPE) || null;
  }
  // Made when the first listing is watched (or on request); one that exists, paused or not,
  // is left as the person set it.
  // One at a time: two first watches arriving together would otherwise both find none and
  // both make one.
  let ensuringWatchlistSchedule = null;
  function ensureWatchlistSchedule() {
    ensuringWatchlistSchedule ||= (async () => {
      const existing = await findWatchlistSchedule();
      if (existing) return { schedule: existing, created: false };
      const id = crypto.randomUUID();
      const task = buildMarketplaceTask(id, { kind: 'resolve_query', scope: WATCHLIST_SCOPE, maxItems: WATCHLIST_SCHEDULE.maxItems, label: WATCHLIST_SCHEDULE.label, requestedBy: 'watchlist' });
      task.payload.origin = { kind: 'watchlist' };
      const schedule = await (await getTaskStore()).createSchedule({ id, task, intervalMs: WATCHLIST_SCHEDULE.intervalMs });
      return { schedule, created: true };
    })().finally(() => { ensuringWatchlistSchedule = null; });
    return ensuringWatchlistSchedule;
  }
  const watchlistChecks = {
    async describe() {
      const schedule = await findWatchlistSchedule();
      return schedule
        ? { scheduleId: schedule.id, ref: schedule.ref, enabled: schedule.enabled, intervalMs: schedule.intervalMs, nextRunAt: schedule.nextRunAt, maxItems: schedule.task?.payload?.maxItems || WATCHLIST_SCHEDULE.maxItems }
        : null;
    },
    ensure: ensureWatchlistSchedule,
  };

  // The look at a task before it is saved (an edit's check, and every save):
  // -> { errors: what would stop it running, facts: what it would cover now }. A save asks
  // for the errors alone ({ facts: false }), which skips the counting.
  async function checkMarketplaceTask(task, { facts: withFacts = true } = {}) {
    const payload = task?.payload || {};
    const errors = [];
    const facts = [];
    const count = async (query) => (await countListingsWithStore(listingReadStore, query));
    const plural = (n, word) => `${Number(n).toLocaleString('en-US')} ${word}${Number(n) === 1 ? '' : 's'}`;
    if (task?.strategy === 'resolve_query') {
      const scope = String(payload.scope || 'unresolved');
      const cap = Number(payload.maxItems) || 50;
      if (scope === WATCHLIST_SCOPE) {
        if (!withFacts) return { errors, facts };
        const due = await watchlistStore.listDue({ limit: cap });
        const { total } = await watchlistStore.counts();
        facts.push(`${plural(total, 'watched listing')}, ${due.length.toLocaleString('en-US')} due for a check now (up to ${cap} a round).`);
        return { errors, facts };
      }
      // no query is allowed: it covers every listing (the Listings page's Resolve filtered
      // with no filter typed)
      const query = String(payload.query || '').trim();
      if (looksLikeLiteKql(query)) {
        const diagnostics = (planLiteKql(query).diagnostics || []).filter((item) => item.severity === 'error');
        for (const item of diagnostics) errors.push(`The query: ${item.message}`);
        if (errors.length) return { errors, facts };
      }
      if (!withFacts) return { errors, facts };
      const matched = await count(query);
      if (matched.error) {
        errors.push(`The query could not run: ${matched.error}`);
        return { errors, facts };
      }
      facts.push(query
        ? `The query matches ${plural(matched.total, 'listing')}.`
        : `No query: it covers every listing (${plural(matched.total, 'listing')}).`);
      if (scope === 'unresolved') {
        const ids = await getListingIdsByQueryAsync(db, { query, backlogOnly: true, limit: cap });
        facts.push(`A run now would resolve ${ids.length.toLocaleString('en-US')} not yet resolved (up to ${cap} a run).`);
      } else if (scope === 'recheck') {
        facts.push(`Each run re-checks the due ones among them (up to ${cap}).`);
      } else {
        facts.push(`Each run resolves up to ${cap} of them${scope === 'force' ? ', even ones resolved in the last day' : ''}.`);
      }
      return { errors, facts };
    }
    // a search or explore: how many collected listings mention each keyword (up to five of them)
    if (!withFacts) return { errors, facts };
    const seeds = Array.isArray(payload.seedQueries) && payload.seedQueries.length
      ? payload.seedQueries
      : [payload.query || (Array.isArray(payload.adapterArgs) ? payload.adapterArgs[payload.adapterArgs.indexOf('--query') + 1] : '')];
    const keywords = seeds.map((seed) => String(seed || '').trim()).filter(Boolean).slice(0, 5);
    // each keyword as a KQL string literal (quotes and backslashes escaped), never pasted raw
    const counted = await Promise.all(keywords.map((keyword) => count(`listings | where title contains ${kqlStringLiteral(keyword)}`)));
    keywords.forEach((keyword, index) => {
      const { total, error } = counted[index];
      if (!error) facts.push(`"${keyword}": ${plural(total, 'collected listing')} ${total === 1 ? 'mentions' : 'mention'} it so far.`);
    });
    return { errors, facts };
  }

  async function submitResolveTasks(listingIds, { force = false, batch = '', groupId = '', groupLabel = '', scheduleId = null, origin = null } = {}) {
    const ids = normalizeListingIds(listingIds);
    if (ids.length > RESOLVE_BATCH_MAX) {
      throw Object.assign(new Error(`At most ${RESOLVE_BATCH_MAX} listings can be resolved at once (${ids.length} asked). Narrow the query or select fewer.`), { statusCode: 400 });
    }
    const resolvedGroupId = groupId || (ids.length > 0 ? makeResolveGroupId() : '');
    const resolvedLabel = String(groupLabel || batch || resolvedGroupId).slice(0, 120);
    const tasks = [];
    const skipped = [];
    for (const listingId of ids) {
      const listing = await getListing(listingId);
      if (!listing) { skipped.push({ listingId, reason: 'Listing no longer exists.' }); continue; }
      const completedAt = Date.parse(listing.detail_completed_at || '');
      if (!force && Number.isFinite(completedAt) && Date.now() - completedAt < RECENT_RESOLVE_MS) {
        skipped.push({ listingId, reason: 'Resolved in the last 24 hours.' });
        continue;
      }
      try {
        tasks.push(await submitListingResolveTask(listing, { batch: resolvedLabel, groupId: resolvedGroupId, groupLabel: resolvedLabel, scheduleId, origin }));
      } catch (error) {
        skipped.push({ listingId, reason: error.message });
      }
    }
    return { groupId: resolvedGroupId, groupLabel: resolvedLabel, tasks, skipped, listingCount: tasks.length };
  }

  // A listing row for a pasted listing URL, made the way manual capture makes one.
  async function ensureListingForUrl(entry) {
    const existing = await getListing(entry.listingId);
    if (existing) return existing;
    const seenAt = new Date().toISOString();
    const source = siteById(entry.site)?.manualSource || 'manual';
    const card = { listingId: entry.listingId, href: entry.href, title: '', text: 'Added by URL', source, sourceKeyword: 'manual_url' };
    const upserted = db.pool
      ? await db.stores.listings.upsertHomepageListingWithStatus(card, { source, sourceKeyword: 'manual_url', seenAt })
      : upsertHomepageListingWithStatus(db, card, { source, sourceKeyword: 'manual_url', seenAt });
    const event = {
      listingId: entry.listingId,
      eventType: 'listing_observed',
      eventAt: seenAt,
      workerId: 'manual',
      sourceUrl: entry.href,
      status: upserted.outcome || 'new',
      content: { listingId: entry.listingId, href: entry.href, source, sourceKeyword: 'manual_url', outcome: upserted.outcome || 'new', site: entry.site, origin: 'add_urls' },
    };
    if (db.pool) await db.stores.workerEvents.appendListingEvent(event);
    else appendListingEvent(db, event);
    return upserted.row || await getListing(entry.listingId);
  }

  async function addUrls(body = {}) {
    const plan = planUrlIntake(body.urls ?? body.url ?? '');
    if (!plan.entries.length) throw Object.assign(new Error('Paste at least one URL.'), { statusCode: 400 });
    const batch = String(body.batch || `Added ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);
    const store = await getTaskStore();
    const results = [];
    for (const entry of plan.entries) {
      try {
        if (entry.action === 'resolve') {
          const listing = await ensureListingForUrl(entry);
          const { tasks, skipped } = await submitResolveTasks([entry.listingId], { force: body.force === true, batch, origin: { kind: 'add_links' } });
          results.push(tasks[0]
            ? { ...entry, task: { taskId: tasks[0].task.taskId, ref: tasks[0].ref, status: tasks[0].status }, title: listing?.card_title || listing?.detail_title || '' }
            : { ...entry, action: 'skipped', reason: skipped[0]?.reason || 'Not queued.' });
        } else if (entry.action === 'collect') {
          const task = buildMarketplaceTask(crypto.randomUUID(), {
            kind: entry.strategy,
            query: entry.query,
            ...(entry.area ? { area: entry.area } : {}),
            ...(entry.radiusKm ? { radiusKm: entry.radiusKm } : {}),
            ...(Number.isInteger(body.maxItems) ? { maxItems: body.maxItems } : {}),
          });
          task.payload.batch = batch.slice(0, 80);
          task.payload.origin = { kind: 'add_links' };
          const submitted = await store.submit(task);
          results.push({ ...entry, task: { taskId: submitted.task.taskId, ref: submitted.ref, status: submitted.status } });
        } else {
          results.push(entry);
        }
      } catch (error) {
        results.push({ ...entry, action: 'rejected', reason: error.message });
      }
    }
    const counts = {};
    for (const entry of results) counts[entry.action] = (counts[entry.action] || 0) + 1;
    return { batch, results, counts, truncated: plan.truncated };
  }

  const taskApi = createMarketplaceTaskApi({
    getStore: getTaskStore,
    getWorker: (sessionId) => remoteWorkerStore.getRemoteWorkerSession(sessionId),
    workerAccess: (request) => remoteWorkerAccessForRequest(options, request),
    readJson: readRequestJson,
    writeJson,
    writeAuthError,
    buildTask: buildMarketplaceTask,
    checkTask: checkMarketplaceTask,
    // a task's events are the listing events recorded under its ID as the run ID
    listTaskEvents: (taskId) => (db.pool
      ? db.stores.workerEvents.listRunEvents(taskId, { limit: 1000 })
      : listRunEvents(db, taskId, { limit: 1000 })),
    // a browser in this server's profiles folder is shown by its folder name
    profileNames: () => localProfileNames(),
  });
  let localWorkersRef = null;
  async function profileReferenced(name, _dir, profileId) {
    const store = await getTaskStore().catch(() => null);
    const [activeHosts, remoteWorkers] = await Promise.all([
      store && profileId ? store.listHosts({ activeOnly: true }).catch(() => []) : [],
      listRemoteWorkersForUiAsync(db, { limit: 200 }).catch(() => []),
    ]);
    return profileReference({ name, profileId, localWorkers: localWorkersRef?.list?.() || [], activeHosts, remoteWorkers });
  }
  const liveView = createLiveViewApi({
    rootDir: process.cwd(),
    db,
    dbDialect: options.dbDialect || process.env.MARKETPLACE_DB_DIALECT || 'sqlite',
    profileReferenced,
  });
  // task workers started and ended from the Workers page, on this machine
  let serverRef = null;
  const localWorkers = createLocalWorkers({
    rootDir: process.cwd(),
    hostUrl: () => {
      const address = serverRef?.address?.();
      const host = !address?.address || ['0.0.0.0', '::'].includes(address.address) ? '127.0.0.1' : address.address;
      return `http://${host.includes(':') ? `[${host}]` : host}:${address?.port || options.port || 21435}`;
    },
    workerToken: () => remoteWorkerTokenForOptions(options),
    profileInUse: (profileDir) => liveView.operatorSessionForProfile(profileDir),
    log: (line) => process.stdout.write(`[${new Date().toISOString()}] ${line}\n`),
  });
  localWorkersRef = localWorkers;
  // the profiles other registered workers have browsers open on, so a worker started here
  // never opens a profile that a worker container sharing this profiles folder already uses
  async function profilesHeldByOtherWorkers(ownIds) {
    const store = await getTaskStore().catch(() => null);
    const [activeHosts, remoteWorkers] = await Promise.all([
      store ? store.listHosts({ activeOnly: true }).catch(() => []) : [],
      listRemoteWorkersForUiAsync(db, { limit: 200 }).catch(() => []),
    ]);
    const workerOf = new Map(remoteWorkers.filter((worker) => !worker.endedAt && worker.livenessState !== 'offline')
      .map((worker) => [worker.sessionId, worker.workerId]));
    const held = new Map();
    const profileNames = localProfileNames();
    for (const host of activeHosts) {
      const workerId = workerOf.get(host.sessionId);
      // a profile outside this server's profiles folder (another machine) cannot clash here
      const name = profileNames.get(host.profileId);
      if (!workerId || ownIds.has(workerId) || !name) continue;
      held.set(name, workerId);
    }
    return held;
  }
  const localWorkersApi = createLocalWorkersApi(localWorkers, {
    readJson: readRequestJson, writeJson, writeAuthError, heldProfiles: profilesHeldByOtherWorkers,
  });

  // Workers report a browser profile by a hash of its machine and path. For the profiles in
  // this server's profiles folder (which workers on this host share), the hash is known: it
  // names them again, for the Workers page and for keeping two workers off one profile.
  function localProfileNames() {
    const names = new Map();
    for (const name of localWorkersRef?.profiles?.() || []) {
      names.set(browserProfileId(path.join(process.cwd(), 'profiles', name)), name);
    }
    return names;
  }

  async function attachTaskHosts(workers) {
    if (!Array.isArray(workers) || !workers.length) return workers;
    const store = await getTaskStore().catch(() => null);
    if (!store) return workers;
    const [hosts, activeTasks, policies] = await Promise.all([
      store.listHosts().catch(() => []),
      store.listActiveTasksBySession().catch(() => new Map()),
      store.listWorkerPolicies().catch(() => new Map()),
    ]);
    if (!hosts.length && !activeTasks.size && !policies.size) return workers;
    const bySession = new Map();
    const profileNames = localProfileNames();
    for (const host of hosts) {
      if (!bySession.has(host.sessionId)) bySession.set(host.sessionId, []);
      const profileName = profileNames.get(host.profileId);
      bySession.get(host.sessionId).push(profileName ? { ...host, profileName } : host);
    }
    return workers.map((worker) => {
      const workerHosts = bySession.get(worker.sessionId);
      const currentTasks = activeTasks.get(worker.sessionId) || [];
      const currentTask = currentTasks[0] || null;
      const workerPolicies = policies.get(worker.workerId) || null;
      const policy = workerPolicies?.all || null;
      if (!workerHosts && !currentTask && !workerPolicies) return worker;
      return {
        ...worker,
        ...(workerHosts ? { hosts: workerHosts } : {}),
        ...(currentTask ? { currentTask, currentTasks } : {}),
        ...(policy ? { policy } : {}),
        ...(workerPolicies ? { policies: workerPolicies } : {}),
      };
    });
  }

  const workersUiApi = createWorkersUiApi({
    db,
    getTaskStore,
    attachTaskHosts,
    listRemoteWorkersForUiAsync,
    createRemoteWorkerUiCommand,
    normalizeTimeRule,
    getCredentialProfilesForUi,
    upsertCredentialProfile,
    setActiveCredentialProfile,
    normalizeCredentialProfileId,
    defaultCredentialsPath: DEFAULT_CREDENTIALS_PATH,
    readRequestJson,
    writeJson,
    writeAuthError,
    requireReadAccess,
  });

  // every 5xx response is recorded as a server_error event (Review > Audit log > Server errors)
  const serverErrors = createServerErrorRecorder({
    write: (event) => (isPostgresRuntimeDb(db)
      ? db.stores.workflowEvents.appendWorkflowEvent(event)
      : appendWorkflowEvent(db, event)),
    log: (line) => process.stderr.write(`[${nowIso()}] ${line}\n`),
  });

  const handleRequest = async (request, response) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    attachRequestTiming(request, response, requestUrl);
    response.once('finish', () => {
      if (response.statusCode < 500) return;
      void serverErrors.record({
        method: request.method,
        path: requestUrl.pathname,
        status: response.statusCode,
        message: response.marketplaceErrorMessage || '',
      });
    });
    const access = accessForRequest(options, request, requestUrl);

    if (requestUrl.pathname === '/healthz') {
      writeJson(response, 200, {
        ok: true,
        service: 'marketplace-homepage-monitor',
      });
      return;
    }

    if (requestUrl.pathname === '/' || /^\/listings\/[^/]+$/.test(requestUrl.pathname)) {
      serveStaticFrontend(response, 'index.html', request, requestUrl);
      return;
    }

    // browsers ask for /favicon.ico on their own; the 32 px app icon answers it
    if (requestUrl.pathname === '/favicon.ico') {
      serveStaticFrontend(response, 'icons/favicon-32.png', request, requestUrl);
      return;
    }

    if (requestUrl.pathname.startsWith('/app/')) {
      const relativePath = decodeURIComponent(requestUrl.pathname.replace(/^\/app\//, ''));
      if (!isPublicScriptOrStylePath(relativePath) && !requireReadAccess(response, access)) {
        return;
      }
      serveStaticFrontend(response, relativePath, request, requestUrl);
      return;
    }

    if (requestUrl.pathname.startsWith('/vendor/tabulator/')) {
      const relativePath = decodeURIComponent(requestUrl.pathname.replace(/^\/vendor\/tabulator\//, ''));
      if (!isPublicScriptOrStylePath(relativePath) && !requireReadAccess(response, access)) {
        return;
      }
      serveVendorAsset(response, relativePath);
      return;
    }

    if (await liveView.handle(request, response, requestUrl, access, { writeJson, writeAuthError })) {
      return;
    }

    if (await taskApi(request, response, requestUrl, access)) return;

    if (requestUrl.pathname.startsWith('/api/local-workers') && await localWorkersApi(request, response, requestUrl, access)) return;

    if (await handleRemoteWorkerApi(request, response, requestUrl, options, remoteWorkerStore, {
      onHeartbeat: (sessionId, body) => taskApi.reportWorkerHealth(sessionId, body),
    })) {
      return;
    }

    if (requestUrl.pathname.startsWith('/api/') && !access.role) {
      writeAuthError(response, access);
      return;
    }

    if (requestUrl.pathname === '/api/performance/reports' && request.method === 'GET') {
      const limit = requestUrl.searchParams.get('limit') || '10';
      writeJson(response, 200, listPerformanceReports({ limit }));
      return;
    }

    if (requestUrl.pathname === '/api/performance/run' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const result = await runPerformanceMonitor(options, body);
        writeJson(response, 200, {
          ok: true,
          report: result.report,
          outputFile: result.outputFile,
          stdout: result.stdout,
          stderr: result.stderr,
        });
      } catch (error) {
        writeJson(response, 500, { error: error.message || 'Performance monitor failed.' });
      }
      return;
    }

    if (requestUrl.pathname === '/api/summary') {
      if (access.canWrite) {
        await refreshResolveQueueRunStatusesAsync(db);
      }
      const savedQueriesIncludeAll = requestUrl.searchParams.get('savedQueries') === 'all';
      if (isPostgresRuntimeDb(db)) {
        writeJson(response, 200, await computePostgresSummaryPayload(db, listingReadStore, {
          savedQueriesIncludeAll,
          deferCounts: requestUrl.searchParams.get('counts') === 'deferred',
          auth: authPayloadForAccess(access),
        }));
        return;
      }
      const listingsDataVersion = getListingsDataVersion(db);
      const summaryDataVersion = getSummaryDataVersion(db, { listingsDataVersion });
      writeJson(response, 200, getSummaryProjection(db, {
        dbPath: options.dbPath,
        dataVersion: summaryDataVersion,
        listingsDataVersion,
        savedQueriesIncludeAll,
        reconcile: access.canWrite,
        auth: authPayloadForAccess(access),
      }));
      return;
    }

    if (requestUrl.pathname === '/api/summary/cards' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const label = String(body.label || body.name || '').trim();
        const query = String(body.query || '').trim();
        const counted = isPostgresRuntimeDb(db)
          ? await countListingsWithStore(listingReadStore, query)
          : countListingsForSummaryQueryCached(db, query, { source: 'summary-card' });
        const card = await upsertSummaryQueryCardAsync(db, {
          cardId: body.cardId || body.card_id,
          label,
          query,
          position: Number.isFinite(body.position) ? body.position : undefined,
        });
        writeJson(response, 200, {
          card: {
            ...card,
            value: counted.total,
            error: counted.error || '',
            cache: {
              cached: counted.cached === true,
              computedAt: counted.computedAt || nowIso(),
              elapsedMs: counted.elapsedMs || 0,
              dataVersion: counted.dataVersion || (isPostgresRuntimeDb(db) ? 'postgres-live' : ''),
            },
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    const summaryCardMatch = requestUrl.pathname.match(/^\/api\/summary\/cards\/([^/]+)$/);
    if (summaryCardMatch && request.method === 'DELETE') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      const cardId = decodeURIComponent(summaryCardMatch[1]);
      const deleted = await deleteSummaryQueryCardAsync(db, cardId);
      if (!deleted) {
        writeJson(response, 404, { error: `Unknown summary card: ${cardId}` });
        return;
      }
      writeJson(response, 200, { deleted });
      return;
    }

    // the Facebook areas checked against Facebook, for the Tasks form's area box
    if (requestUrl.pathname === '/api/facebook-areas' && request.method === 'GET') {
      writeJson(response, 200, { defaultArea: FACEBOOK_DEFAULT_AREA, areas: VERIFIED_FACEBOOK_AREAS });
      return;
    }

    if (requestUrl.pathname === '/api/query-fields') {
      writeJson(response, 200, {
        fields: QUERY_FIELDS,
      });
      return;
    }

    if (requestUrl.pathname === '/api/query/complete' && request.method === 'POST') {
      try {
        const body = await readRequestJson(request);
        writeJson(response, 200, completeLiteKql({
          source: body.source || 'listings',
          query: body.query || '',
          cursor: body.cursor,
        }));
      } catch (error) {
        writeJson(response, error.statusCode || 500, {
          error: error.message,
          diagnostics: error.diagnostics || [],
        });
      }
      return;
    }

    if (requestUrl.pathname === '/api/query/counts' && request.method === 'POST') {
      try {
        const body = await readRequestJson(request);
        const queries = Array.isArray(body.queries) ? body.queries.slice(0, 40) : [];
        const dataVersion = getListingsDataVersion(db);
        writeJson(response, 200, {
          cards: queries.map((item) => {
            const query = String(item.query || '').trim();
            try {
              const counted = countListingsForSummaryQueryCached(db, query, {
                dataVersion,
                source: item.source || 'saved-query',
              });
              return {
                id: String(item.id || '').trim(),
                label: String(item.label || '').trim(),
                query,
                value: counted.total,
                showInOverview: item.showInOverview === true,
                source: item.source || '',
                error: '',
                cache: {
                  cached: counted.cached === true,
                  computedAt: counted.computedAt,
                  elapsedMs: counted.elapsedMs,
                  dataVersion: counted.dataVersion,
                },
              };
            } catch (error) {
              return {
                id: String(item.id || '').trim(),
                label: String(item.label || '').trim(),
                query,
                value: 0,
                showInOverview: item.showInOverview === true,
                source: item.source || '',
                error: error.message || 'Query could not be counted.',
              };
            }
          }),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/saved-queries' && request.method === 'GET') {
      writeJson(response, 200, {
        queries: await listSavedQueriesAsync(db),
      });
      return;
    }

    if (requestUrl.pathname === '/api/saved-queries' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const savedQuery = await upsertSavedQueryAsync(db, {
          id: body.id || body.queryId || body.query_id,
          label: body.label || body.name,
          query: body.query,
          showInOverview: body.showInOverview ?? body.show_in_overview,
        });
        writeJson(response, 200, { query: savedQuery });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/watchlist' || requestUrl.pathname.startsWith('/api/watchlist/')) {
      try {
        await handleWatchlist(request, response, requestUrl, access, watchlistStore, watchlistChecks);
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/saved-queries/yaml' && ['GET', 'POST'].includes(request.method)) {
      try {
        await handleSavedQueriesYaml(request, response, requestUrl, db, access);
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    const savedQueryMatch = requestUrl.pathname.match(/^\/api\/saved-queries\/([^/]+)$/);
    if (savedQueryMatch && request.method === 'PATCH') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const queryId = decodeURIComponent(savedQueryMatch[1]);
        const updated = await setSavedQueryOverviewAsync(db, queryId, body.showInOverview ?? body.show_in_overview);
        if (!updated) {
          writeJson(response, 404, { error: `Unknown saved query: ${queryId}` });
          return;
        }
        writeJson(response, 200, { query: updated });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (savedQueryMatch && request.method === 'DELETE') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      const queryId = decodeURIComponent(savedQueryMatch[1]);
      const deleted = await deleteSavedQueryAsync(db, queryId);
      if (!deleted) {
        writeJson(response, 404, { error: `Unknown saved query: ${queryId}` });
        return;
      }
      writeJson(response, 200, { deleted });
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/documents' && request.method === 'GET') {
      try {
        const fields = readTradingHistoryFields();
        writeJson(response, 200, {
          fields,
          documents: await ensurePurchaseHistorySeedDocument(db, fields),
          auth: authPayloadForAccess(access),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/documents' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const document = await purchaseHistoryStore(db).createPurchaseHistoryDocument({
          name: body.name || 'Purchase History',
          description: body.description || '',
        });
        writeJson(response, 201, {
          ...(await purchaseHistoryPayload(db, access, document.document_id)),
          document,
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/export' && request.method === 'GET') {
      try {
        const fields = readTradingHistoryFields();
        const document = await selectedPurchaseHistoryDocument(db, requestUrl.searchParams.get('documentId') || '', fields);
        if (!document) {
          writeJson(response, 404, { error: 'No purchase history document available' });
          return;
        }
        const rows = historyDbRowsToCsvRows(await purchaseHistoryStore(db).listPurchaseHistoryRows(document.document_id), fields);
        writeCsv(response, `${document.document_id}.csv`, rows, fields);
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/import' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const fields = readTradingHistoryFields();
        await ensurePurchaseHistorySeedDocument(db, fields);
        let document = body.createDocument
          ? await purchaseHistoryStore(db).createPurchaseHistoryDocument({
            name: body.name || 'Imported History',
            description: body.description || 'Imported from CSV',
          })
          : await selectedPurchaseHistoryDocument(db, body.documentId || '', fields);
        if (!document) {
          document = await purchaseHistoryStore(db).createPurchaseHistoryDocument({
            name: body.name || 'Imported History',
            description: body.description || 'Imported from CSV',
          });
        }
        const existingRows = (await purchaseHistoryStore(db).listPurchaseHistoryRows(document.document_id)).map((row) => row.data);
        const importedRows = parseTradingHistoryCsv(body.csvText || '', fields);
        const rows = [...existingRows];
        const sanitizedRows = importedRows.map((row) => {
          const sanitized = sanitizePurchaseHistoryRow(row, fields, rows);
          rows.push(sanitized);
          return sanitized;
        });
        const result = await purchaseHistoryStore(db).upsertPurchaseHistoryRows(document.document_id, sanitizedRows);
        writeJson(response, 201, {
          ...(await purchaseHistoryPayload(db, access, document.document_id)),
          import: {
            insertedRows: result.inserted,
            updatedRows: result.updated,
            totalRows: result.total,
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/merge' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const result = await purchaseHistoryStore(db).mergePurchaseHistoryDocuments({
          sourceDocumentId: body.sourceDocumentId,
          targetDocumentId: body.targetDocumentId,
        });
        writeJson(response, 200, {
          ...(await purchaseHistoryPayload(db, access, body.targetDocumentId)),
          merge: result,
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/listing-links' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const result = await addManualListingLink(db, { ...body, fetchNow: false });
        if (body.fetchNow && result.listing?.listing_id) {
          result.fetch = await submitResolveTasks([result.listing.listing_id], { force: true, batch: 'Linked listing' });
        }
        writeJson(response, 201, {
          ...(await purchaseHistoryPayload(db, access, body.documentId || body.document_id || '')),
          listingLink: result,
          backlog: {
            rows: await listBacklogCandidatesAsync(db, {
              statusFilter: 'all',
              sourceFilter: 'manual',
              limit: 25,
            }),
            resolveQueueCounts: await getResolveQueueCountsAsync(db),
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history/events' && request.method === 'GET') {
      try {
        writeJson(response, 200, {
          events: await purchaseHistoryStore(db).listPurchaseHistoryEvents({
            documentId: requestUrl.searchParams.get('documentId') || '',
            recordId: requestUrl.searchParams.get('recordId') || '',
          }),
          auth: authPayloadForAccess(access),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    // one audit event, in full: /api/events/listing/<event ID>
    const eventDetailMatch = requestUrl.pathname.match(/^\/api\/events\/([a-z_]+)\/(.+)$/);
    if (eventDetailMatch && request.method === 'GET') {
      try {
        const source = eventDetailMatch[1];
        const eventId = decodeURIComponent(eventDetailMatch[2]);
        const event = isPostgresRuntimeDb(db)
          ? await db.stores.eventRegistry.getEventRegistryEvent(source, eventId)
          : getEventRegistryEvent(db, source, eventId);
        if (!event) writeJson(response, 404, { error: 'No such event.' });
        else writeJson(response, 200, { event });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/events' && request.method === 'GET') {
      try {
        const requestedSource = requestUrl.searchParams.get('source') || 'all';
        const source = String(requestedSource || 'all').trim().toLowerCase();
        const limit = normalizeBoundedInteger(
          requestUrl.searchParams.get('limit'),
          EVENT_REGISTRY_DEFAULT_LIMIT,
          1,
          EVENT_REGISTRY_MAX_LIMIT,
        );
        const offset = normalizeBoundedInteger(
          requestUrl.searchParams.get('offset'),
          0,
          0,
          source === 'all' ? Math.max(0, EVENT_REGISTRY_ALL_SOURCE_WINDOW - limit) : Number.MAX_SAFE_INTEGER,
        );
        // narrowing: one listing (or record / run), one event type, one task
        const filters = {
          subject: requestUrl.searchParams.get('subject') || '',
          eventType: requestUrl.searchParams.get('type') || '',
          taskId: requestUrl.searchParams.get('task') || '',
        };
        const total = isPostgresRuntimeDb(db)
          ? await db.stores.eventRegistry.countEventRegistry({ source, ...filters })
          : countEventRegistry(db, { source, ...filters });
        const effectiveTotal = source === 'all' ? Math.min(total, EVENT_REGISTRY_ALL_SOURCE_WINDOW) : total;
        writeJson(response, 200, {
          events: isPostgresRuntimeDb(db)
            ? await db.stores.eventRegistry.listEventRegistry({ source, limit, offset, ...filters })
            : listEventRegistry(db, { source, limit, offset, ...filters }),
          total: effectiveTotal,
          rawTotal: total,
          limit,
          offset,
          bounded: source === 'all' && total > effectiveTotal,
          auth: authPayloadForAccess(access),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history' && request.method === 'GET') {
      try {
        writeJson(response, 200, await purchaseHistoryPayload(db, access, requestUrl.searchParams.get('documentId') || ''));
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const fields = readTradingHistoryFields();
        const document = await selectedPurchaseHistoryDocument(db, body.documentId || '', fields);
        if (!document) {
          writeJson(response, 404, { error: 'No purchase history document available' });
          return;
        }
        const existingRows = (await purchaseHistoryStore(db).listPurchaseHistoryRows(document.document_id)).map((row) => row.data);
        const incomingRows = Array.isArray(body.rows) ? body.rows : [body.row || body];
        const rows = [...existingRows];
        const sanitizedRows = incomingRows.map((incomingRow) => {
          const sanitized = sanitizePurchaseHistoryRow(incomingRow, fields, rows);
          rows.push(sanitized);
          return sanitized;
        });
        const result = await purchaseHistoryStore(db).upsertPurchaseHistoryRows(document.document_id, sanitizedRows);
        writeJson(response, 201, {
          ...(await purchaseHistoryPayload(db, access, document.document_id)),
          write: {
            insertedRows: result.inserted,
            updatedRows: result.updated,
            totalRows: result.total,
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    // one overview card's count, so the page can fill each card as its own count finishes
    if (requestUrl.pathname === '/api/query/count' && request.method === 'GET') {
      const query = String(requestUrl.searchParams.get('q') || '').trim();
      const startedAt = process.hrtime.bigint();
      const counted = isPostgresRuntimeDb(db)
        ? await countListingsWithStore(listingReadStore, query)
        : (() => {
          try {
            return { total: countListingsForSummaryQueryCached(db, query, { source: 'saved-query' }).total, error: '' };
          } catch (error) {
            return { total: 0, error: error.message || 'Query could not be counted.' };
          }
        })();
      writeJson(response, 200, {
        query,
        value: counted.total,
        error: counted.error || '',
        elapsedMs: Number((process.hrtime.bigint() - startedAt) / 1000000n),
      });
      return;
    }

    if (requestUrl.pathname === '/api/listings/stats') {
      const query = requestUrl.searchParams.get('q') || '';
      const excludeListingIds = normalizeListingIds(requestUrl.searchParams.getAll('excludeListingId'));

      try {
        const startedAt = process.hrtime.bigint();
        const resultStats = await listingReadStore.readListingsResultStats({ query, excludeListingIds });
        const elapsedMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
        writeJson(response, 200, {
          query,
          resultStats,
          stats: {
            elapsedMs,
            totalRows: resultStats.pricedCount + resultStats.unpricedCount,
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, {
          error: error.message,
          query,
          diagnostics: error.diagnostics || [],
        });
      }
      return;
    }

    if (requestUrl.pathname === '/api/listings') {
      const query = requestUrl.searchParams.get('q') || '';
      const limit = requestUrl.searchParams.get('limit') || '50';
      const offset = requestUrl.searchParams.get('offset') || '0';
      const sort = requestUrl.searchParams.get('sort') || '';
      const sortDirection = requestUrl.searchParams.get('sortDir') || '';
      const excludeListingIds = normalizeListingIds(requestUrl.searchParams.getAll('excludeListingId'));

      try {
        const startedAt = process.hrtime.bigint();
        const listingResult = await listingReadStore.listListings({ query, limit, offset, sort, sortDirection, excludeListingIds });
        const rows = (listingResult.rows || []).map(enrichRowPaths);
        const elapsedMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);

        writeJson(response, 200, {
          query,
          parsedQuery: listingResult.parsedQuery,
          sort: listingResult.sort,
          sortDirection: listingResult.sortDirection,
          limit: listingResult.limit,
          offset: listingResult.offset,
          total: listingResult.total,
          rows,
          stats: {
            elapsedMs,
            returnedRows: rows.length,
            totalRows: listingResult.total,
            limit: listingResult.limit,
            offset: listingResult.offset,
            resultStatsDeferred: true,
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, {
          error: error.message,
          query,
          diagnostics: error.diagnostics || [],
        });
      }
      return;
    }

    if (requestUrl.pathname === '/api/url-intake' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        writeJson(response, 202, await addUrls(await readRequestJson(request, { maxBytes: 256 * 1024 })));
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/listings/manual' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        // "Fetch now" queues a resolve task for the workers
        const result = await addManualBacklogListing(db, { ...body, fetchNow: false });
        if (body.fetchNow && result.listing?.listing_id) {
          result.fetch = await submitResolveTasks([result.listing.listing_id], { force: true, batch: 'Added URL' });
        }
        writeJson(response, 201, {
          manualListing: result,
          backlog: {
            rows: await listBacklogCandidatesAsync(db, {
              statusFilter: 'all',
              sourceFilter: 'manual',
              limit: 25,
            }),
            resolveQueueCounts: await getResolveQueueCountsAsync(db),
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/backlog') {
      try {
        const limit = parseIntegerFlag(requestUrl.searchParams.get('limit') || '50', 'limit', 1);
        const maxAttemptsRaw = requestUrl.searchParams.get('maxAttempts') || '';
        const retryDelayRaw = requestUrl.searchParams.get('retryDelaySeconds') || '';
        const maxAttempts = maxAttemptsRaw
          ? parseIntegerFlag(maxAttemptsRaw, 'maxAttempts', 1)
          : undefined;
        const retryDelaySeconds = retryDelayRaw
          ? parseIntegerFlag(retryDelayRaw, 'retryDelaySeconds', 0)
          : 0;
        const options = {
          statusFilter: requestUrl.searchParams.get('statusFilter') || 'all',
          sourceFilter: requestUrl.searchParams.get('sourceFilter') || '',
          keywordFilter: requestUrl.searchParams.get('keywordFilter') || '',
          backlogOrder: requestUrl.searchParams.get('backlogOrder') || 'priority',
          seenTimeField: requestUrl.searchParams.get('seenTimeField') || 'last_seen',
          seenAfter: requestUrl.searchParams.get('seenAfter') || '',
          seenBefore: requestUrl.searchParams.get('seenBefore') || '',
          limit,
          offset: Math.max(0, Number.parseInt(requestUrl.searchParams.get('offset') || '0', 10) || 0),
          retryDelaySeconds,
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        };
        if (access.canWrite) {
          await refreshResolveQueueRunStatusesAsync(db);
        }
        const startedAt = process.hrtime.bigint();
        const [rows, total] = await Promise.all([
          listBacklogCandidatesAsync(db, options),
          countBacklogCandidatesAsync(db, options),
        ]);
        const elapsedMs = Number((process.hrtime.bigint() - startedAt) / 1000000n);
        writeJson(response, 200, {
          options,
          rows,
          total,
          stats: {
            elapsedMs,
            returnedRows: rows.length,
          },
          resolveQueueCounts: await getResolveQueueCountsAsync(db),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    // A search for the same item, or an explore from it, started from one listing as Resolve is.
    // Body: { listingId, kind: facebook_search | facebook_explore, query?, maxItems?, area?,
    // radiusKm?, randomWalksBetweenSeeds? }; the keywords default to the listing's title.
    if (requestUrl.pathname === '/api/listings/tasks' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const listingId = String(body?.listingId || '').trim();
        const listing = listingId ? await getListing(listingId) : null;
        if (!listing) {
          writeJson(response, 404, { error: 'Listing no longer exists.' });
          return;
        }
        const { taskBody, origin } = buildItemTaskRequest(listing, body);
        // preview: the keywords it would search, for the pane's dialog to show first
        if (body.preview === true) {
          writeJson(response, 200, { query: taskBody.query, kind: taskBody.kind });
          return;
        }
        const task = buildMarketplaceTask(crypto.randomUUID(), taskBody);
        task.payload.origin = origin;
        task.payload.fromListingId = listingId;
        const submitted = await (await getTaskStore()).submit(task);
        writeJson(response, 201, { task: submitted, query: taskBody.query });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/listings/resolve' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const listingId = body?.listingId;
        const singleListing = ['listing', 'update'].includes(body?.mode) && typeof listingId === 'string' && listingId;
        if (singleListing) {
          const listing = await getListing(listingId);
          if (!listing) {
            writeJson(response, 404, { error: 'Listing no longer exists.' });
            return;
          }
          const task = await submitListingResolveTask(listing);
          writeJson(response, 202, { task, listingCount: 1 });
          return;
        }
        // several listings (selected rows, or the matching rows of the current query): grouped under one RG- batch
        const mode = String(body?.mode || '');
        const scope = String(body?.scope || 'unresolved').trim().toLowerCase();
        const capLimit = Math.min(Math.max(1, Number(body?.limit) || RESOLVE_BATCH_MAX), RESOLVE_BATCH_MAX);
        const force = body?.force === true || scope === 'force' || (mode === 'update');
        let ids;
        let defaultLabel;
        if (mode === 'selected') {
          const requestedIds = normalizeListingIds(body.listingIds || body.listingId);
          ids = scope === 'unresolved' ? await getBacklogListingIdsByIdsAsync(db, requestedIds) : requestedIds;
          defaultLabel = `Selected (${ids.length})`;
        } else if (mode === 'update') {
          ids = normalizeListingIds(body.listingIds || body.listingId);
          defaultLabel = `Selected (${ids.length})`;
        } else if (mode === 'query') {
          const queryText = String(body.query || body.q || '').trim();
          ids = await getListingIdsByQueryAsync(db, {
            query: queryText,
            sort: String(body.sort || '').trim(),
            sortDirection: String(body.sortDirection || body.sortDir || '').trim(),
            excludeListingIds: normalizeListingIds(body.excludeListingIds || body.excludeListingId),
            backlogOnly: scope === 'unresolved',
            limit: capLimit,
          });
          ids = ids.slice(0, capLimit);
          defaultLabel = queryText ? `Query: ${queryText.slice(0, 60)}` : `Filtered view (${ids.length})`;
        } else {
          throw Object.assign(new Error('Expected resolve mode to be listing, selected, update, or query'), { statusCode: 400 });
        }
        if (!ids.length) {
          throw Object.assign(new Error(scope === 'unresolved'
            ? 'No unresolved listings matched the resolve request.'
            : 'No listings matched the resolve request.'), { statusCode: 400 });
        }
        const groupLabel = String(body?.batch || body?.groupLabel || defaultLabel).slice(0, 120);
        const result = await submitResolveTasks(ids, { force, batch: groupLabel, groupLabel });
        writeJson(response, 202, result);
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/resolve-groups' && request.method === 'GET') {
      if (!access.canRead) { writeAuthError(response, access); return; }
      try {
        const store = await getTaskStore();
        const groups = await store.listResolveGroups({ limit: Number(requestUrl.searchParams.get('limit')) || 30 });
        writeJson(response, 200, { groups, canWrite: access.canWrite });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    const resolveGroupActionMatch = requestUrl.pathname.match(/^\/api\/resolve-groups\/([^/]+)\/(cancel|retry-failed)$/);
    if (resolveGroupActionMatch && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return; }
      const groupId = decodeURIComponent(resolveGroupActionMatch[1]);
      const action = resolveGroupActionMatch[2];
      try {
        const store = await getTaskStore();
        if (action === 'cancel') {
          const result = await store.cancelResolveGroup(groupId);
          writeJson(response, 200, result);
          return;
        }
        const groups = await store.listResolveGroups({ limit: 100 });
        const target = groups.find((g) => g.groupId === groupId);
        if (!target) {
          writeJson(response, 404, { error: 'Resolve group not found.' });
          return;
        }
        if (!target.failedListingIds.length) {
          writeJson(response, 200, { groupId, groupLabel: target.label, tasks: [], skipped: [], listingCount: 0 });
          return;
        }
        const retried = await submitResolveTasks(target.failedListingIds.slice(0, RESOLVE_BATCH_MAX), {
          force: true,
          groupId: target.groupId,
          groupLabel: target.label,
          batch: target.label,
        });
        writeJson(response, 202, retried);
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    const taskResolveCollectedMatch = requestUrl.pathname.match(/^\/api\/tasks\/([^/]+)\/resolve-collected$/);
    if (taskResolveCollectedMatch && request.method === 'POST') {
      if (!access.canWrite) { writeAuthError(response, access); return; }
      const taskId = decodeURIComponent(taskResolveCollectedMatch[1]);
      try {
        const body = await readRequestJson(request);
        const store = await getTaskStore();
        const task = await store.get(taskId);
        if (!task) {
          writeJson(response, 404, { error: 'Task not found.' });
          return;
        }
        const isCollectionTask = task.task?.workerType === 'collector'
          || task.task?.taskType === 'collect_search_results';
        if (!isCollectionTask) {
          writeJson(response, 400, { error: 'Only collection tasks can queue resolve tasks for collected listings.' });
          return;
        }
        const events = db.pool
          ? await db.stores.workerEvents.listRunEvents(taskId, { limit: 1000 })
          : listRunEvents(db, taskId, { limit: 1000 });
        const collectedIds = normalizeListingIds(events.map((entry) => entry?.listing_id).filter(Boolean));
        if (!collectedIds.length) {
          writeJson(response, 400, { error: 'No collected listings were recorded for this task.' });
          return;
        }
        const scope = String(body?.scope || 'unresolved').trim().toLowerCase();
        const capLimit = Math.min(Math.max(1, Number(body?.limit) || RESOLVE_BATCH_MAX), RESOLVE_BATCH_MAX);
        const force = body?.force === true || scope === 'force';
        const targetIds = (scope === 'unresolved'
          ? await getBacklogListingIdsByIdsAsync(db, collectedIds)
          : collectedIds).slice(0, capLimit);
        if (!targetIds.length) {
          writeJson(response, 200, {
            groupId: '',
            groupLabel: '',
            tasks: [],
            skipped: [],
            listingCount: 0,
            totalCollected: collectedIds.length,
            message: `All ${collectedIds.length} collected listings are already resolved.`,
          });
          return;
        }
        const refPart = task.ref || taskId.slice(0, 8);
        const rawLabel = task.label || task.task?.payload?.query || task.task?.strategy || 'collect';
        const groupLabel = String(body?.groupLabel || `From ${refPart} · ${rawLabel}`).slice(0, 120);
        const result = await submitResolveTasks(targetIds, { force, batch: groupLabel, groupLabel });
        writeJson(response, 202, { ...result, totalCollected: collectedIds.length });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/listings/media' && request.method === 'GET') {
      const listingId = String(requestUrl.searchParams.get('listingId') || '').trim();
      if (!listingId) {
        writeJson(response, 400, { error: 'listingId is required' });
        return;
      }
      const rows = await listListingMediaAsync(db, listingId);
      writeJson(response, 200, { items: listingPanePhotos(rows) });
      return;
    }

    if (requestUrl.pathname === '/api/listings/resolver-status' && request.method === 'GET') {
      if (access.canWrite) {
        await refreshResolveQueueRunStatusesAsync(db);
      }
      const listingIds = [
        ...requestUrl.searchParams.getAll('listingId'),
        ...String(requestUrl.searchParams.get('listingIds') || '').split(','),
      ];
      writeJson(response, 200, {
        items: await listListingResolverAssignmentsAsync(db, normalizeListingIds(listingIds)),
      });
      return;
    }

    // a listing's recent activity for Item Detail: what happened, when, and why it failed
    const listingEventsMatch = requestUrl.pathname.match(/^\/api\/listings\/([^/]+)\/events$/);
    if (listingEventsMatch && request.method === 'GET') {
      const listingId = decodeURIComponent(listingEventsMatch[1]).trim();
      const limit = normalizeBoundedInteger(requestUrl.searchParams.get('limit'), 15, 1, 200);
      const [listingEvents, queueEvents] = await Promise.all([
        isPostgresRuntimeDb(db)
          ? db.stores.workerEvents.getListingEvents(listingId, { limit })
          : getListingEvents(db, listingId, { limit }),
        listResolveQueueEventsAsync(db, { listingId, limit }),
      ]);
      const events = await listingTimeline({
        listingEvents,
        queueEvents,
        taskSummaries: async (ids) => (await getTaskStore()).summaries(ids),
        limit,
      });
      writeJson(response, 200, {
        listingId,
        events,
        // a full page means there may be older events behind it
        more: listingEvents.length >= limit || queueEvents.length >= limit,
      });
      return;
    }

    // the seller's full description from the resolved detail page, without the rest of
    // detail_json (older rows carry the whole page HTML there)
    const listingDescriptionMatch = requestUrl.pathname.match(/^\/api\/listings\/([^/]+)\/description$/);
    if (listingDescriptionMatch && request.method === 'GET') {
      const listingId = decodeURIComponent(listingDescriptionMatch[1]).trim();
      const result = isPostgresRuntimeDb(db)
        ? await db.stores.listings.getHomepageListingDescription(listingId)
        : getHomepageListingDescription(db, listingId);
      if (!result) {
        writeJson(response, 404, { error: `Listing ${listingId} not found.` });
        return;
      }
      writeJson(response, 200, result);
      return;
    }

    const singleListingMatch = requestUrl.pathname.match(/^\/api\/listings\/([^/]+)$/);
    if (singleListingMatch && request.method === 'GET') {
      const listingId = decodeURIComponent(singleListingMatch[1]).trim();
      // the same price and currency the listings query gives, so the page labels it alike
      const row = isPostgresRuntimeDb(db)
        ? (await db.pool.query(`SELECT *, ${POSTGRES_PRICE.amount} AS numeric_price, ${POSTGRES_PRICE.currency} AS price_currency FROM homepage_listings WHERE listing_id = $1 LIMIT 1`, [listingId])).rows[0] || null
        : db.prepare(`SELECT *, ${SQLITE_PRICE.amount} AS numeric_price, ${SQLITE_PRICE.currency} AS price_currency FROM homepage_listings WHERE listing_id = ? LIMIT 1`).get(listingId) || null;
      if (!row) {
        writeJson(response, 404, { error: `Listing ${listingId} not found.` });
        return;
      }
      writeJson(response, 200, { item: enrichRowPaths(row) });
      return;
    }

    if (requestUrl.pathname === '/api/resolve-queue' && request.method === 'GET') {
      if (access.canWrite) {
        await refreshResolveQueueRunStatusesAsync(db);
      }
      writeJson(response, 200, {
        items: await listResolveQueueItemsAsync(db),
        counts: await getResolveQueueCountsAsync(db),
        events: await listResolveQueueEventsAsync(db, { limit: 30 }),
      });
      return;
    }

    if (requestUrl.pathname === '/api/resolve-queue' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        // "Add to queue" hands the listings straight to the workers: one resolve task each
        const result = await submitResolveTasks(normalizeListingIds(body.listingIds || body.listingId), {
          force: body.force === true,
          batch: String(body.batch || 'Resolve queue').slice(0, 80),
        });
        writeJson(response, 201, {
          ...result,
          addedCount: result.tasks.length,
          items: await listResolveQueueItemsAsync(db),
          counts: await getResolveQueueCountsAsync(db),
          events: await listResolveQueueEventsAsync(db, { limit: 30 }),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/resolve-queue' && request.method === 'DELETE') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const result = await clearResolveQueueItemsAsync(db, normalizeListingIds(body.listingIds || body.listingId), {
          actor: 'viewer',
        });
        writeJson(response, 200, {
          ...result,
          events: await listResolveQueueEventsAsync(db, { limit: 30 }),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/resolve-queue/run' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        await readRequestJson(request);
        // the queued listings become resolve tasks for the workers, and leave the queue
        const queued = await listResolveQueueItemsAsync(db, { statuses: ['queued'], limit: RESOLVE_BATCH_MAX });
        const ids = queued.map((item) => item.listing_id).filter(Boolean);
        if (!ids.length) throw Object.assign(new Error('Resolve queue is empty'), { statusCode: 400 });
        const result = await submitResolveTasks(ids, { force: true, batch: 'Resolve queue' });
        await clearResolveQueueItemsAsync(db, ids, { actor: 'system' });
        writeJson(response, 202, {
          ...result,
          queue: {
            items: await listResolveQueueItemsAsync(db),
            counts: await getResolveQueueCountsAsync(db),
            events: await listResolveQueueEventsAsync(db, { limit: 30 }),
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history-match-queue' && request.method === 'GET') {
      const status = requestUrl.searchParams.get('status') || 'queued';
      const limit = Number.parseInt(requestUrl.searchParams.get('limit') || '200', 10);
      const offset = Number.parseInt(requestUrl.searchParams.get('offset') || '0', 10);
      const listingId = requestUrl.searchParams.get('listingId') || '';
      const documentId = requestUrl.searchParams.get('documentId') || '';
      const recordId = requestUrl.searchParams.get('recordId') || '';
      const resolvedOnly = ['1', 'true', 'yes', 'resolved'].includes(String(requestUrl.searchParams.get('resolved') || '').toLowerCase());
      const filters = { status, listingId, documentId, recordId, resolvedOnly };
      writeJson(response, 200, {
        status,
        total: await countPurchaseHistoryMatchQueueAsync(db, filters),
        limit,
        offset,
        items: (await listPurchaseHistoryMatchQueueAsync(db, { ...filters, limit, offset })).map(enrichMatchQueueItemPaths),
      });
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history-match-queue/matches' && request.method === 'GET') {
      const limit = Number.parseInt(requestUrl.searchParams.get('limit') || '8', 10);
      const statuses = (requestUrl.searchParams.get('statuses') || 'queued')
        .split(',')
        .map((status) => status.trim())
        .filter(Boolean);
      const resolvedOnly = ['1', 'true', 'yes', 'resolved'].includes(String(requestUrl.searchParams.get('resolved') || '').toLowerCase());
      writeJson(response, 200, {
        statuses,
        resolvedOnly,
        total: await countPurchaseHistoryMatchQueueAsync(db, { status: statuses.length === 1 ? statuses[0] : 'queued', resolvedOnly }),
        limit,
        items: (await listRandomPurchaseHistoryMatchesAsync(db, { statuses, limit, resolvedOnly })).map(enrichMatchQueueItemPaths),
      });
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history-match-queue/action' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const status = String(body.action || body.status || '').trim().toLowerCase() === 'save'
          ? 'saved'
          : String(body.action || body.status || '').trim().toLowerCase() === 'reject'
            ? 'dismissed'
            : String(body.status || body.action || '').trim().toLowerCase();
        const reason = [
          body.reason,
          body.customReason,
        ].filter(Boolean).join(': ');
        await updatePurchaseHistoryMatchQueueStatusAsync(db, {
          documentId: body.documentId || body.document_id,
          recordId: body.recordId || body.record_id,
          listingId: body.listingId || body.listing_id,
          status,
        }, {
          reason,
          customReason: body.customReason || '',
          actor: 'viewer',
        });
        const responseStatus = requestUrl.searchParams.get('status') || 'queued';
        const limit = Number.parseInt(requestUrl.searchParams.get('limit') || '200', 10);
        const offset = Number.parseInt(requestUrl.searchParams.get('offset') || '0', 10);
        writeJson(response, 200, {
          ok: true,
          status: responseStatus,
          total: await countPurchaseHistoryMatchQueueAsync(db, { status: responseStatus }),
          limit,
          offset,
          items: (await listPurchaseHistoryMatchQueueAsync(db, { status: responseStatus, limit, offset })).map(enrichMatchQueueItemPaths),
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/purchase-history-match-queue/scan' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      const result = await scanPurchaseHistoryListingMatchesAsync(db, {
        limit: HISTORY_MATCH_SCAN_BATCH_SIZE,
        actor: 'history-watch-manual',
      });
      writeJson(response, 200, {
        ...result,
        total: await countPurchaseHistoryMatchQueueAsync(db, { status: 'queued' }),
        items: (await listPurchaseHistoryMatchQueueAsync(db, { status: 'queued', limit: 200 })).map(enrichMatchQueueItemPaths),
      });
      return;
    }

    if (requestUrl.pathname === '/api/workflows/config' && request.method === 'GET') {
      writeJson(response, 200, {
        workflows: buildWorkflowDefinitions({ port: options.port }),
      });
      return;
    }

    if (requestUrl.pathname === '/api/workflows' && request.method === 'GET') {
      const sectionStartedAt = process.hrtime.bigint();
      const reconcile = requestUrl.searchParams.get('reconcile') === '1';
      const includeStats = requestUrl.searchParams.get('stats') !== '0';
      const includeConfig = requestUrl.searchParams.get('config') !== '0';
      const includeRemoteWorkers = requestUrl.searchParams.get('remoteWorkers') !== '0';
      if (access.canWrite && reconcile) {
        await refreshResolveQueueRunStatusesAsync(db);
      }
      const payload = {
        processes: isPostgresRuntimeDb(db)
          ? await listWorkflowRunsForUiAsync(db, { includeStats })
          : access.canWrite
            ? listManagedProcesses(db, { reconcile, includeStats })
            : publicWorkflowRunRecords(db, listWorkflowRuns(db, { limit: 50 }), { includeStats }),
        remoteWorkers: includeRemoteWorkers ? await attachTaskHosts(await listRemoteWorkersForUiAsync(db)) : undefined,
      };
      if (includeConfig) {
        payload.workflows = buildWorkflowDefinitions({ port: options.port });
      }
      logSlowSection('api_workflows_build', sectionStartedAt, { reconcile, includeStats, includeConfig });
      writeJson(response, 200, payload);
      return;
    }

    if (await workersUiApi(request, response, requestUrl, access)) {
      return;
    }

    if (requestUrl.pathname === '/api/workflows/reconcile' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      writeJson(response, 200, {
        processes: reconcileWorkflowRuns(db),
      });
      return;
    }

    if (requestUrl.pathname === '/api/workflows/profiles' && request.method === 'GET') {
      if (!requireReadAccess(response, access)) {
        return;
      }
      const workflowId = requestUrl.searchParams.get('workflowId') || '';
      writeJson(response, 200, {
        profiles: await listWorkerParameterProfilesAsync(db, { workflowId }),
      });
      return;
    }

    if (requestUrl.pathname === '/api/workflows/profiles' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const workflow = WORKFLOWS[body.workflowId || body.workflow_id];
        if (!workflow) {
          const error = new Error(`Unknown workflow: ${body.workflowId || body.workflow_id || ''}`);
          error.statusCode = 400;
          throw error;
        }
        const args = Array.isArray(body.args)
          ? validateWorkflowArgs(workflow, body.args)
          : validateWorkflowArgs(workflow, buildDefaultArgsFromFields(fieldsForWorkflow(workflow)));
        const profile = await upsertWorkerParameterProfileAsync(db, {
          profileId: body.profileId || body.profile_id,
          workflowId: body.workflowId || body.workflow_id,
          workerType: workflow.workerType || '',
          label: body.label || body.name,
          params: body.params || {},
          args,
        });
        writeJson(response, 200, { profile });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    const workerProfileMatch = requestUrl.pathname.match(/^\/api\/workflows\/profiles\/([^/]+)$/);
    if (workerProfileMatch && request.method === 'DELETE') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      const profileId = decodeURIComponent(workerProfileMatch[1]);
      const deleted = await deleteWorkerParameterProfileAsync(db, profileId);
      if (!deleted) {
        writeJson(response, 404, { error: `Unknown worker parameter profile: ${profileId}` });
        return;
      }
      writeJson(response, 200, { deleted });
      return;
    }

    const workerLiveMatch = requestUrl.pathname.match(/^\/api\/workflows\/([^/]+)\/live$/);
    if (workerLiveMatch && request.method === 'GET') {
      const workerId = decodeURIComponent(workerLiveMatch[1]);
      const shouldReconcile = requestUrl.searchParams.get('reconcile') === '1';
      const includeStats = requestUrl.searchParams.get('stats') === '1'
        || requestUrl.searchParams.get('fastStats') === '1';
      const run = access.canWrite && shouldReconcile
        ? reconcileWorkflowRunById(db, workerId)
        : getWorkflowRunLive(db, workerId);
      if (!run) {
        writeJson(response, 404, { error: `Unknown workflow run: ${workerId}` });
        return;
      }
      const screenshotLimit = Number.parseInt(requestUrl.searchParams.get('screenshots') || '24', 10);
      const processRecord = publicWorkflowRunLiveRecord(run);
      if (includeStats) {
        const stats = getWorkerAuditEventStats(db, workerId, { cacheOnly: true });
        processRecord.runtimeStats = runtimeStatsFromEventStats(stats, {});
        processRecord.eventStats = {
          total: stats.total,
          listingTotal: stats.listingTotal,
          workflow: stats.workflow,
          done: stats.done,
          skipped: stats.skipped,
          error: stats.error,
          started: stats.started,
          collector: stats.collector,
          workerIds: stats.workerIds,
          source: stats.source,
        };
      }
      processRecord.screenshots = listWorkerScreenshots(workerId, {
        limit: Number.isFinite(screenshotLimit) ? Math.max(1, Math.min(screenshotLimit, 48)) : 24,
      });
      writeJson(response, 200, {
        process: processRecord,
      });
      return;
    }

    const workerDetailMatch = requestUrl.pathname.match(/^\/api\/workflows\/([^/]+)$/);
    if (workerDetailMatch && request.method === 'GET') {
      const workerId = decodeURIComponent(workerDetailMatch[1]);
      const run = getWorkflowRun(db, workerId);
      if (!run) {
        writeJson(response, 404, { error: `Unknown workflow run: ${workerId}` });
        return;
      }
      const includeStats = requestUrl.searchParams.get('stats') !== '0';
      const processRecord = includeStats
        ? publicWorkflowRunRecordWithStats(db, run, {
          includeLogs: true,
          includeLatestEvents: true,
        })
        : publicWorkflowRunRecord(run, { includeLogs: true });
      processRecord.screenshots = listWorkerScreenshots(workerId);
      writeJson(response, 200, {
        process: processRecord,
      });
      return;
    }

    const workerStatsMatch = requestUrl.pathname.match(/^\/api\/workflows\/([^/]+)\/stats$/);
    if (workerStatsMatch && request.method === 'GET') {
      const workerId = decodeURIComponent(workerStatsMatch[1]);
      const cacheOnly = requestUrl.searchParams.get('cache') === '1'
        || requestUrl.searchParams.get('fast') === '1';
      const workerIds = cacheOnly ? [workerId] : resolveWorkerEventIdsForRun(db, workerId);
      const stats = cacheOnly
        ? getWorkerAuditEventStats(db, workerId, { cacheOnly: true })
        : getWorkerAuditEventStats(db, workerId, { workerIds });
      writeJson(response, 200, {
        workerId,
        stats: {
          ...stats,
          latestEvent: enrichEventPaths(stats.latestEvent),
          latestPreviewEvent: enrichEventPaths(stats.latestPreviewEvent),
        },
      });
      return;
    }

    const workerEventsMatch = requestUrl.pathname.match(/^\/api\/workflows\/([^/]+)\/events$/);
    if (workerEventsMatch && request.method === 'GET') {
      const workerId = decodeURIComponent(workerEventsMatch[1]);
      const category = requestUrl.searchParams.get('category') || 'all';
      const eventType = requestUrl.searchParams.get('eventType') || '';
      const limit = Number.parseInt(requestUrl.searchParams.get('limit') || '50', 10);
      const workerIds = resolveWorkerEventIdsForRun(db, workerId);
      writeJson(response, 200, {
        workerId,
        category,
        eventType,
        workerIds,
        events: listWorkerAuditEvents(db, workerId, { category, eventType, limit, workerIds }).map(enrichEventPaths),
      });
      return;
    }

    const workerCommandsMatch = requestUrl.pathname.match(/^\/api\/workflows\/([^/]+)\/commands$/);
    if (workerCommandsMatch && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const workerId = decodeURIComponent(workerCommandsMatch[1]);
        const run = getWorkflowRun(db, workerId);
        if (!run) {
          writeJson(response, 404, { error: `Unknown workflow run: ${workerId}` });
          return;
        }
        const body = await readRequestJson(request);
        const command = await appendWorkerCommand(workerId, {
          type: body.type || body.command || body.action,
          payload: body.payload || {},
          actor: 'viewer',
        });
        writeJson(response, 202, {
          ok: true,
          command: {
            commandId: command.commandId,
            commandAt: command.commandAt,
            type: command.type,
            actor: command.actor,
          },
        });
      } catch (error) {
        writeJson(response, error.statusCode || 400, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/workflows/start' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const sectionStartedAt = process.hrtime.bigint();
        const body = await readRequestJson(request);
        const workflow = WORKFLOWS[body.workflowId];
        const executionTarget = String(body.executionTarget || body.target || '').trim().toLowerCase();
        const wantsRemoteExecution = ['remote', 'remote_worker', 'remote-worker'].includes(executionTarget);
        if (workflow && (isRemoteWorkerProvisioningWorkflow(workflow) || wantsRemoteExecution)) {
          const remoteTask = await createRemoteWorkflowTaskCommand(db, body.workflowId, body.args || [], body, remoteWorkerStore);
          logSlowSection('api_workflows_start', sectionStartedAt, { workflowId: body.workflowId || '', remoteTask: true });
          writeJson(response, 202, { remoteTask });
          return;
        }
        // a browser opened by hand in the Live browser view holds its profile; Chromium
        // allows one browser per profile, so the worker would fail to launch
        const argList = Array.isArray(body.args) ? body.args : [];
        const dirIndex = argList.indexOf('--user-data-dir');
        const workerProfile = dirIndex >= 0 ? path.resolve(String(argList[dirIndex + 1] || '')) : path.resolve('profiles', 'facebook-marketplace');
        const holder = workflow && liveView.operatorSessionForProfile(workerProfile);
        if (holder) {
          writeJson(response, 409, { error: `A browser opened from the Live browser page is using this profile (${holder.id}). Close it there first.` });
          return;
        }
        const started = startManagedWorkflow(db, body.workflowId, body.args);
        logSlowSection('api_workflows_start', sectionStartedAt, { workflowId: body.workflowId || '' });
        writeJson(response, 201, { process: started });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/workflows/restart' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const sectionStartedAt = process.hrtime.bigint();
        const body = await readRequestJson(request);
        const restarted = restartManagedWorkflow(db, body.processId);
        logSlowSection('api_workflows_restart', sectionStartedAt, {
          processId: body.processId || '',
          restartedProcessId: restarted.id || '',
          workflowId: restarted.workflowId || '',
        });
        writeJson(response, 201, { process: restarted });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname === '/api/workflows/stop' && request.method === 'POST') {
      if (!access.canWrite) {
        writeAuthError(response, access);
        return;
      }
      try {
        const body = await readRequestJson(request);
        const stopped = stopManagedWorkflow(db, body.processId);
        writeJson(response, 200, { process: stopped });
      } catch (error) {
        writeJson(response, error.statusCode || 500, { error: error.message });
      }
      return;
    }

    if (requestUrl.pathname.startsWith('/files/')) {
      if (!requireReadAccess(response, access)) {
        return;
      }
      const filePath = resolveFilePathFromRequest(requestUrl.pathname);
      if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        writeJson(response, 404, { error: 'File not found' });
        return;
      }

      const extension = path.extname(filePath).toLowerCase();
      const contentType = extension === '.png'
        ? 'image/png'
        : extension === '.jpg' || extension === '.jpeg'
          ? 'image/jpeg'
          : extension === '.webp'
            ? 'image/webp'
            : extension === '.gif'
              ? 'image/gif'
              : 'text/markdown; charset=utf-8';
      response.writeHead(200, { ...SECURITY_HEADERS, 'content-type': contentType });
      fs.createReadStream(filePath).pipe(response);
      return;
    }

    writeJson(response, 404, { error: 'Not found' });
  };

  // A throw anywhere in the handler above used to become an unhandled promise
  // rejection and take the whole process down - one unported SQLite helper on
  // the PostgreSQL runtime was enough to crash-loop the server. Degrade to a
  // 500 for that one request instead.
  const server = http.createServer((request, response) => {
    Promise.resolve(handleRequest(request, response)).catch((error) => {
      const safePath = String(request.url || '').split('?')[0];
      process.stderr.write(`[${nowIso()}] request_error method=${request.method} path=${safePath} message=${error && error.message}\n`);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      writeJson(response, error && error.statusCode ? error.statusCode : 500, {
        error: error && error.message ? error.message : 'Internal error',
      });
    });
  });

  server.liveView = liveView;
  server.localWorkers = localWorkers;
  serverRef = server;
  server.watchlist = { store: watchlistStore, checks: watchlistChecks };
  server.on('close', () => {
    liveView.close();
    localWorkers.close();
    stopPurchaseHistoryMatchScanner();
    void ebayTaskWorker?.stop().catch(() => {});
    Promise.resolve(remoteWorkerStore.close?.()).catch(() => {});
    Promise.resolve(listingReadStore.close?.()).catch(() => {});
    if (taskStore) {
      taskStore.then((store) => store.close()).catch(() => {}).finally(() => closeMarketplaceHomepageDatabase(db));
    } else {
      closeMarketplaceHomepageDatabase(db);
    }
  });

  return server;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const server = createServer(options);

  server.listen(options.port, options.host, () => {
    const baseUrl = `http://${options.host}:${options.port}`;
    process.stdout.write(`Marketplace homepage browser running at ${baseUrl}\n`);
    process.stdout.write(`Admin URL: ${baseUrl}/?token=${encodeURIComponent(options.adminToken)}\n`);
    process.stdout.write(`Read-only URL: ${baseUrl}/?token=${encodeURIComponent(options.readOnlyToken)}\n`);
    process.stdout.write(`DB: ${path.isAbsolute(options.dbPath) ? options.dbPath : path.join(process.cwd(), options.dbPath)}\n`);
  });

  // Live view: resume any worker paused for an operator and end open streams first;
  // otherwise a frozen worker would outlive the server and streams would hold close() open.
  const shutdown = () => {
    server.liveView?.close();
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('exit', () => server.liveView?.close());
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = {
  projectTaskFailure,
  projectTaskResults,
  parseArgs,
  normalizeWorkflowArgs,
  argsWithoutManagedWorkerId,
  validateWorkflowStartArgs,
  buildDefaultArgsFromFields,
  fieldsForWorkflow,
  workflowConcurrencyLimit,
  workflowConcurrencyScope,
  workflowLifecycleEventForStatus,
  insertWorkflowRunWithLifecycleEvent,
  updateWorkflowRunWithLifecycleEvent,
  isBrowserWorkerType,
  isExclusiveBrowserWorkerType,
  normalizeListingReadStoreMode,
  listingReadStoreModeForOptions,
  createSqliteListingReadStore,
  createListingReadStore,
  createServer,
};
