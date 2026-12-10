// A listing's timeline in Item Detail: what happened to it, newest first, and why.
// Each line names the task behind it — the kind of task, its query and, for a Facebook
// explore round, whether that query was a seed or a random walk — so a sighting says
// how the listing was found, and a failed resolve says which worker hit what.

import { AUDIT_SOURCE_OF_ACTIVITY, auditRouteHash } from './audit-route.js?v=audit-links-20261208';

export const TIMELINE_LABELS = {
  listing_observed: 'Seen by a collector',
  detail_capture_started: 'Resolve started',
  detail_capture_succeeded: 'Resolved',
  detail_capture_bypassed: 'Resolved (no longer available)',
  detail_capture_failed: 'Resolve failed',
  detail_capture_interrupted: 'Resolve interrupted',
  listing_unavailable: 'Unavailable',
  content_changed: 'Details changed',
  availability_audit_corrected: 'Availability corrected',
  backlog_listing_metadata_indexed: 'Indexed',
  resolve_queue_added: 'Queued for resolve',
  resolve_queue_requeued: 'Requeued for resolve',
  resolve_queue_cleared: 'Removed from the resolve queue',
  recommendation_dismissed: 'Recommendation dismissed',
};

export const TIMELINE_ERROR_LABELS = {
  server_error: 'Server error', signed_out: 'Signed out', login_wall: 'Login page shown',
  blocked: 'Blocked or verification', listing_unavailable: 'Listing unavailable', detail_inaccessible: 'Listing not shown', no_results: 'No results',
  timeout: 'Timed out', network: 'Network error', browser_closed: 'Browser closed or crashed',
  lease_expired: 'Lease expired', worker_restarted: 'Worker restarted', profile_busy: 'Browser profile busy',
  cancelled: 'Cancelled',
};

const STRATEGY_LABELS = {
  facebook_search: 'Facebook search',
  facebook_explore: 'Facebook explore',
  facebook_homepage: 'Facebook homepage',
  facebook_detail: 'Facebook resolve',
  goofish_search: 'Goofish search',
  goofish_detail: 'Goofish resolve',
  resolve_query: 'Resolve query',
};

const QUERY_SOURCE_LABELS = {
  seed: 'seed',
  seed_round_robin: 'seed',
  round_random_walk: 'random walk',
  round_random_walk_bag_fallback: 'random walk (from the title bag)',
};

const FAILED_TYPES = new Set(['detail_capture_failed', 'detail_capture_interrupted']);

// the task (or, without one, the strategy) a line came from, in words
export function taskContext(event) {
  const task = event.task || null;
  const strategy = task?.strategy || event.details?.strategy || '';
  const parts = [];
  if (strategy) parts.push(STRATEGY_LABELS[strategy] || strategy);
  if (task?.query && strategy !== 'facebook_detail' && strategy !== 'goofish_detail') {
    const source = QUERY_SOURCE_LABELS[task.querySource] || '';
    parts.push(`${source ? `${source} ` : ''}“${task.query}”`);
  }
  if (task?.roundNumber) parts.push(`round ${task.roundNumber}`);
  if (task?.ref) parts.push(task.ref);
  return parts;
}

// Sightings in a row by the same kind of task fold into one line, keeping the queries
// that found it, the workers, the best rank and the prices seen.
export function foldTimeline(events = []) {
  const lines = [];
  for (const event of events) {
    const previous = lines[lines.length - 1];
    const strategy = event.task?.strategy || event.details?.strategy || '';
    if (previous && event.eventType === 'listing_observed' && previous.eventType === 'listing_observed'
      && previous.strategy === strategy) {
      previous.count += 1;
      previous.firstAt = event.eventAt;
      previous.sawNew ||= event.outcome === 'new';
      previous.events.push(event);
      continue;
    }
    lines.push({ ...event, strategy, count: 1, firstAt: event.eventAt, sawNew: event.outcome === 'new', events: [event] });
  }
  return lines;
}

function distinct(values) {
  return [...new Set(values.filter(Boolean))];
}

// the search that found a sighting: the event's own (an explore cycle runs many searches
// in one task), else the task's query
function sightingQuery(event, { withRound = false } = {}) {
  const query = event.details?.sourceKeyword || event.task?.query || '';
  if (!query) return '';
  const source = QUERY_SOURCE_LABELS[event.details?.querySource || event.task?.querySource] || '';
  const round = withRound && event.details?.round ? ` (search ${event.details.round})` : '';
  return `${source ? `${source} ` : ''}“${query}”${round}`;
}

