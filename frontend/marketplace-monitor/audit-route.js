// Addresses for the audit log: #/review?source=listing&subject=<listing>&type=<event type>
// &task=<task ID>&event=<event ID>. A filter narrows the list; event opens one event's
// details (its data comes from /api/events/<source>/<event ID>), so each can be linked to.

export const AUDIT_FILTER_KEYS = ['source', 'subject', 'type', 'task', 'event'];

// Item Activity's sources, as the audit log names them
export const AUDIT_SOURCE_OF_ACTIVITY = { listing: 'listing', resolve_queue: 'resolve' };

export function parseAuditRoute(hash = '') {
  const query = String(hash || '').split('?').slice(1).join('?');
  const params = new URLSearchParams(query);
  const filter = {};
  for (const key of AUDIT_FILTER_KEYS) {
    const value = String(params.get(key) || '').trim().slice(0, 300);
    if (value) filter[key] = value;
  }
  return filter;
}

export function auditRouteHash(filter = {}) {
  const params = new URLSearchParams();
  for (const key of AUDIT_FILTER_KEYS) {
    if (filter[key]) params.set(key, String(filter[key]));
  }
  const query = params.toString();
  return `#/review${query ? `?${query}` : ''}`;
}

// the list's narrowing (not the open event), as query parameters for /api/events
export function auditListParams(filter = {}) {
  const params = new URLSearchParams();
  for (const key of ['subject', 'type', 'task']) {
    if (filter[key]) params.set(key, filter[key]);
  }
  return params.toString();
}

export function hasAuditListFilter(filter = {}) {
  return Boolean(filter.subject || filter.type || filter.task);
}

export function auditFilterLabel(filter = {}) {
  return [
    filter.subject ? `subject ${filter.subject}` : '',
    filter.type ? `event ${filter.type}` : '',
    filter.task ? `task ${filter.task}` : '',
  ].filter(Boolean).join(' · ');
}
