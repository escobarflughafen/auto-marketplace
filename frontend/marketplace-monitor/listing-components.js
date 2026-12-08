import { t } from './i18n.js';

const BACKLOG_STATUSES = new Set(['pending', 'error', 'processing', '']);
const FETCHED_STATUSES = new Set(['done', 'sold', 'pending_sale']);

export function listingSiteLink(href, escapeHtml) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  return `<a class="button-link" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(t('listing.openOnSiteTitle'))}">${escapeHtml(t('listing.openOnSite'))}</a>`;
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

export function listingDisplayTitle(row = {}) {
  if (row.displayTitle) return row.displayTitle;
  if (row.display_title) return row.display_title;
  if (row.detail_title) return row.detail_title;
  if (row.title) return row.title;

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

export function listingHasFetchedDetail(row = {}) {
  const status = String(row.detail_status || '').toLowerCase();
  return Boolean(
    row.screenshotUrl
    || row.snapshotUrl
    || row.screenshotPath
    || row.snapshotPath
    || row.screenshot_path
    || row.snapshot_path
    || row.detail_completed_at
    || FETCHED_STATUSES.has(status)
  );
}

export function listingResolveActionLabel(row = {}) {
  return listingHasFetchedDetail(row) ? t('listing.update') : t('listing.resolve');
}

export function listingResolveMode(row = {}) {
  const status = String(row.detail_status || '').toLowerCase();
  return BACKLOG_STATUSES.has(status) && !listingHasFetchedDetail(row) ? 'listing' : 'update';
}

export function listingResolverStatusText(row = {}) {
  const queueStatus = String(row.resolver_status || row.status || '').trim();
  const workflowStatus = String(row.resolver_workflow_status || row.workflow_status || '').trim();
  const workflowRunId = String(row.resolver_workflow_run_id || row.workflow_run_id || '').trim();
  if (!queueStatus && !workflowStatus && !workflowRunId) return '';
  if (workflowStatus && workflowRunId) {
    return t('listing.resolverStatusRun', { status: workflowStatus, run: workflowRunId });
  }
  if (queueStatus && workflowRunId) {
    return t('listing.resolverStatusRun', { status: queueStatus, run: workflowRunId });
  }
  if (queueStatus) return t('listing.resolverStatus', { status: queueStatus });
  return workflowRunId ? t('listing.resolverAssigned', { run: workflowRunId }) : '';
}

export function mergeResolverStatuses(items = [], statuses = []) {
  const byListingId = new Map((statuses || []).map((status) => [status.listing_id, status]));
  return (items || []).map((item) => ({
    ...item,
    ...(byListingId.get(item.listing_id) || {}),
  }));
}

// What a resolve button's status line says while its task runs, in every view.
export const RESOLVE_TASK_DONE = ['succeeded', 'failed', 'cancelled'];

export function resolveTaskText(task = {}, elapsedMs = 0) {
  const ref = task.ref ? `${task.ref} ` : '';
  if (task.status === 'succeeded') return ref + t('resolve.task.resolved');
  if (task.status === 'failed') return ref + (task.lastError ? t('resolve.task.failedWith', { error: task.lastError }) : t('resolve.task.failed'));
  if (task.status === 'cancelled') return ref + t('resolve.task.cancelled');
  if (task.status === 'queued') {
    const retry = task.attempt > 0
      ? ` ${task.lastError
        ? t('resolve.task.retryWithError', { attempt: task.attempt + 1, max: task.maxAttempts, error: task.lastError })
        : t('resolve.task.retry', { attempt: task.attempt + 1, max: task.maxAttempts })}`
      : '';
    const slow = elapsedMs > 15_000 && !task.attempt ? ` ${t('resolve.task.noWorkerYet')}` : '';
    return `${ref}${t('resolve.task.waiting')}${retry}${slow}`;
  }
  return ref + t('resolve.task.opening');
}

export function resolveTaskTone(task = {}) {
  if (task.status === 'succeeded') return 'done';
  if (task.status === 'failed' || task.status === 'cancelled') return 'error';
  return 'processing';
}
