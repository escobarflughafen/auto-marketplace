'use strict';

const { randomUUID } = require('node:crypto');
const { classifyErrorCode } = require('./marketplace-error-codes');

// The server's own failures: every response with a 5xx status becomes a server_error
// event (workflow_events, run ID 'server', shown as "Server errors" in the audit log).
// A failing route polled every few seconds must not flood the table, so the same route,
// status and message are written at most once per window, with how many times they
// happened since the last write. Only the path is kept: query strings can carry tokens.

const SERVER_RUN_ID = 'server';
const DEFAULT_WINDOW_MS = 60_000;
const MAX_TRACKED = 500;

// /api/listings/123456/description -> /api/listings/:id/description
function routeKey(pathname) {
  return String(pathname || '/').split('/').map((segment) => (
    /^\d{4,}$/.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment) || segment.includes(':') || segment.includes('%3A')
      ? ':id' : segment
  )).join('/');
}

function createServerErrorRecorder({ write, now = Date.now, windowMs = DEFAULT_WINDOW_MS, log = () => {} } = {}) {
  if (typeof write !== 'function') throw new Error('createServerErrorRecorder requires write(event)');
  const seen = new Map();

  function buildEvent({ method, path, route, status, message, occurrences }) {
    const eventAt = new Date(now()).toISOString();
    const code = classifyErrorCode(message);
    return {
      eventId: `server:${eventAt}:${randomUUID().slice(0, 8)}`,
      workflowRunId: SERVER_RUN_ID,
      eventType: 'server_error',
      eventAt,
      status: String(status),
      content: {
        method,
        path,
        route,
        status,
        message,
        errorCode: code && code !== 'unknown' ? code : 'server_error',
        occurrences,
      },
      error: message,
    };
  }

  // -> the event written, or null when it was folded into an earlier one
  async function record({ method = 'GET', path = '/', status = 500, message = '' } = {}) {
    if (!(Number(status) >= 500)) return null;
    const cleanPath = String(path || '/').split('?')[0].slice(0, 300);
    const route = routeKey(cleanPath);
    const text = String(message || `HTTP ${status}`).replace(/\s+/g, ' ').trim().slice(0, 1000);
    const key = `${method} ${route} ${status} ${text.slice(0, 200)}`;
    const at = now();
    const entry = seen.get(key);
    if (entry && at - entry.writtenAt < windowMs) {
      entry.suppressed += 1;
      return null;
    }
    const occurrences = (entry?.suppressed || 0) + 1;
    seen.delete(key);
    seen.set(key, { writtenAt: at, suppressed: 0 });
    if (seen.size > MAX_TRACKED) seen.delete(seen.keys().next().value);
    const event = buildEvent({ method, path: cleanPath, route, status: Number(status), message: text, occurrences });
    try {
      await write(event);
    } catch (error) {
      log(`server_error_record_failed message=${error?.message || error}`);
    }
    return event;
  }

  return { record };
}

module.exports = {
  SERVER_RUN_ID,
  createServerErrorRecorder,
  routeKey,
};