// -> { label, when, extra[], context[], reason, tone }
export function describeTimelineLine(line, formatDate = (value) => value) {
  const label = TIMELINE_LABELS[line.eventType] || line.eventType;
  const when = line.count > 1
    ? `${formatDate(line.firstAt)} – ${formatDate(line.eventAt)}`
    : formatDate(line.eventAt);
  const extra = [];
  const context = [];
  if (line.eventType === 'listing_observed') {
    if (line.count > 1) extra.push(`${line.count} times`);
    if (line.sawNew) extra.push('includes first sighting');
    const events = line.events || [line];
    const strategy = line.strategy ? (STRATEGY_LABELS[line.strategy] || line.strategy) : '';
    const queries = distinct(events.map((event) => sightingQuery(event, { withRound: events.length === 1 })));
    if (strategy) context.push(strategy);
    if (queries.length) context.push(queries.slice(0, 3).join(', ') + (queries.length > 3 ? ` +${queries.length - 3} more` : ''));
    const ranks = events.map((event) => event.details?.rank).filter((rank) => Number.isInteger(rank));
    if (ranks.length) context.push(`rank ${Math.min(...ranks)}${ranks.length > 1 && Math.max(...ranks) !== Math.min(...ranks) ? `–${Math.max(...ranks)}` : ''}`);
    // newest first: the last price is the oldest
    const prices = distinct(events.map((event) => event.details?.price));
    if (prices.length === 1) context.push(prices[0]);
    if (prices.length > 1) context.push(`price ${prices[prices.length - 1]} → ${prices[0]}`);
    const workers = distinct(events.map((event) => event.workerId));
    if (workers.length) context.push(workers.slice(0, 2).join(', ') + (workers.length > 2 ? ` +${workers.length - 2}` : ''));
  } else {
    context.push(...taskContext(line));
    if (line.details?.price) {
      context.push(line.details.previousPrice && line.details.previousPrice !== line.details.price
        ? `price ${line.details.previousPrice} → ${line.details.price}`
        : line.details.price);
    }
    if (line.workerId) context.push(line.workerId);
    if (line.actor) context.push(`by ${line.actor}`);
    if (line.details?.previousStatus) extra.push(`was ${line.details.previousStatus}`);
  }
  if (FAILED_TYPES.has(line.eventType)) {
    if (line.attempt) extra.push(`attempt ${line.attempt}`);
    if (line.status === 'retrying' || line.willRetry) extra.push('will retry');
  }
  const reason = line.error
    ? [TIMELINE_ERROR_LABELS[line.errorCode], line.error].filter(Boolean).join(' — ')
    : '';
  const tone = FAILED_TYPES.has(line.eventType) ? 'failed' : (line.source === 'resolve_queue' ? 'queue' : '');
  return { label, when, extra, context, reason, tone };
}

// Where a line leads in the audit log: one event opens its details; a folded line (the
// same kind of event, many times) opens the log narrowed to the item and that event type.
// -> { href, text } or null
export function timelineAuditLink(line, listingId = '') {
  const source = AUDIT_SOURCE_OF_ACTIVITY[line.source || 'listing'];
  if (!source) return null;
  if ((line.count || 1) > 1 && listingId) {
    return { href: auditRouteHash({ source, subject: listingId, type: line.eventType }), text: `${line.count} events` };
  }
  return line.eventId ? { href: auditRouteHash({ source, event: line.eventId }), text: 'details' } : null;
}

export function timelineLineHtml(line, { escapeHtml, formatDate, listingId = '' }) {
  const { label, when, extra, context, reason, tone } = describeTimelineLine(line, formatDate);
  const link = timelineAuditLink(line, listingId);
  return `<li class="snapshot-activity-item${tone ? ` is-${tone}` : ''}">`
    + `<span class="snapshot-activity-label">${escapeHtml(label)}</span>`
    + (extra.length ? ` <span class="snapshot-activity-extra">· ${escapeHtml(extra.join(' · '))}</span>` : '')
    + (link ? ` <a class="snapshot-activity-link" href="${escapeHtml(link.href)}" title="Open in the audit log">${escapeHtml(link.text)}</a>` : '')
    + `<div class="snapshot-activity-when">${escapeHtml(when || '')}</div>`
    + (context.length ? `<div class="snapshot-activity-context">${escapeHtml(context.join(' · '))}</div>` : '')
    + (reason ? `<div class="snapshot-activity-error">${escapeHtml(reason)}</div>` : '')
    + '</li>';
}
