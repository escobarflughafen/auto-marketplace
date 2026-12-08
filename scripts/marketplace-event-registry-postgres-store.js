function normalizeKeyword(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function integerValue(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const EVENT_REGISTRY_SOURCES = ['inventory', 'listing', 'resolve', 'recommendation', 'workflow', 'server'];
const EVENT_REGISTRY_DEFAULT_LIMIT = 100;
const EVENT_REGISTRY_MAX_LIMIT = 500;
const EVENT_REGISTRY_ALL_SOURCE_WINDOW = 2500;

function normalizeEventRegistrySource(source) {
  const normalized = normalizeKeyword(source || 'all').toLowerCase();
  if (normalized === 'all') return 'all';
  return EVENT_REGISTRY_SOURCES.includes(normalized) ? normalized : 'all';
}

function normalizeEventRegistryLimit(limit) {
  const value = Number.parseInt(limit, 10);
  return Number.isFinite(value)
    ? Math.max(1, Math.min(value, EVENT_REGISTRY_MAX_LIMIT))
    : EVENT_REGISTRY_DEFAULT_LIMIT;
}

function normalizeEventRegistryOffset(offset) {
  const value = Number.parseInt(offset, 10);
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function normalizeEventRegistryRow(row) {
  if (!row) return null;
  return {
    source: row.source,
    event_id: row.event_id,
    event_type: row.event_type,
    event_at: row.event_at,
    status: row.status || '',
    subject_id: row.subject_id || '',
    title: row.title || '',
    data: parseJsonObject(row.data_json),
  };
}

function requirePgPool() {
  try {
    return require('pg').Pool;
  } catch (error) {
    const wrapped = new Error('PostgreSQL event registry store requires the pg package or an injected pool.');
    wrapped.cause = error;
    wrapped.code = 'missing_pg_dependency';
    throw wrapped;
  }
}

function createPoolFromOptions(options = {}) {
  if (options.pool) return options.pool;
  const connectionString = options.connectionString
    || process.env.MARKETPLACE_EVENT_REGISTRY_POSTGRES_URL
    || process.env.MARKETPLACE_POSTGRES_URL
    || process.env.DATABASE_URL
    || '';
  if (!connectionString) {
    const error = new Error('Missing PostgreSQL connection string. Set MARKETPLACE_EVENT_REGISTRY_POSTGRES_URL, MARKETPLACE_POSTGRES_URL, or pass connectionString.');
    error.code = 'missing_postgres_connection_string';
    throw error;
  }
  const Pool = requirePgPool();
  return new Pool({ connectionString });
}

async function queryRows(pool, sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows || [];
}

async function queryOne(pool, sql, params = []) {
  const rows = await queryRows(pool, sql, params);
  return rows[0] || null;
}

function sourceSelectSql(source) {
  switch (source) {
    case 'inventory':
      return `
        SELECT
          'inventory' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          COALESCE(rows.outcome, '') AS status,
          events.record_id AS subject_id,
          COALESCE(NULLIF(rows.title, ''), events.record_id) AS title,
          events.data_json::text AS data_json
        FROM purchase_history_events events
        LEFT JOIN purchase_history_rows rows
          ON rows.document_id = events.document_id
          AND rows.record_id = events.record_id
      `;
    case 'listing':
      return `
        SELECT
          'listing' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          events.status,
          events.listing_id AS subject_id,
          COALESCE(NULLIF(listings.detail_title, ''), NULLIF(listings.card_title, ''), events.listing_id) AS title,
          (COALESCE(NULLIF(events.content_json::text, ''), '{}')::jsonb || jsonb_build_object(
            'workflow_run_id', events.workflow_run_id,
            'worker_id', events.worker_id,
            'attempt', events.attempt,
            'error', events.error
          ))::text AS data_json
        FROM listing_events events
        LEFT JOIN homepage_listings listings
          ON listings.listing_id = events.listing_id
      `;
    case 'resolve':
      return `
        SELECT
          'resolve' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          events.status,
          events.listing_id AS subject_id,
          COALESCE(NULLIF(listings.detail_title, ''), NULLIF(listings.card_title, ''), events.listing_id) AS title,
          (COALESCE(NULLIF(events.content_json::text, ''), '{}')::jsonb || jsonb_build_object(
            'workflow_run_id', events.workflow_run_id,
            'actor', events.actor,
            'error', events.error
          ))::text AS data_json
        FROM resolve_queue_events events
        LEFT JOIN homepage_listings listings
          ON listings.listing_id = events.listing_id
      `;
    case 'recommendation':
      return `
        SELECT
          'recommendation' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          queue.status,
          events.listing_id AS subject_id,
          COALESCE(NULLIF(listings.detail_title, ''), NULLIF(listings.card_title, ''), rows.title, events.listing_id) AS title,
          (COALESCE(NULLIF(events.content_json::text, ''), '{}')::jsonb || jsonb_build_object(
            'document_id', events.document_id,
            'record_id', events.record_id,
            'listing_id', events.listing_id,
            'actor', events.actor,
            'reason', events.reason
          ))::text AS data_json
        FROM purchase_history_match_events events
        LEFT JOIN purchase_history_match_queue queue
          ON queue.document_id = events.document_id
          AND queue.record_id = events.record_id
          AND queue.listing_id = events.listing_id
        LEFT JOIN purchase_history_rows rows
          ON rows.document_id = events.document_id
          AND rows.record_id = events.record_id
        LEFT JOIN homepage_listings listings
          ON listings.listing_id = events.listing_id
      `;
    case 'workflow':
      return `
        SELECT
          'workflow' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          events.status,
          events.workflow_run_id AS subject_id,
          COALESCE(NULLIF(runs.label, ''), events.workflow_run_id) AS title,
          events.content_json::text AS data_json
        FROM workflow_events events
        LEFT JOIN workflow_runs runs
          ON runs.run_id = events.workflow_run_id
      `;
    case 'server':
      // the server's own failures (HTTP 5xx), recorded under the run ID 'server'
      return `
        SELECT
          'server' AS source,
          events.event_id,
          events.event_type,
          events.event_at,
          events.status,
          COALESCE(events.content_json::jsonb ->> 'path', '') AS subject_id,
          events.error AS title,
          events.content_json::text AS data_json
        FROM workflow_events events
      `;
    default:
      return '';
  }
}

// What each source can be filtered on. subject is what the audit log shows as the
// subject (a listing, an inventory record, a run); run is the task or workflow run.
const SOURCE_FILTERS = {
  inventory: { table: 'purchase_history_events', subject: 'events.record_id', run: null, order: 'events.event_at DESC, events.created_at DESC' },
  listing: { table: 'listing_events', subject: 'events.listing_id', run: 'events.workflow_run_id' },
  resolve: { table: 'resolve_queue_events', subject: 'events.listing_id', run: 'events.workflow_run_id' },
  recommendation: { table: 'purchase_history_match_events', subject: 'events.listing_id', run: null },
  workflow: { table: 'workflow_events', subject: 'events.workflow_run_id', run: 'events.workflow_run_id', base: "events.workflow_run_id <> 'server'" },
  server: { table: 'workflow_events', subject: "COALESCE(events.content_json::jsonb ->> 'path', '')", run: null, base: "events.workflow_run_id = 'server'" },
};

function normalizeEventRegistryFilters(options = {}) {
  const text = (value) => normalizeKeyword(value).slice(0, 300);
  return {
    eventId: text(options.eventId),
    subject: text(options.subject),
    eventType: text(options.eventType),
    taskId: text(options.taskId),
  };
}

// -> { where, params } for a source, or null when the source cannot match the filters
// (a task filter on a source without runs); placeholders start after `offset` params
function sourceWhere(source, filters, offset = 0) {
  const spec = SOURCE_FILTERS[source];
  if (!spec) return null;
  const clauses = spec.base ? [spec.base] : [];
  const params = [];
  const add = (sql, value) => { params.push(value); clauses.push(`${sql} = $${offset + params.length}`); };
  if (filters.eventId) add('events.event_id', filters.eventId);
  if (filters.subject) add(spec.subject, filters.subject);
  if (filters.eventType) add('events.event_type', filters.eventType);
  if (filters.taskId) {
    if (!spec.run) return null;
    add(spec.run, filters.taskId);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function sortRegistryRowsDesc(rows = []) {
  return [...rows].sort((left, right) => (
    String(right.event_at || '').localeCompare(String(left.event_at || ''))
    || String(right.event_id || '').localeCompare(String(left.event_id || ''))
  ));
}

function createMarketplaceEventRegistryPostgresStore(options = {}) {
  const pool = createPoolFromOptions(options);

  return {
    dialect: 'postgres',
    pool,

    async listEventRegistrySourceRows(source, options = {}) {
      const normalizedSource = normalizeEventRegistrySource(source);
      if (normalizedSource === 'all') return [];
      const limit = normalizeEventRegistryLimit(options.limit);
      const offset = normalizeEventRegistryOffset(options.offset);
      const filter = sourceWhere(normalizedSource, normalizeEventRegistryFilters(options), 2);
      if (!filter) return [];
      const order = SOURCE_FILTERS[normalizedSource].order || 'events.event_at DESC';
      return queryRows(pool, `${sourceSelectSql(normalizedSource)}
        ${filter.where}
        ORDER BY ${order}
        LIMIT $1
        OFFSET $2`, [limit, offset, ...filter.params]);
    },

    // filters: eventId, subject (a listing ID, record ID or run ID), eventType, taskId
    async listEventRegistry(options = {}) {
      const source = normalizeEventRegistrySource(options.source);
      const limit = normalizeEventRegistryLimit(options.limit);
      const offset = normalizeEventRegistryOffset(options.offset);
      const filters = normalizeEventRegistryFilters(options);
      if (source !== 'all') {
        const rows = await this.listEventRegistrySourceRows(source, { limit, offset, ...filters });
        return rows.map(normalizeEventRegistryRow);
      }

      const perSourceLimit = Math.min(EVENT_REGISTRY_ALL_SOURCE_WINDOW, offset + limit);
      const rowGroups = await Promise.all(EVENT_REGISTRY_SOURCES.map((eventSource) => (
        this.listEventRegistrySourceRows(eventSource, { limit: perSourceLimit, offset: 0, ...filters })
      )));
      return sortRegistryRowsDesc(rowGroups.flat())
        .slice(offset, offset + limit)
        .map(normalizeEventRegistryRow);
    },

    // one event, in full, for its own page -> the event or null
    async getEventRegistryEvent(source, eventId) {
      const normalizedSource = normalizeEventRegistrySource(source);
      if (normalizedSource === 'all' || !normalizeKeyword(eventId)) return null;
      const [row] = await this.listEventRegistrySourceRows(normalizedSource, { limit: 1, eventId });
      return normalizeEventRegistryRow(row);
    },

    async countEventRegistry(options = {}) {
      const source = normalizeEventRegistrySource(options.source);
      const filters = normalizeEventRegistryFilters(options);
      const countSource = async (eventSource) => {
        const filter = sourceWhere(eventSource, filters);
        if (!filter) return 0;
        const row = await queryOne(pool, `SELECT COUNT(*)::BIGINT AS total FROM ${SOURCE_FILTERS[eventSource].table} events ${filter.where}`, filter.params);
        return integerValue(row?.total, 0);
      };
      if (source !== 'all') return countSource(source);
      const counts = await Promise.all(EVENT_REGISTRY_SOURCES.map(countSource));
      return counts.reduce((total, count) => total + count, 0);
    },

    async close() {
      if (typeof pool.end === 'function') await pool.end();
    },
  };
}

module.exports = {
  createMarketplaceEventRegistryPostgresStore,
  normalizeEventRegistryRow,
  normalizeEventRegistrySource,
  normalizeEventRegistryLimit,
  normalizeEventRegistryOffset,
  normalizeEventRegistryFilters,
  EVENT_REGISTRY_SOURCES,
};
