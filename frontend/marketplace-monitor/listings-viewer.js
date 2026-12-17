import { TabulatorFull as Tabulator } from '/vendor/tabulator/js/tabulator_esm.min.mjs';
import {
  listingDisplayTitle,
  listingHasFetchedDetail,
  listingResolverStatusText,
  listingResolveActionLabel,
  listingResolveMode,
  listingSiteLink,
  mergeResolverStatuses,
} from './listing-components.js?v=resolve-status-20261207';
import {
  onResolveStatus,
  resolveStatusFor,
  setResolveStatus,
  trackResolveTask,
  trackResolveTasks,
} from './resolve-status.js?v=resolve-tray-20261207';
import {
  anyDialogOpen,
  bindArrowNavigation,
  fetchListingDescription,
  stepTableRow,
} from './modal-nav.js?v=arrow-nav-20261208';
import { foldTimeline, timelineLineHtml } from './listing-timeline.js?v=audit-links-20261208';
import { auditRouteHash } from './audit-route.js?v=audit-links-20261208';
import { patchKeyedHtml, refreshRemotePage } from './stable-table.js?v=stable-refresh-20261210';
import { openItemTaskDialog } from './item-task-dialog.js?v=modals-20261216';
import { watchState, watchButtonLabel } from './watchlist.js?v=watchlist-20261217';
import { priceHistogram, typicalPriceRange } from './price-histogram.mjs?v=price-bins-20261208';
import {
  applyColumnPrefs,
  clearColumnPrefs,
  isLockedColumn,
  loadColumnPrefs,
  moveColumn,
  saveColumnPrefs,
  setColumnShown,
} from './listing-columns.js?v=columns-20261208';

const SORT_BY_FIELD = {
  listing_id: 'id',
  detail_status: 'status',
  source: 'source',
  source_keyword: 'keyword',
  last_seen_rank: 'rank',
  numeric_price: 'price',
  title: 'title',
  detail_seller_name: 'seller',
  detail_condition: 'condition',
  detail_attempts: 'attempts',
  last_seen_at: 'recent',
  detail_completed_at: 'completed',
  first_seen_at: 'first_seen',
  detail_location: 'location',
};

const BACKLOG_STATUSES = new Set(['pending', 'error', 'processing']);
const QUERY_SOURCES = new Set(['listings', 'events', 'workers', 'recommendations', 'history', 'trade', 'trades', 'trade_history']);
const TEXT_OPERATORS = ['contains', '!contains', '==', '!=', '=~', '!~', 'startswith', '!startswith', 'endswith', '!endswith', 'in', '!in'];
const ENUM_OPERATORS = ['==', '!=', '=~', '!~', 'in', '!in'];
const NUMBER_OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'between', 'in', '!in'];
const DATE_OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'between'];
const LOCAL_DATE_VALUE_SUGGESTIONS = ['ago(1h)', 'ago(1d)', 'ago(7d)', 'ago(30d)', 'now()'];
const LOCAL_QUERY_SCHEMA = {
  listings: {
    label: 'Listings',
    fields: [
      { name: 'id', label: 'Listing ID', type: 'text', aliases: ['listing_id'], operators: TEXT_OPERATORS },
      { name: 'status', label: 'Status', type: 'enum', aliases: ['detail_status', 'outcome'], values: ['pending', 'processing', 'done', 'error', 'sold', 'pending_sale', 'removed'], operators: ENUM_OPERATORS },
      { name: 'source', label: 'Source', type: 'enum', values: ['homepage', 'search', 'manual', 'ebay'], operators: ENUM_OPERATORS },
      { name: 'keyword', label: 'Source keyword', type: 'text', aliases: ['source_keyword'], operators: TEXT_OPERATORS },
      { name: 'title', label: 'Title', type: 'text', aliases: ['card_title', 'detail_title'], operators: TEXT_OPERATORS },
      { name: 'text', label: 'Card/detail text', type: 'text', aliases: ['card_text', 'detail_text', 'description'], operators: TEXT_OPERATORS },
      { name: 'seller', label: 'Seller', type: 'text', aliases: ['detail_seller_name'], operators: TEXT_OPERATORS },
      { name: 'location', label: 'Location', type: 'text', aliases: ['detail_location'], operators: TEXT_OPERATORS },
      { name: 'condition', label: 'Condition', type: 'text', aliases: ['detail_condition'], operators: TEXT_OPERATORS },
      { name: 'price', label: 'Price', type: 'number', operators: NUMBER_OPERATORS },
      { name: 'currency', label: 'Currency', type: 'text', operators: ['==', '!='] },
      { name: 'rank', label: 'Rank', type: 'number', aliases: ['last_seen_rank'], operators: NUMBER_OPERATORS },
      { name: 'attempts', label: 'Attempts', type: 'number', aliases: ['detail_attempts'], operators: NUMBER_OPERATORS },
      { name: 'last_seen_at', label: 'Last seen', type: 'date', aliases: ['seen', 'recent'], operators: DATE_OPERATORS },
      { name: 'first_seen_at', label: 'First seen', type: 'date', aliases: ['first_seen'], operators: DATE_OPERATORS },
      { name: 'completed_at', label: 'Completed', type: 'date', aliases: ['completed', 'detail_completed_at'], operators: DATE_OPERATORS },
    ],
  },
  recommendations: {
    label: 'Recommendations',
    fields: [
      { name: 'status', label: 'Status', type: 'enum', values: ['queued', 'saved', 'dismissed', 'cleared', 'ignored'], operators: ENUM_OPERATORS },
      { name: 'score', label: 'Score', type: 'number', operators: NUMBER_OPERATORS },
      { name: 'created_at', label: 'Created', type: 'date', operators: DATE_OPERATORS },
    ],
  },
  history: {
    label: 'Trade History',
    fields: [
      { name: 'title', label: 'Item title', type: 'text', aliases: ['item'], operators: TEXT_OPERATORS },
      { name: 'brand', label: 'Brand', type: 'text', operators: TEXT_OPERATORS },
      { name: 'model', label: 'Model', type: 'text', operators: TEXT_OPERATORS },
      { name: 'kind', label: 'Kind', type: 'enum', aliases: ['subcategory'], values: ['camera', 'lens', 'accessory', 'other'], operators: ENUM_OPERATORS },
      { name: 'status', label: 'Inventory status', type: 'enum', aliases: ['inventory_status'], values: ['hold', 'listed', 'sold'], operators: ENUM_OPERATORS },
      { name: 'result', label: 'Result', type: 'enum', aliases: ['outcome'], values: ['pending', 'profitable', 'break even', 'loss'], operators: ENUM_OPERATORS },
      { name: 'package', label: 'Original package', type: 'enum', aliases: ['original_package'], values: ['yes', 'no', 'unknown'], operators: ENUM_OPERATORS },
      { name: 'cost', label: 'Purchase cost', type: 'number', aliases: ['purchase_price_cad'], operators: NUMBER_OPERATORS },
      { name: 'net_cost', label: 'Net cost', type: 'number', aliases: ['net_cost_cad'], operators: NUMBER_OPERATORS },
      { name: 'price', label: 'Current/sold price', type: 'number', aliases: ['sold_price_cad', 'list_price_cad'], operators: NUMBER_OPERATORS },
      { name: 'profit', label: 'Profit', type: 'number', aliases: ['realized_profit_cad'], operators: NUMBER_OPERATORS },
      { name: 'roi', label: 'ROI percent', type: 'number', aliases: ['roi_percent'], operators: NUMBER_OPERATORS },
      { name: 'purchase_at', label: 'Purchase date', type: 'date', aliases: ['purchased'], operators: DATE_OPERATORS },
      { name: 'sold_at', label: 'Sold date', type: 'date', aliases: ['sold'], operators: DATE_OPERATORS },
    ],
  },
  workers: {
    label: 'Workers',
    fields: [
      { name: 'status', label: 'Status', type: 'enum', values: ['running', 'starting', 'stopping', 'lost', 'failed', 'completed'], operators: ENUM_OPERATORS },
      { name: 'worker_type', label: 'Worker type', type: 'enum', values: ['collector', 'resolver', 'profile_onboarder', 'backlog_indexer'], operators: ENUM_OPERATORS },
      { name: 'started_at', label: 'Started', type: 'date', operators: DATE_OPERATORS },
    ],
  },
  events: {
    label: 'Worker events',
    fields: [
      { name: 'worker_type', label: 'Worker type', type: 'enum', values: ['collector', 'resolver', 'profile_onboarder', 'backlog_indexer', 'recommendation', 'server'], operators: ENUM_OPERATORS },
      { name: 'event_type', label: 'Event type', type: 'text', operators: TEXT_OPERATORS },
      { name: 'created_at', label: 'Created', type: 'date', operators: DATE_OPERATORS },
    ],
  },
};
const LOCAL_STAGE_SUGGESTIONS = [
  { label: 'where', kind: 'keyword', insertText: 'where ', detail: 'Filter rows', score: 100 },
  { label: 'sort by', kind: 'keyword', insertText: 'sort by ', detail: 'Sort rows', score: 95 },
  { label: 'take', kind: 'keyword', insertText: 'take 50', detail: 'Limit rows', score: 90 },
  { label: 'skip', kind: 'keyword', insertText: 'skip ', detail: 'Offset rows', score: 70 },
  { label: 'summarize count()', kind: 'keyword', insertText: 'summarize count()', detail: 'Count matching rows', score: 85 },
  { label: 'count', kind: 'keyword', insertText: 'count', detail: 'Count matching rows', score: 80 },
];
const LOCAL_LOGICAL_SUGGESTIONS = [
  { label: 'and', kind: 'keyword', insertText: 'and ', detail: 'Both conditions must match', score: 70 },
  { label: 'or', kind: 'keyword', insertText: 'or ', detail: 'Either condition can match', score: 65 },
];
const LOCAL_SNIPPET_SUGGESTIONS = [
  {
    label: 'pending listings',
    kind: 'snippet',
    insertText: 'listings | where status == "pending" | sort by rank asc | take 50',
    detail: 'Pending listings by rank',
    score: 100,
  },
  {
    label: 'price filter',
    kind: 'snippet',
    insertText: 'listings | where title contains "" and price <= 1200 | sort by last_seen_at desc | take 50',
    detail: 'Title and max price',
    score: 90,
  },
  {
    label: 'saved recommendations',
    kind: 'snippet',
    insertText: 'recommendations | where status == "saved"',
    detail: 'Trade & Match saved items',
    score: 85,
  },
  {
    label: 'sold trade history',
    kind: 'snippet',
    insertText: 'history | where status == "sold" | sort by profit desc',
    detail: 'Sold items by profit',
    score: 82,
  },
];
const SAVED_QUERY_STORAGE_KEY = 'marketplace-monitor-saved-queries';
const SAVED_QUERY_OVERVIEW_STORAGE_KEY = 'marketplace-monitor-saved-query-overview';
const DEFAULT_SAVED_QUERIES = [
  {
    id: 'default-pending-rank',
    label: 'Pending by rank',
    query: 'listings | where status == "pending" | sort by rank asc',
    source: 'default',
  },
  { id: 'default-needs-work', label: 'Needs work', query: 'listings | where status != "done" | sort by last_seen_at desc', source: 'default' },
  { id: 'default-price-2000', label: 'Price over 2000', query: 'listings | where price >= 2000 | sort by price desc', source: 'default' },
  { id: 'default-search-backlog', label: 'Search backlog', query: 'listings | where status != "done" and source == "search" | sort by last_seen_at desc', source: 'default' },
  { id: 'default-pentax-2000', label: 'Pentax over 2000', query: 'listings | where title contains "pentax" and price >= 2000 | sort by price desc', source: 'default' },
];
function detailCellClick(event, cell) {
  cell.getTable()._marketplaceViewer?.activateRow(event, cell.getData());
}

const COLUMNS = [
  {
    title: 'Title',
    field: 'title',
    width: 170,
    minWidth: 150,
    frozen: true,
    responsive: 0,
    formatter: titleFormatter,
    cellClick: detailCellClick,
  },
  { title: 'Price', field: 'numeric_price', width: 82, hozAlign: 'right', sorter: 'number', formatter: priceFormatter, responsive: 0, cellClick: detailCellClick },
  { title: 'Status', field: 'detail_status', width: 94, responsive: 0, formatter: (cell) => `<span class="status ${escapeHtml(cell.getValue())}">${escapeHtml(cell.getValue())}</span>`, cellClick: detailCellClick },
  { title: 'Source', field: 'source', width: 88, responsive: 2, cellClick: detailCellClick },
  { title: 'Keyword', field: 'source_keyword', width: 104, responsive: 5, formatter: textFormatter, cellClick: detailCellClick },
  { title: 'Rank', field: 'last_seen_rank', width: 72, hozAlign: 'right', sorter: 'number', responsive: 0, cellClick: detailCellClick },
  { title: 'Seller', field: 'detail_seller_name', width: 116, responsive: 6, formatter: textFormatter, cellClick: detailCellClick },
  { title: 'Condition', field: 'detail_condition', width: 104, responsive: 7, formatter: textFormatter, cellClick: detailCellClick },
  { title: 'Attempts', field: 'detail_attempts', width: 78, hozAlign: 'right', sorter: 'number', responsive: 4, cellClick: detailCellClick },
  { title: 'Seen', field: 'last_seen_at', width: 132, formatter: dateFormatter, responsive: 3, cellClick: detailCellClick },
  { title: 'Completed', field: 'detail_completed_at', width: 132, formatter: dateFormatter, responsive: 8, cellClick: detailCellClick },
  { title: 'Listing ID', field: 'listing_id', width: 142, responsive: 9, formatter: (cell) => `<code>${escapeHtml(cell.getValue())}</code>`, cellClick: detailCellClick },
  // more fields every listing row carries, off until someone turns them on (Columns)
  { title: 'First seen', field: 'first_seen_at', width: 132, formatter: dateFormatter, defaultHidden: true, cellClick: detailCellClick },
  { title: 'Location', field: 'detail_location', width: 120, formatter: textFormatter, defaultHidden: true, cellClick: detailCellClick },
  { title: 'Listed', field: 'detail_listed_ago', width: 110, formatter: textFormatter, headerSort: false, defaultHidden: true, cellClick: detailCellClick },
  { title: 'Currency', field: 'price_currency', width: 80, headerSort: false, defaultHidden: true, cellClick: detailCellClick },
  { title: 'Price as listed', field: 'detail_price', width: 120, formatter: textFormatter, headerSort: false, defaultHidden: true, cellClick: detailCellClick },
  { title: 'Last error', field: 'detail_last_error', width: 180, formatter: textFormatter, headerSort: false, defaultHidden: true, cellClick: detailCellClick },
];
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

async function fetchJson(url, options) {
  const response = await fetch(apiUrl(url), options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || response.statusText);
  }
  return payload;
}

function runtimeArgs() {
  return window.marketplaceMonitorRuntimeArgs?.() || [];
}

function apiUrl(url) {
  const token = new URLSearchParams(window.location.search).get('token')
    || new URLSearchParams(window.location.search).get('apiToken');
  if (!token || !/^\/(?:api|files)\//.test(String(url))) {
    return url;
  }
  const next = new URL(url, window.location.origin);
  next.searchParams.set('token', token);
  return `${next.pathname}${next.search}`;
}

function queryParamFromUrl() {
  return new URLSearchParams(window.location.search).get('q') || '';
}

function updateQueryParam(query, options = {}) {
  const nextUrl = new URL(window.location.href);
  const trimmed = String(query || '').trim();
  if (trimmed) {
    nextUrl.searchParams.set('q', trimmed);
  } else {
    nextUrl.searchParams.delete('q');
  }
  const nextPath = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
  if (nextPath === `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    return;
  }
  if (options.replace) {
    window.history.replaceState(null, '', nextPath);
  } else {
    window.history.pushState(null, '', nextPath);
  }
}

function textFormatter(cell) {
  return `<span class="cell-text">${escapeHtml(cell.getValue())}</span>`;
}

function displayTitleForRow(row) {
  return listingDisplayTitle(row);
}

function titleFormatter(cell) {
  const row = cell.getData();
  return `<span class="cell-text title-cell">${escapeHtml(displayTitleForRow(row))}</span>`;
}

function priceFormatter(cell) {
  return escapeHtml(listingPriceText(cell.getData()));
}

// A bare "$120" says nothing about which dollar: show the currency the listing's
// location gives it (price_currency), "USD 120". Marked prices (US$, CA$, ¥) stay as captured.
function listingPriceText(row, empty = '') {
  const known = /^[A-Z]{3}$/.test(row.price_currency || '') && row.price_currency !== 'UNK';
  const bareDollar = /^\$\s?[\d,.]+$/.test(String(row.detail_price || '').trim());
  if (row.detail_price && !(bareDollar && known && row.numeric_price != null)) return row.detail_price;
  return row.numeric_price != null ? formatListingMoney(Number(row.numeric_price), row.price_currency) : empty;
}

function formatListingMoney(value, currency) {
  if (!Number.isFinite(value)) return '—';
  const options = /^[A-Z]{3}$/.test(currency || '') && currency !== 'UNK'
    ? { style: 'currency', currency, currencyDisplay: 'code' }
    : {};
  return new Intl.NumberFormat(undefined, {
    ...options,
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(value);
}

function currencyLabel(currency) {
  return currency && currency !== 'UNK' ? currency : 'Unknown currency';
}

function priceGroups(stats) {
  if (stats.priceByCurrency) return stats.priceByCurrency;
  return stats.pricedCount > 0 ? [stats] : [];
}

function priceSpan(group) {
  if (!Number.isFinite(group.priceMin) || !Number.isFinite(group.priceMax)) return '—';
  const min = formatListingMoney(group.priceMin, group.currency);
  const max = formatListingMoney(group.priceMax, group.currency);
  return min === max ? min : `${min} – ${max}`;
}

function formatQueryNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0';
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function countBy(rows, field) {
  const counts = new Map();
  for (const row of rows || []) {
    const value = String(row?.[field] || '').trim();
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
}

function formatTopCounts(counts, limit = 4) {
  if (!counts.length) return '-';
  const shown = counts.slice(0, limit).map(([label, count]) => `${label}: ${count}`);
  const rest = counts.slice(limit).reduce((sum, item) => sum + item[1], 0);
  return rest ? `${shown.join(', ')}, other: ${rest}` : shown.join(', ');
}

function renderBarRows(items) {
  const rows = (items || []).filter((item) => item && item.value > 0);
  if (!rows.length) {
    return '<div class="query-chart-empty">No data</div>';
  }
  const max = Math.max(...rows.map((item) => item.value), 1);
  return rows.map((item) => {
    const width = Math.max(4, Math.round((item.value / max) * 100));
    const tag = typeof item.min === 'number' && typeof item.max === 'number' ? 'button' : 'div';
    const buttonAttrs = tag === 'button'
      ? ' type="button" class="query-chart-row query-chart-row-button"'
        + ` data-query-price-min="${escapeHtml(formatQueryNumber(item.min))}"`
        + ` data-query-price-max="${escapeHtml(formatQueryNumber(item.max))}"`
        + ` data-query-price-currency="${escapeHtml(item.currency || '')}"`
        + ` aria-label="Filter to ${escapeHtml(item.label)}"`
      : ' class="query-chart-row"';
    const rowClass = item.outlier ? ' is-outlier' : '';
    return `<${tag}${buttonAttrs.replace('class="query-chart-row', `class="query-chart-row${rowClass}`)}>`
      + `<div class="query-chart-label">${escapeHtml(item.label)}</div>`
      + '<div class="query-chart-track">'
        + `<div class="query-chart-bar" style="width:${width}%"></div>`
      + '</div>'
      + `<div class="query-chart-value">${escapeHtml(item.value)}</div>`
    + `</${tag}>`;
  }).join('');
}

function priceBinLabel(bin, currency) {
  if (bin.outlier === 'below') return `under ${formatListingMoney(bin.max, currency)}`;
  if (bin.outlier === 'above') return `over ${formatListingMoney(bin.min, currency)}`;
  return priceSpan({ priceMin: bin.min, priceMax: bin.max, currency });
}

function renderQueryResultChartHtml(stats = {}) {
  const priceCharts = priceGroups(stats).map((group) => {
    const histogram = (group.priceHistogram || []).map((bin) => ({
      label: priceBinLabel(bin, group.currency),
      outlier: bin.outlier || '',
      value: bin.count,
      min: bin.min,
      max: bin.max,
      currency: group.currency,
    }));
    return '<div class="query-chart-section query-chart-section-wide">'
      + `<div class="query-chart-title">${escapeHtml(currencyLabel(group.currency))} price distribution</div>`
      + renderBarRows(histogram)
      + '</div>';
  }).join('');
  const statusRows = (stats.statusCounts || []).slice(0, 5).map(([label, count]) => ({ label, value: count }));
  const sourceRows = (stats.sourceCounts || []).slice(0, 5).map(([label, count]) => ({ label, value: count }));
  return priceCharts + '<div class="query-chart-section">'
      + '<div class="query-chart-title">Status</div>'
      + renderBarRows(statusRows)
    + '</div>'
    + '<div class="query-chart-section">'
      + '<div class="query-chart-title">Source</div>'
      + renderBarRows(sourceRows)
    + '</div>';
}

function renderCompactPriceDistributionHtml(stats = {}) {
  const groups = priceGroups(stats);
  if (groups.length > 1) {
    const summary = groups.map((group) => currencyLabel(group.currency)).join(' · ');
    return '<span class="results-price-plot" aria-label="Prices by currency">'
      + '<span class="results-price-plot-label">Price</span>'
      + `<span class="results-price-span">${escapeHtml(summary)}</span></span>`;
  }
  const [group] = groups;
  const histogram = (group?.priceHistogram || []).filter((bin) => bin && bin.count > 0);
  if (!histogram.length) {
    return '<span class="results-price-plot results-price-plot-empty" aria-label="No priced rows">'
      + '<span class="results-price-plot-label">Price</span>'
      + '<span class="results-price-empty">No prices</span>'
    + '</span>';
  }
  const maxCount = Math.max(...histogram.map((bin) => bin.count), 1);
  const typical = typicalPriceRange(histogram);
  const outliers = histogram.filter((bin) => bin.outlier).reduce((sum, bin) => sum + bin.count, 0);
  const span = (typical ? priceSpan({ priceMin: typical.min, priceMax: typical.max, currency: group.currency }) : priceSpan(group))
    + (outliers ? ` +${outliers}` : '');
  const spanTitle = outliers ? `Most prices; ${outliers} more outside this range` : 'Price range';
  const bars = histogram.map((bin) => {
    const height = Math.max(16, Math.round((bin.count / maxCount) * 100));
    const label = priceBinLabel(bin, group.currency);
    return `<span class="results-price-bar${bin.outlier ? ' is-outlier' : ''}"`
      + ` style="height:${height}%" title="${escapeHtml(`${label}: ${bin.count}`)}"></span>`;
  }).join('');
  return '<span class="results-price-plot" aria-label="Price distribution">'
    + '<span class="results-price-plot-label">Price</span>'
    + `<span class="results-price-bars" aria-hidden="true">${bars}</span>`
    + `<span class="results-price-span" title="${escapeHtml(spanTitle)}">${escapeHtml(span)}</span>`
  + '</span>';
}

function renderPendingPriceDistributionHtml() {
  return '<span class="results-price-plot results-price-plot-empty" aria-label="Loading full query price distribution">'
    + '<span class="results-price-plot-label">Price</span>'
    + '<span class="results-price-empty">Loading</span>'
  + '</span>';
}

function dateFormatter(cell) {
  return escapeHtml(formatDate(cell.getValue()));
}

// Whether a click happened inside the given elements. Judged by the path the click took, not
// by the target's place now: a control that re-renders on click (the Columns list's ↑ ↓) has
// left the page by the time a document-level listener sees the click.
function clickedWithin(event, selector) {
  return event.composedPath().some((node) => node instanceof Element && node.matches(selector));
}

function isInteractiveTableTarget(target) {
  return Boolean(target?.closest?.('button, a, input, select, textarea, label, .row-actions'));
}

function operatorsForField(field) {
  if (field?.type === 'number' || field?.type === 'date') {
    return ['==', '!=', '>', '>=', '<', '<='];
  }
  if (field?.type === 'enum') {
    return ['==', '!=', '=~', 'in', '!in'];
  }
  return ['contains', '!contains', '==', '!=', '=~', '!~', 'startswith', 'endswith', 'in', '!in'];
}

function isResolvedPovRow(row) {
  return listingHasFetchedDetail(row);
}

function isBacklogRow(row) {
  return BACKLOG_STATUSES.has(String(row?.detail_status || '').toLowerCase());
}

function quoteQueryValue(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^[0-9.:-]+$/.test(text)) return text;
  if (/^(ago|now)\s*\([^()"]*\)$/i.test(text)) return text;   // a time function, not a string
  return '"' + text.replace(/"/g, '\\"') + '"';
}

function querySourceFromText(query) {
  const firstStage = String(query || '').trim().split('|')[0]?.trim() || '';
  const firstWord = firstStage.match(/^([A-Za-z_][\w]*)\b/)?.[1]?.toLowerCase() || '';
  if (['trade', 'trades', 'trade_history'].includes(firstWord)) return 'history';
  return QUERY_SOURCES.has(firstWord) ? firstWord : 'listings';
}

function queryWithTitleKeyword(query, keyword, { append = false } = {}) {
  const clause = `where title contains ${quoteQueryValue(keyword)}`;
  const text = append ? String(query || '').trim() : '';
  if (!text) return `listings | ${clause}`;
  const parts = text.split('|').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 1 && !/^(listings|where|sort|order|take|limit|skip|offset|summarize|count)\b/i.test(parts[0])) {
    return `listings | where text contains ${quoteQueryValue(parts[0])} and title contains ${quoteQueryValue(keyword)}`;
  }
  const insertBefore = parts.findIndex((part) => /^(sort|order|take|limit|skip|offset|summarize|count)\b/i.test(part));
  if (insertBefore >= 0) {
    return [
      ...parts.slice(0, insertBefore),
      clause,
      ...parts.slice(insertBefore),
    ].join(' | ');
  }
  return [...parts, clause].join(' | ');
}

// The stage queryWithPriceRange writes: where [currency == "X" and ]price >= a and price <= b
const PRICE_RANGE_STAGE = /^where\s+(?:currency\s*==\s*(?:"[^"]*"|'[^']*'|\w+)\s+and\s+)?price\s*>=\s*-?\d+(?:\.\d+)?\s+and\s+price\s*<=\s*-?\d+(?:\.\d+)?$/i;

function queryWithPriceRange(query, min, max, currency) {
  const currencyFilter = currency ? `currency == ${quoteQueryValue(currency)} and ` : '';
  const rangeClause = `where ${currencyFilter}price >= ${formatQueryNumber(min)} and price <= ${formatQueryNumber(max)}`;
  const text = String(query || '').trim();
  if (!text) return `listings | ${rangeClause}`;
  // a range picked earlier from the price chart is replaced, not stacked: the new range
  // is picked from the chart of the current results, so it already lies inside the old one
  const parts = text.split('|').map((part) => part.trim()).filter(Boolean)
    .filter((part) => !PRICE_RANGE_STAGE.test(part));
  if (!parts.length) return `listings | ${rangeClause}`;
  if (parts.length === 1 && !/^(listings|where|sort|order|take|limit|skip|offset|summarize|count)\b/i.test(parts[0])) {
    return `listings | where text contains ${quoteQueryValue(parts[0])} and ${rangeClause.slice(6)}`;
  }
  const insertBefore = parts.findIndex((part) => /^(sort|order|take|limit|skip|offset|summarize|count)\b/i.test(part));
  if (insertBefore >= 0) {
    return [
      ...parts.slice(0, insertBefore),
      rangeClause,
      ...parts.slice(insertBefore),
    ].join(' | ');
  }
  return [...parts, rangeClause].join(' | ');
}

function withQueryReplacement(suggestion, start, end) {
  return { ...suggestion, replacementStart: start, replacementEnd: end };
}

function tokenizeQueryText(query) {
  const pattern = /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|(==|!=|<=|>=|=~|!~|\.\.|\||[(),<>])|\b(where|sort|by|take|skip|and|or|not|in|between|contains|startswith|endswith|has|asc|desc)\b|-?\d+(?:\.\d+)?|[A-Za-z_][\w.]*/gi;
  const tokens = [];
  for (const match of String(query || '').matchAll(pattern)) {
    const text = match[0];
    const lower = text.toLowerCase();
    const start = match.index;
    const end = start + text.length;
    const type = text === '|' ? 'pipe'
      : ['(', ')'].includes(text) ? 'paren'
        : text === ',' ? 'comma'
          : text.startsWith('"') || text.startsWith("'") ? 'string'
            : /^-?\d/.test(text) ? 'number'
              : ['==', '!=', '<=', '>=', '=~', '!~', '..', '<', '>'].includes(text) ? 'operator'
                : 'identifier';
    tokens.push({ text, lower, start, end, type });
  }
  return tokens;
}

function tokenAtQueryCursor(tokens, cursor) {
  return tokens.find((token) => token.start <= cursor && cursor <= token.end) || null;
}

function tokenBeforeQueryCursor(tokens, cursor) {
  return tokens.filter((token) => token.end <= cursor).at(-1) || null;
}

function queryTokenReplacementRange(query, tokens, cursor) {
  const active = tokenAtQueryCursor(tokens, cursor);
  if (active && !['pipe', 'paren', 'comma'].includes(active.type)) {
    return { start: active.start, end: active.end, prefix: query.slice(active.start, cursor) };
  }
  return { start: cursor, end: cursor, prefix: '' };
}

function tokensSinceLastPipe(tokens, cursor) {
  const before = tokens.filter((token) => token.start < cursor);
  const lastPipeIndex = before.map((token) => token.type).lastIndexOf('pipe');
  return lastPipeIndex >= 0 ? before.slice(lastPipeIndex + 1) : before;
}

function localFieldLookup(sourceName) {
  const lookup = new Map();
  for (const field of LOCAL_QUERY_SCHEMA[sourceName]?.fields || []) {
    lookup.set(field.name.toLowerCase(), field);
    for (const alias of field.aliases || []) {
      lookup.set(String(alias).toLowerCase(), field);
    }
  }
  return lookup;
}

function resolveLocalQueryField(sourceName, fieldName) {
  return localFieldLookup(sourceName).get(String(fieldName || '').toLowerCase()) || null;
}

function localFieldSuggestions(sourceName, start, end) {
  return (LOCAL_QUERY_SCHEMA[sourceName]?.fields || []).map((field) => withQueryReplacement({
    label: field.name,
    kind: 'field',
    insertText: field.name,
    detail: `${field.label} (${field.type})`,
    fieldType: field.type,
    score: field.type === 'enum' ? 95 : 85,
  }, start, end));
}

function localSourceSuggestions(start, end) {
  return Object.entries(LOCAL_QUERY_SCHEMA).map(([name, source]) => withQueryReplacement({
    label: name,
    kind: 'table',
    insertText: `${name} | `,
    detail: `${source.label} table`,
    score: name === 'listings' ? 100 : 75,
  }, start, end));
}

function filterLocalSuggestionsByPrefix(suggestions, prefix) {
  const normalized = String(prefix || '').toLowerCase();
  if (!normalized) return suggestions;
  return suggestions
    .filter((item) => item.label.toLowerCase().startsWith(normalized) || String(item.insertText || '').toLowerCase().startsWith(normalized))
    .map((item) => ({ ...item, score: (item.score || 0) + 5 }));
}

function completeQueryLocally(input = {}) {
  const query = String(input.query || '');
  const cursor = Math.max(0, Math.min(Number.parseInt(input.cursor, 10) || query.length, query.length));
  const tokens = tokenizeQueryText(query);
  const hasPipeBeforeCursor = query.slice(0, cursor).includes('|');
  const source = querySourceFromText(query) || input.source || 'listings';
  const hasPipeline = tokens.some((token) => token.type === 'pipe') || QUERY_SOURCES.has(tokens[0]?.lower);
  const range = queryTokenReplacementRange(query, tokens, cursor);
  const active = tokenAtQueryCursor(tokens, cursor);
  const previous = tokenBeforeQueryCursor(tokens, range.start);
  const segmentTokens = hasPipeline
    ? tokensSinceLastPipe(tokens, cursor)
    : [{ lower: 'where', text: 'where', type: 'identifier', start: 0, end: 0 }, ...tokensSinceLastPipe(tokens, cursor)];
  const stageToken = segmentTokens[0];
  let suggestions = [];
  const tablePosition = !hasPipeBeforeCursor && (
    !query.slice(0, cursor).trim()
    || (tokens.length <= 1 && (!active || active.type === 'identifier'))
  );

  if (tablePosition) {
    suggestions.push(...localSourceSuggestions(range.start, range.end));
    if (!range.prefix) {
      suggestions.push(...LOCAL_SNIPPET_SUGGESTIONS.map((item) => withQueryReplacement(item, range.start, range.end)));
    }
  } else if (previous?.type === 'pipe' || (stageToken && stageToken.start >= range.start && segmentTokens.length <= 1)) {
    suggestions.push(...LOCAL_STAGE_SUGGESTIONS.map((item) => withQueryReplacement(item, range.start, range.end)));
  } else if (stageToken?.lower === 'where') {
    const tokenBefore = tokenBeforeQueryCursor(tokens, range.start);
    const twoBefore = tokens.filter((token) => token.end <= range.start).at(-2);
    const maybeField = resolveLocalQueryField(source, tokenBefore?.text);
    const maybePriorField = resolveLocalQueryField(source, twoBefore?.text);
    if (maybeField && !maybeField.operators.includes(active?.lower)) {
      suggestions.push(...maybeField.operators.map((operator) => withQueryReplacement({
        label: operator,
        kind: 'operator',
        insertText: `${operator} `,
        detail: `${maybeField.name} operator`,
        score: 100,
      }, range.start, range.end)));
    } else if (maybePriorField?.type === 'date' && maybePriorField.operators.includes(tokenBefore?.lower)) {
      suggestions.push(...LOCAL_DATE_VALUE_SUGGESTIONS.map((label, rank) => withQueryReplacement({
        label,
        kind: 'value',
        insertText: label,
        detail: maybePriorField.name,
        score: 100 - rank,
      }, range.start, range.end)));
    } else if (maybePriorField && maybePriorField.values?.length && maybePriorField.operators.includes(tokenBefore?.lower)) {
      suggestions.push(...maybePriorField.values.map((value) => withQueryReplacement({
        label: value,
        kind: 'value',
        insertText: `"${value}"`,
        detail: maybePriorField.name,
        score: 100,
      }, range.start, range.end)));
    } else {
      suggestions.push(...localFieldSuggestions(source, range.start, range.end));
      suggestions.push(...LOCAL_LOGICAL_SUGGESTIONS.map((item) => withQueryReplacement(item, range.start, range.end)));
    }
  } else if (stageToken?.lower === 'sort' || stageToken?.lower === 'order') {
    suggestions.push(...localFieldSuggestions(source, range.start, range.end).map((item) => ({
      ...item,
      kind: 'sort-field',
      detail: `Sort by ${item.detail}`,
    })));
    suggestions.push(...['asc', 'desc'].map((direction) => withQueryReplacement({
      label: direction,
      kind: 'direction',
      insertText: direction,
      detail: 'Sort direction',
      score: 75,
    }, range.start, range.end)));
  } else if (previous?.type === 'identifier' && QUERY_SOURCES.has(previous.lower)) {
    suggestions.push(withQueryReplacement({ label: '|', kind: 'keyword', insertText: '| ', detail: 'Start query pipeline', score: 100 }, range.start, range.end));
  }

  suggestions = filterLocalSuggestionsByPrefix(suggestions, range.prefix)
    .sort((left, right) => (right.score || 0) - (left.score || 0))
    .slice(0, 12);
  return {
    suggestions,
    diagnostics: [],
    warnings: [],
    context: {
      source,
      stage: stageToken?.lower || '',
      replacementStart: range.start,
      replacementEnd: range.end,
      mode: 'local',
    },
  };
}

export function createListingsViewer(config = {}) {
  const state = {
    q: queryParamFromUrl(),
    limit: 25,
    currentLimit: 25,
    total: 0,
    rows: [],
    queryFields: [],
    selectedSnapshotListingId: '',
    selectedIds: [],
    selectMode: false,
    columnPrefs: loadColumnPrefs(COLUMNS),
    bulkSelectedIds: new Set(),
    resolveGroups: [],
    resolveGroupsCanWrite: false,
    selectedBacklogIds: [],
    selectedPovOrderIds: [],
    queryCompletionTimer: null,
    queryCompletionSeq: 0,
    resultStatsRequestId: 0,
    querySuggestions: [],
    querySuggestionIndex: -1,
    queryDiagnostics: [],
    queryAssistMode: 'local',
    queryMode: 'editor',
    resolveQueueIds: [],
    resolveQueueItems: [],
    resolveQueueEvents: [],
    resolveQueueCounts: {},
    resolveQueueAvailable: true,
    backlogRows: [],
    selectedBacklogQueueIds: [],
    suppressSelectionPreview: false,
    savedQueries: [],
    hideQueuedResolve: true,
    resolving: false,
    resolveMessage: 'Resolve queue is ready.',
    resolveProcessId: '',
    resolvePollTimer: null,
    resolvePollInFlight: false,
    resolveControlsSignature: '',
    lastResultMeta: null,
    cachedResultStatsKey: '',
    cachedResultStats: null,
    savedQueriesLoaded: false,
    table: null,
  };

  const els = {
    resultsMeta: document.getElementById('resultsMeta'),
    toggleSelectModeButton: document.getElementById('toggleSelectModeButton'),
    resultsSelectionControls: document.getElementById('resultsSelectionControls'),
    selectPageListingsButton: document.getElementById('selectPageListingsButton'),
    clearSelectedListingsButton: document.getElementById('clearSelectedListingsButton'),
    selectedListingsCount: document.getElementById('selectedListingsCount'),
    resultsResolveSelectedButton: document.getElementById('resultsResolveSelectedButton'),
    resultsResolveFilteredButton: document.getElementById('resultsResolveFilteredButton'),
    bulkResolveScope: document.getElementById('bulkResolveScope'),
    bulkResolveLimit: document.getElementById('bulkResolveLimit'),
    resultsBulkMatchCount: document.getElementById('resultsBulkMatchCount'),
    bulkScheduleToggleButton: document.getElementById('bulkScheduleToggleButton'),
    bulkSchedulePopover: document.getElementById('bulkSchedulePopover'),
    columnsToggleButton: document.getElementById('columnsToggleButton'),
    columnsPopover: document.getElementById('columnsPopover'),
    bulkScheduleQueryPreview: document.getElementById('bulkScheduleQueryPreview'),
    bulkScheduleLabelInput: document.getElementById('bulkScheduleLabelInput'),
    bulkScheduleIntervalSelect: document.getElementById('bulkScheduleIntervalSelect'),
    bulkScheduleCancelButton: document.getElementById('bulkScheduleCancelButton'),
    resultsBulkBar: document.getElementById('resultsBulkBar'),
    resultsBulkHandle: document.getElementById('resultsBulkHandle'),
    resultsBulkHandleCount: document.getElementById('resultsBulkHandleCount'),
    resultsBulkClose: document.getElementById('resultsBulkClose'),
    resultsBulkStatus: document.getElementById('resultsBulkStatus'),
    resolveGroupsList: document.getElementById('resolveGroupsList'),
    refreshResolveGroupsButton: document.getElementById('refreshResolveGroupsButton'),
    queryResultDetailDialog: document.getElementById('queryResultDetailDialog'),
    queryResultDetailMeta: document.getElementById('queryResultDetailMeta'),
    queryResultDetailQuery: document.getElementById('queryResultDetailQuery'),
    queryResultDetailHighlight: document.getElementById('queryResultDetailHighlight'),
    queryResultChart: document.getElementById('queryResultChart'),
    queryResultDetailTableBody: document.getElementById('queryResultDetailTableBody'),
    queryResultDetailWarning: document.getElementById('queryResultDetailWarning'),
    queryResultCopyButton: document.getElementById('queryResultCopyButton'),
    queryResultDetailCloseButton: document.getElementById('queryResultDetailCloseButton'),
    queryEditor: document.getElementById('queryEditor'),
    queryHighlight: document.getElementById('queryHighlight'),
    queryAutocomplete: document.getElementById('queryAutocomplete'),
    queryDiagnostics: document.getElementById('queryDiagnostics'),
    queryAssistMessage: document.getElementById('queryAssistMessage'),
    queryModeButtons: Array.from(document.querySelectorAll('[data-query-mode]')),
    queryModePanes: Array.from(document.querySelectorAll('[data-query-pane]')),
    queryFieldSelect: document.getElementById('queryFieldSelect'),
    queryOperatorSelect: document.getElementById('queryOperatorSelect'),
    queryValueInput: document.getElementById('queryValueInput'),
    queryJoinSelect: document.getElementById('queryJoinSelect'),
    listingsMain: document.getElementById('listingsMain'),
    snapshotPanel: document.getElementById('snapshotPanel'),
    snapshotTitle: document.getElementById('snapshotTitle'),
    snapshotMeta: document.getElementById('snapshotMeta'),
    snapshotImageWrap: document.getElementById('snapshotImageWrap'),
    snapshotResolveStatus: document.getElementById('snapshotResolveStatus'),
    snapshotKpis: document.getElementById('snapshotKpis'),
    snapshotDetails: document.getElementById('snapshotDetails'),
    snapshotLinks: document.getElementById('snapshotLinks'),
    listingStatusTools: document.getElementById('listingStatusTools'),
    listingLimitSelect: document.getElementById('listingLimitSelect'),
    queueSelectedButton: document.getElementById('queueSelectedButton'),
    resolveQueuedButton: document.getElementById('resolveQueuedButton'),
    clearResolveQueueButton: document.getElementById('clearResolveQueueButton'),
    hideQueuedResolveCheckbox: document.getElementById('hideQueuedResolveCheckbox'),
    resolveSelectedButton: document.getElementById('resolveSelectedButton'),
    resolveCurrentButton: document.getElementById('resolveCurrentButton'),
    manualListingUrl: document.getElementById('manualListingUrl'),
    manualListingFetchNow: document.getElementById('manualListingFetchNow'),
    manualListingAddButton: document.getElementById('manualListingAddButton'),
    addUrlsForm: document.getElementById('addUrlsForm'),
    addUrlsInput: document.getElementById('addUrlsInput'),
    addUrlsForce: document.getElementById('addUrlsForce'),
    addUrlsButton: document.getElementById('addUrlsButton'),
    addUrlsResult: document.getElementById('addUrlsResult'),
    manualListingAddBacklogButton: document.getElementById('manualListingAddBacklogButton'),
    manualListingDialog: document.getElementById('manualListingDialog'),
    manualListingForm: document.getElementById('manualListingForm'),
    manualListingDialogUrl: document.getElementById('manualListingDialogUrl'),
    manualListingDialogFetchNow: document.getElementById('manualListingDialogFetchNow'),
    manualListingDialogStatus: document.getElementById('manualListingDialogStatus'),
    manualListingDialogAddButton: document.getElementById('manualListingDialogAddButton'),
    listingResolveMeta: document.getElementById('listingResolveMeta'),
    resolveQueuePanel: document.getElementById('resolveQueuePanel'),
    resolveQueueAuditPanel: document.getElementById('resolveQueueAuditPanel'),
    backlogMeta: document.getElementById('backlogMeta'),
    backlogStatusFilter: document.getElementById('backlogStatusFilter'),
    backlogSourceFilter: document.getElementById('backlogSourceFilter'),
    backlogKeywordFilter: document.getElementById('backlogKeywordFilter'),
    backlogOrder: document.getElementById('backlogOrder'),
    backlogSeenTimeField: document.getElementById('backlogSeenTimeField'),
    backlogSeenAfter: document.getElementById('backlogSeenAfter'),
    backlogSeenBefore: document.getElementById('backlogSeenBefore'),
    backlogMaxAttempts: document.getElementById('backlogMaxAttempts'),
    backlogRetryDelaySeconds: document.getElementById('backlogRetryDelaySeconds'),
    refreshBacklogButton: document.getElementById('refreshBacklogButton'),
    queueBacklogSelectedButton: document.getElementById('queueBacklogSelectedButton'),
    queueBacklogVisibleButton: document.getElementById('queueBacklogVisibleButton'),
  };
  state.savedQueries = loadSavedQueries();
  setQueryControlValue(state.q);
  setQueryMode(state.queryMode);
  syncSavedQuerySelect(state.q);

  function activeQueryControl() {
    return els.queryEditor;
  }

  function getQueryControlValue() {
    return activeQueryControl()?.value || '';
  }

  function highlightQueryText(value) {
    const pattern = /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'|(==|!=|<=|>=|=~|!~|\.\.|\||[(),<>])|\b(where|sort|by|take|skip|summarize|count|and|or|not|in|between|contains|startswith|endswith|has|listings|events|workers|recommendations|history|trade|trades|trade_history|asc|desc)\b|-?\d+(?:\.\d+)?|[A-Za-z_][\w.]*/gi;
    let cursor = 0;
    let output = '';
    const text = String(value || '');
    for (const match of text.matchAll(pattern)) {
      output += escapeHtml(text.slice(cursor, match.index));
      const token = match[0];
      const lower = token.toLowerCase();
      const klass = token.startsWith('"') || token.startsWith("'") ? 'string'
        : /^-?\d/.test(token) ? 'number'
          : ['|', '==', '!=', '<=', '>=', '=~', '!~', '..', '(', ')', ',', '<', '>'].includes(token) ? 'operator'
            : ['where', 'sort', 'by', 'take', 'skip', 'summarize', 'count', 'and', 'or', 'not', 'in', 'between', 'contains', 'startswith', 'endswith', 'has', 'asc', 'desc'].includes(lower) ? 'keyword'
              : ['listings', 'events', 'workers', 'recommendations', 'history', 'trade', 'trades', 'trade_history'].includes(lower) ? 'source'
                : 'field';
      output += `<span class="query-token-${klass}">${escapeHtml(token)}</span>`;
      cursor = match.index + token.length;
    }
    output += escapeHtml(text.slice(cursor));
    return output + (text.endsWith('\n') ? ' ' : '');
  }

  function renderQueryHighlight() {
    if (!els.queryHighlight) return;
    const value = els.queryEditor?.value || '';
    els.queryHighlight.innerHTML = value ? highlightQueryText(value) : '';
  }

  function setQueryControlValue(value, source = null) {
    const text = String(value || '');
    if (source !== els.queryInput && els.queryInput) {
      els.queryInput.value = text.replace(/\s*\n\s*/g, ' ').trim();
    }
    if (source !== els.queryEditor && els.queryEditor) {
      els.queryEditor.value = text;
    }
    renderQueryHighlight();
  }

  function setQueryMode(mode) {
    state.queryMode = mode === 'line' ? 'line' : 'editor';
    localStorage.setItem('marketplace-query-mode', state.queryMode);
    for (const button of els.queryModeButtons || []) {
      button.classList.toggle('active', button.dataset.queryMode === state.queryMode);
    }
    for (const pane of els.queryModePanes || []) {
      const active = pane.dataset.queryPane === state.queryMode;
      pane.classList.toggle('active', active);
      if ('hidden' in pane) pane.hidden = !active;
    }
    setQueryControlValue(getQueryControlValue());
    renderQueryAssist();
  }

  function normalizeSavedQuery(item, fallbackId) {
    const label = String(item?.label || '').trim();
    const query = String(item?.query || '').trim();
    if (!label || !query) return null;
    return {
      id: String(item?.id || fallbackId || `custom-${Date.now()}`).trim(),
      label,
      query,
      source: item?.source === 'default' ? 'default' : item?.source === 'server' ? 'server' : 'custom',
      showInOverview: item?.showInOverview === true,
    };
  }

  function loadCustomSavedQueries() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SAVED_QUERY_STORAGE_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item, index) => normalizeSavedQuery(item, `custom-${index}`))
        .filter(Boolean)
        .map((item) => ({ ...item, source: 'custom' }));
    } catch (_error) {
      return [];
    }
  }

  function loadSavedQueries() {
    let overview = {};
    try {
      overview = JSON.parse(localStorage.getItem(SAVED_QUERY_OVERVIEW_STORAGE_KEY) || '{}') || {};
    } catch (_error) {
      overview = {};
    }
    return [
      ...DEFAULT_SAVED_QUERIES.map((item) => ({
        ...item,
        showInOverview: overview[item.id] === true,
      })),
      ...loadCustomSavedQueries(),
    ];
  }

  function mergeSavedQueries(nextQueries) {
    const byId = new Map();
    for (const item of state.savedQueries) byId.set(item.id, item);
    for (const item of nextQueries.map((query, index) => normalizeSavedQuery(query, `server-${index}`)).filter(Boolean)) {
      byId.set(item.id, { ...item, source: 'server' });
    }
    state.savedQueries = [...byId.values()];
    state.savedQueriesLoaded = true;
    renderSavedQueryOptions();
  }

  async function ensureSavedQueriesLoaded() {
    if (state.savedQueriesLoaded) return state.savedQueries;
    const payload = await fetchJson('/api/saved-queries');
    mergeSavedQueries(payload.queries || []);
    return state.savedQueries;
  }

  // after a bulk edit (the saved-views YAML): the server's views replace the ones held here,
  // so a removed view goes and the order is the server's
  async function reloadSavedQueries() {
    const payload = await fetchJson('/api/saved-queries');
    state.savedQueries = state.savedQueries.filter((item) => item.source !== 'server');
    state.savedQueriesLoaded = false;
    mergeSavedQueries(payload.queries || []);
    return state.savedQueries;
  }

  function upsertSavedQueryInState(query) {
    const item = normalizeSavedQuery(query, query?.id || query?.query_id);
    if (!item) return null;
    const serverItem = { ...item, source: 'server' };
    state.savedQueries = [
      serverItem,
      ...state.savedQueries.filter((candidate) => candidate.id !== serverItem.id),
    ];
    state.savedQueriesLoaded = true;
    renderSavedQueryOptions();
    return serverItem;
  }

  function persistDefaultSavedQueryOverview() {
    try {
      const overview = Object.fromEntries(state.savedQueries
        .filter((item) => item.source === 'default' && item.showInOverview === true)
        .map((item) => [item.id, true]));
      localStorage.setItem(SAVED_QUERY_OVERVIEW_STORAGE_KEY, JSON.stringify(overview));
    } catch (_error) {
      alert('Saved query display settings could not be updated in this browser.');
    }
  }

  function persistCustomSavedQueries() {
    try {
      const customQueries = state.savedQueries
        .filter((item) => item.source === 'custom')
        .map(({ id, label, query, showInOverview }) => ({ id, label, query, showInOverview: showInOverview === true }));
      localStorage.setItem(SAVED_QUERY_STORAGE_KEY, JSON.stringify(customQueries));
    } catch (_error) {
      alert('Saved queries could not be updated in this browser.');
    }
  }

  function renderSavedQueryOptions() {
    config.onSavedQueriesChanged?.();
  }

  function selectedSavedQuery() {
    const query = getQueryControlValue().trim();
    return state.savedQueries.find((item) => item.query.trim() === query && item.source === 'custom')
      || state.savedQueries.find((item) => item.query.trim() === query)
      || null;
  }

  function syncSavedQuerySelect(query) {
    void query;
  }

  async function saveCurrentQuery(options = {}) {
    const query = getQueryControlValue().trim();
    if (!query) {
      alert('Enter a query before saving it.');
      return null;
    }
    const selected = selectedSavedQuery();
    const defaultName = selected?.source === 'custom'
      ? selected.label
      : query.slice(0, 48);
    const label = window.prompt('Name this saved query:', defaultName)?.trim();
    if (!label) return null;
    if (state.savedQueries.some((item) => item.source === 'default' && item.label.toLowerCase() === label.toLowerCase())) {
      alert('Built-in saved query names are reserved. Choose another name.');
      return null;
    }
    const existing = state.savedQueries.find((item) => item.source !== 'default' && item.label.toLowerCase() === label.toLowerCase());
    if (existing && !window.confirm(`Replace saved query "${label}"?`)) return null;
    if (!existing && !window.confirm(`Save query "${label}"?`)) return null;
    const showInOverview = options.defaultShowInOverview === true
      ? true
      : existing?.showInOverview === true;
    const payload = await fetchJson('/api/saved-queries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: existing?.source === 'server' ? existing.id : '',
        label,
        query,
        showInOverview,
      }),
    });
    const saved = upsertSavedQueryInState(payload.query);
    syncSavedQuerySelect(query);
    return saved;
  }

  function deleteSelectedSavedQuery() {
    const selected = selectedSavedQuery();
    if (!selected) {
      alert('Choose a saved query to delete.');
      return;
    }
    if (selected.source !== 'custom') {
      alert('Built-in saved queries cannot be deleted.');
      return;
    }
    if (!window.confirm(`Delete saved query "${selected.label}"?`)) return;
    state.savedQueries = state.savedQueries.filter((item) => item.id !== selected.id);
    persistCustomSavedQueries();
    renderSavedQueryOptions();
  }

  function syncQueryFromControl(control) {
    setQueryControlValue(control?.value || '', control);
    renderQueryHighlight();
  }

  function formatQueryText(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const compact = text.replace(/\s+/g, ' ');
    const parts = compact.split('|').map((part) => part.trim()).filter(Boolean);
    if (parts.length <= 1) return compact;
    return [parts[0], ...parts.slice(1).map((part) => `| ${part}`)].join('\n');
  }

  async function copyCurrentQuery() {
    const query = getQueryControlValue().trim();
    if (!query) return;
    await copyText(query);
    state.queryDiagnostics = [{ severity: 'info', message: 'Query copied.' }];
    renderQueryAssist();
  }

  async function copyText(text) {
    const value = String(text || '');
    if (!value) return;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const control = activeQueryControl();
      control?.focus();
      control?.select();
      document.execCommand('copy');
    }
  }

  function queuedExclusionIds() {
    if (!state.hideQueuedResolve) return [];
    return [...new Set([
      ...(state.activeResolveIds || []),
      ...state.resolveQueueItems.filter((item) => item.status === 'queued').map((item) => item.listing_id),
    ].filter(Boolean))];
  }

  function buildListingsUrl(params = {}) {
    const page = Math.max(1, Number.parseInt(params.page, 10) || 1);
    const size = Math.max(1, Number.parseInt(params.size, 10) || state.limit);
    const offset = (page - 1) * size;
    const urlParams = new URLSearchParams({
      q: state.q,
      limit: String(size),
      offset: String(offset),
    });
    const sorters = Array.isArray(params.sorters)
      ? params.sorters
      : Array.isArray(params.sort)
        ? params.sort
        : [];
    const sorter = sorters[0] || null;
    const sort = sorter ? SORT_BY_FIELD[sorter.field] : '';
    if (sort) {
      urlParams.set('sort', sort);
      urlParams.set('sortDir', sorter.dir === 'asc' ? 'asc' : 'desc');
    }
    for (const listingId of queuedExclusionIds()) {
      urlParams.append('excludeListingId', listingId);
    }
    return apiUrl(`/api/listings?${urlParams.toString()}`);
  }

  function buildListingsStatsUrl() {
    const urlParams = new URLSearchParams({
      q: state.q,
    });
    for (const listingId of queuedExclusionIds()) {
      urlParams.append('excludeListingId', listingId);
    }
    return apiUrl(`/api/listings/stats?${urlParams.toString()}`);
  }

  function listingsStatsKey() {
    return JSON.stringify({
      q: state.q || '',
      excludeListingIds: queuedExclusionIds().sort(),
    });
  }

  async function requestListings(_url, _config, params) {
    const size = Math.max(1, Number.parseInt(params?.size, 10) || state.limit);
    const payload = await fetchJson(buildListingsUrl(params));
    state.rowsLoaded = true;
    state.total = payload.total;
    state.rows = await enrichRowsWithResolverStatus(payload.rows || []);
    renderMeta(payload);
    if (state.lastResultMeta?.resultStatsPending) {
      refreshQueryResultStats();
    }
    const selectedSnapshot = state.rows.find((row) => row.listing_id === state.selectedSnapshotListingId);
    if (selectedSnapshot) {
      renderSnapshotPanel(selectedSnapshot);
    } else if (state.selectedSnapshotListingId) {
      renderSnapshotPanel(null);
    }
    return {
      data: state.rows,
      last_page: Math.max(1, Math.ceil(state.total / size)),
      last_row: state.total,
    };
  }

  async function enrichRowsWithResolverStatus(rows) {
    const ids = [...new Set((rows || []).map((row) => row.listing_id).filter(Boolean))];
    if (!ids.length) return rows || [];
    const params = new URLSearchParams();
    ids.forEach((listingId) => params.append('listingId', listingId));
    try {
      const payload = await fetchJson(`/api/listings/resolver-status?${params.toString()}`);
      return mergeResolverStatuses(rows, payload.items || []);
    } catch (_error) {
      return rows || [];
    }
  }

  // A click on a listing row reaches the cell, the row and Tabulator's row event: act on it
  // once. While selecting, anywhere on the row marks it (never opens it); otherwise it opens
  // the listing's details. Buttons, links and the checkbox itself do their own thing.
  const handledRowClicks = new WeakSet();
  function activateListingRow(event, data) {
    if (event) {
      if (handledRowClicks.has(event)) return;
      handledRowClicks.add(event);
      if (isInteractiveTableTarget(event.target)) return;
    }
    const listingId = data?.listing_id || '';
    if (state.selectMode) {
      if (listingId) toggleBulkListingSelection(listingId);
      return;
    }
    renderSnapshotPanel(data);
  }

  function resizeListingsTable() {
    if (!state.table) return;
    state.table.redraw?.(true);
  }

  function renderHead() {
    if (state.table) return;
    state.table = new Tabulator('#listingsTable', {
      ajaxRequestFunc: requestListings,
      layout: 'fitColumns',
      responsiveLayout: 'hide',
      placeholder: 'Listings matching the current query appear here.',
      pagination: true,
      paginationMode: 'remote',
      paginationSize: state.limit,
      paginationSizeSelector: [25, 50, 100, 200],
      paginationCounter: 'rows',
      sortMode: 'remote',
      selectableRows: false,
      columnHeaderSortMulti: false,
      // drag a header to reorder, drag its edge to resize: both are remembered (Columns)
      movableColumns: true,
      resizableColumnFit: true,
      rowFormatter: (row) => {
        const listingId = row.getData()?.listing_id || '';
        const element = row.getElement();
        if (listingId) {
          element.dataset.listingId = listingId;
        } else {
          delete element.dataset.listingId;
        }
        element.classList.toggle('is-last-opened', Boolean(listingId && listingId === state.lastOpenedListingId));
        element.classList.toggle('is-bulk-selected', Boolean(listingId && state.bulkSelectedIds.has(listingId)));
        element.onclick = (event) => activateListingRow(event, row.getData() || null);
      },
      columns: applyColumnPrefs(COLUMNS, state.columnPrefs),
    });
    state.table.on('columnMoved', () => {
      const order = state.table.getColumns().map((column) => column.getField()).filter((field) => field && field !== '_bulk_select');
      updateColumnPrefs({ ...state.columnPrefs, order }, { apply: false });
    });
    state.table.on('columnResized', (column) => {
      const field = column.getField();
      if (!field || field === '_bulk_select') return;
      updateColumnPrefs({ ...state.columnPrefs, widths: { ...state.columnPrefs.widths, [field]: Math.round(column.getWidth()) } }, { apply: false });
    });
    state.table.on('rowClick', (event, row) => activateListingRow(event, row.getData() || null));
    // ?open=<listing id> (links from the Live browser page): show that listing's details
    // once it is among the loaded rows, then forget the parameter.
    state.table.on('dataProcessed', () => {
      const params = new URLSearchParams(window.location.search);
      const openId = params.get('open');
      if (!openId) return;
      const row = state.table.getRows().find((candidate) => candidate.getData()?.listing_id === openId);
      if (!row) return;
      renderSnapshotPanel(row.getData());
      const next = new URL(window.location.href);
      next.searchParams.delete('open');
      window.history.replaceState(null, '', `${next.pathname}${next.search}${next.hash}`);
    });
    state.table._marketplaceViewer = {
      showSnapshot: renderSnapshotPanel,
      activateRow: activateListingRow,
      resolveListing: resolveListing,
      suppressNextSelectionPreview: () => {
        state.suppressSelectionPreview = true;
      },
    };
  }

  function renderResultsMetaButton() {
    const meta = state.lastResultMeta || {};
    const warnings = meta.warnings || [];
    const compact = [
      `Showing ${meta.shown || 0} of ${meta.total || 0}`,
      `${meta.elapsedMs || 0}ms`,
      warnings.length ? 'warning' : '',
    ].filter(Boolean).join(' · ');
    const pricePlot = meta.resultStatsPending
      ? renderPendingPriceDistributionHtml()
      : renderCompactPriceDistributionHtml(meta.resultStats || {});
    els.resultsMeta.innerHTML = '<button type="button" class="results-meta-button" id="queryResultMetaButton">'
      + '<span class="results-meta-main">'
        + `<span class="results-meta-text">${escapeHtml(compact)}</span>`
        + (meta.query ? '<span class="results-meta-hint">View query</span>' : '<span class="results-meta-hint">View details</span>')
      + '</span>'
      + pricePlot
      + '</button>';
    document.getElementById('queryResultMetaButton')?.addEventListener('click', openQueryResultDetail);
    syncResultsBulkBar();
  }

  function buildBulkSelectColumn() {
    return {
      title: '',
      field: '_bulk_select',
      width: 38,
      hozAlign: 'center',
      headerHozAlign: 'center',
      headerSort: false,
      frozen: true,
      responsive: 0,
      formatter: (cell) => {
        const listingId = cell.getRow().getData()?.listing_id || '';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'listing-row-checkbox';
        input.checked = Boolean(listingId && state.bulkSelectedIds.has(listingId));
        input.setAttribute('aria-label', `Select listing ${listingId}`);
        input.addEventListener('click', (event) => {
          event.stopPropagation();
          if (listingId) toggleBulkListingSelection(listingId, input.checked);
        });
        return input;
      },
    };
  }

  function syncBulkRowVisuals() {
    if (!state.table) return;
    for (const row of state.table.getRows?.() || []) {
      const listingId = row.getData()?.listing_id || '';
      const selected = Boolean(listingId && state.bulkSelectedIds.has(listingId));
      const el = row.getElement?.();
      if (el) {
        el.classList.toggle('is-bulk-selected', selected);
        const box = el.querySelector('.listing-row-checkbox');
        if (box) box.checked = selected;
      }
    }
  }

  function syncResultsBulkBar() {
    const selectedCount = state.bulkSelectedIds.size;
    const total = Number(state.total || 0);
    const cap = Number(els.bulkResolveLimit?.value || 50);
    const filteredTarget = Math.min(total, cap);
    if (els.resultsBulkMatchCount) {
      els.resultsBulkMatchCount.textContent = `${total.toLocaleString()} match`;
    }
    if (els.toggleSelectModeButton) {
      els.toggleSelectModeButton.textContent = state.selectMode ? 'Done selecting' : 'Pick rows to resolve';
      els.toggleSelectModeButton.setAttribute('aria-pressed', String(state.selectMode));
    }
    if (els.resultsSelectionControls) {
      els.resultsSelectionControls.hidden = !state.selectMode;
    }
    if (els.selectedListingsCount) {
      els.selectedListingsCount.textContent = state.selectMode ? `${selectedCount} selected` : '';
    }
    // the drawer tab (phones) says how many are selected while selecting
    if (els.resultsBulkHandleCount) {
      els.resultsBulkHandleCount.hidden = !(state.selectMode && selectedCount > 0);
      els.resultsBulkHandleCount.textContent = String(selectedCount);
    }
    if (els.resultsResolveSelectedButton) {
      els.resultsResolveSelectedButton.disabled = state.resolving || selectedCount === 0;
      els.resultsResolveSelectedButton.textContent = selectedCount > 0 ? `Resolve ${selectedCount} selected` : 'Tick rows to resolve';
    }
    if (els.resultsResolveFilteredButton) {
      els.resultsResolveFilteredButton.disabled = state.resolving || total === 0;
      els.resultsResolveFilteredButton.textContent = total > 0
        ? (total > cap ? `Resolve ${filteredTarget} of ${total.toLocaleString()}` : `Resolve all ${total}`)
        : 'Nothing to resolve';
    }
    if (els.bulkScheduleToggleButton) {
      els.bulkScheduleToggleButton.disabled = state.resolving;
    }
  }

  // Columns: which show, their order and widths, kept in this browser (listing-columns.js).
  function updateColumnPrefs(next, { apply = true } = {}) {
    state.columnPrefs = next;
    saveColumnPrefs(next);
    if (apply) applyColumnsToTable();
    renderColumnsPanel();
  }

  function applyColumnsToTable() {
    if (!state.table) return;
    // rebuilding the columns re-renders the rows: hold the area's height and the reader's
    // place so the page does not jump while columns are being arranged
    const pane = els.resultsBulkBar?.closest('.listings-table-pane');
    const y = window.scrollY;
    if (pane) {
      pane.style.minHeight = `${pane.offsetHeight}px`;
      clearTimeout(applyColumnsToTable.release);
      applyColumnsToTable.release = setTimeout(() => { pane.style.minHeight = ''; }, 600);
    }
    state.table.setColumns(applyColumnPrefs(COLUMNS, state.columnPrefs));
    if (window.scrollY !== y) window.scrollTo(0, y);
    if (state.selectMode) state.table.addColumn(buildBulkSelectColumn(), true, 'title').catch(() => {});
  }

  function renderColumnsPanel() {
    const panel = els.columnsPopover;
    if (!panel || panel.hidden) return;
    const titleOf = new Map(COLUMNS.map((column) => [column.field, column.title]));
    const { order, hidden } = state.columnPrefs;
    const shown = order.filter((field) => !hidden.has(field)).length;
    panel.innerHTML = '<div class="results-popover-title">Columns</div>'
      + `<div class="process-meta">${shown} of ${order.length} shown · drag a header to move it, its edge to resize</div>`
      + '<ol class="column-prefs-list">'
      + order.map((field, index) => {
        const locked = isLockedColumn(field);
        const name = escapeHtml(titleOf.get(field) || field);
        return `<li class="column-prefs-item${hidden.has(field) ? ' is-hidden' : ''}" data-field="${escapeHtml(field)}">`
          + `<label><input type="checkbox" data-column-show${hidden.has(field) ? '' : ' checked'}${locked ? ' disabled' : ''}> ${name}</label>`
          + `<button type="button" class="secondary column-prefs-move" data-column-move="-1" aria-label="Move ${name} up"${locked || index <= 1 ? ' disabled' : ''}>↑</button>`
          + `<button type="button" class="secondary column-prefs-move" data-column-move="1" aria-label="Move ${name} down"${locked || index === order.length - 1 ? ' disabled' : ''}>↓</button>`
          + '</li>';
      }).join('')
      + '</ol>'
      + '<div class="results-popover-actions"><button type="button" class="secondary" data-column-reset>Reset to default</button></div>';
  }

  function closeBulkPopovers() {
    if (els.columnsPopover) els.columnsPopover.hidden = true;
    if (els.columnsToggleButton) els.columnsToggleButton.setAttribute('aria-expanded', 'false');
    if (els.bulkSchedulePopover) els.bulkSchedulePopover.hidden = true;
    if (els.bulkScheduleToggleButton) els.bulkScheduleToggleButton.setAttribute('aria-expanded', 'false');
  }

  async function saveResolveQuerySchedule(event) {
    event.preventDefault();
    const scope = els.bulkResolveScope?.value || 'unresolved';
    const maxItems = Number(els.bulkResolveLimit?.value || 50);
    const intervalSeconds = Number(els.bulkScheduleIntervalSelect?.value || 1800);
    const label = String(els.bulkScheduleLabelInput?.value || '').trim()
      || (state.q ? `Resolve: ${state.q.slice(0, 60)}` : `Resolve filtered (${maxItems})`);
    closeBulkPopovers();
    setResultsBulkStatus('Saving resolve schedule…');
    try {
      const result = await fetchJson('/api/task-schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'resolve_query',
          query: state.q || '',
          scope,
          maxItems,
          label,
          intervalSeconds,
        }),
      });
      const schedId = result?.schedule?.id || '';
      setResultsBulkStatus(`Scheduled "${label}" (every ${Math.round(intervalSeconds / 60)}m).`, '', '#/tasks');
      if (schedId) void loadResolveGroups();
    } catch (error) {
      setResultsBulkStatus(`Schedule failed: ${error.message}`);
    }
  }

  // The bulk actions live at the right of the table, opened and folded from a tab.
  // Phones: a drawer over the page that closes after use. Wider screens: a column docked
  // beside the table that stays in view while scrolling; folded or not is remembered.
  const bulkDrawerQuery = window.matchMedia?.('(max-width: 720px)');
  const isBulkDrawer = () => Boolean(bulkDrawerQuery?.matches);
  const BULK_DOCK_KEY = 'marketplace.listingActionsFolded.v1';
  const readDockFolded = () => { try { return localStorage.getItem(BULK_DOCK_KEY) === '1'; } catch (_error) { return false; } };
  // An item open beside the list leaves the list little room: the sidebar folds while it is,
  // and opening it from its tab lasts until the item closes (the saved choice is untouched).
  const splitViewQuery = window.matchMedia?.('(min-width: 1180px)');
  const besideItem = () => Boolean(splitViewQuery?.matches)
    && Boolean(els.listingsMain?.classList.contains('snapshot-open'))
    && !document.body.classList.contains('listing-standalone-page');
  let dockOpenedBesideItem = false;
  function syncBulkDock({ resize = true } = {}) {
    const pane = els.resultsBulkBar?.closest('.listings-table-pane');
    const folded = !isBulkDrawer() && (besideItem() ? !dockOpenedBesideItem : readDockFolded());
    // the table re-renders at its new width; hold the area's height meanwhile so the page
    // does not briefly shrink and throw the reader back to the top
    const changed = Boolean(pane) && pane.classList.contains('bulk-folded') !== folded;
    if (pane && resize && changed) {
      pane.style.minHeight = `${pane.offsetHeight}px`;
      clearTimeout(syncBulkDock.release);
      syncBulkDock.release = setTimeout(() => { pane.style.minHeight = ''; }, 600);
    }
    pane?.classList.toggle('bulk-folded', folded);
    if (!isBulkDrawer()) els.resultsBulkHandle?.setAttribute('aria-expanded', String(!folded));
    // the table's width changes with the column
    // refit the columns to the new width; keep the reader where they were on the page
    if (resize && changed && state.rowsLoaded) {
      requestAnimationFrame(() => {
        const y = window.scrollY;
        state.table?.redraw?.();
        if (window.scrollY !== y) window.scrollTo(0, y);
      });
    }
  }
  function setBulkDrawer(open) {
    if (!isBulkDrawer()) {
      if (besideItem()) dockOpenedBesideItem = Boolean(open);
      else try { localStorage.setItem(BULK_DOCK_KEY, open ? '0' : '1'); } catch (_error) { /* private mode */ }
      if (!open) closeBulkPopovers();
      syncBulkDock();
      return;
    }
    const next = Boolean(open);
    els.resultsBulkBar?.classList.toggle('is-open', next);
    els.resultsBulkHandle?.setAttribute('aria-expanded', String(next));
    if (!next) closeBulkPopovers();
  }
  const isBulkOpen = () => (isBulkDrawer()
    ? Boolean(els.resultsBulkBar?.classList.contains('is-open'))
    : !els.resultsBulkBar?.closest('.listings-table-pane')?.classList.contains('bulk-folded'));

  function setResultsBulkStatus(message = '', groupId = '', tasksHash = '') {
    if (!els.resultsBulkStatus) return;
    if (!message) {
      els.resultsBulkStatus.hidden = true;
      els.resultsBulkStatus.innerHTML = '';
      els.resultsBulkBar?.classList.remove('has-status');
      els.resultsBulkHandle?.classList.remove('has-status');
      return;
    }
    els.resultsBulkStatus.hidden = false;
    els.resultsBulkBar?.classList.add('has-status');
    // a closed drawer shows a dot on its tab: there is news inside
    els.resultsBulkHandle?.classList.add('has-status');
    const actionHtml = groupId
      ? ` <button type="button" class="secondary results-bulk-btn" data-open-resolve-groups>View group ${escapeHtml(groupId)} →</button>`
      : tasksHash
        ? ` <a href="${escapeHtml(tasksHash)}">View in Tasks →</a>`
        : '';
    els.resultsBulkStatus.innerHTML = `${escapeHtml(message)}${actionHtml}`;
    els.resultsBulkStatus.querySelector('[data-open-resolve-groups]')?.addEventListener('click', () => {
      void setListingView('resolveQueueView', { notify: true });
    });
  }

  function toggleBulkListingSelection(listingId, forcedState = null) {
    if (!listingId) return;
    const next = forcedState === null ? !state.bulkSelectedIds.has(listingId) : Boolean(forcedState);
    if (next) state.bulkSelectedIds.add(listingId);
    else state.bulkSelectedIds.delete(listingId);
    syncBulkRowVisuals();
    syncResultsBulkBar();
  }

  function setSelectMode(enabled) {
    const next = Boolean(enabled);
    if (state.selectMode === next) return;
    state.selectMode = next;
    if (!next) state.bulkSelectedIds.clear();
    if (state.table) {
      if (next) {
        state.table.addColumn(buildBulkSelectColumn(), true, 'title').catch(() => {});
      } else {
        state.table.deleteColumn('_bulk_select').catch(() => {});
      }
    }
    syncBulkRowVisuals();
    syncResultsBulkBar();
  }

  function selectCurrentPageListings() {
    for (const row of state.rows || []) {
      if (row?.listing_id) state.bulkSelectedIds.add(row.listing_id);
    }
    syncBulkRowVisuals();
    syncResultsBulkBar();
  }

  async function resolveBulkSelectedFromResults() {
    const listingIds = [...state.bulkSelectedIds];
    if (!listingIds.length) return;
    const scope = els.bulkResolveScope?.value || 'unresolved';
    const label = state.q ? `Selected · ${state.q.slice(0, 50)}` : `Selected (${listingIds.length})`;
    state.resolving = true;
    syncResultsBulkBar();
    setResultsBulkStatus(`Queueing ${listingIds.length} selected listing(s)…`);
    try {
      const result = await fetchJson('/api/listings/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'selected', listingIds, scope, batch: label, groupLabel: label }),
      });
      const queued = Number(result.listingCount || 0);
      const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0;
      setResultsBulkStatus(
        `${result.groupId || 'Group'}: queued ${queued} listing${queued === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped)` : ''}.`,
        result.groupId || '',
      );
      state.bulkSelectedIds.clear();
      syncBulkRowVisuals();
      void loadResolveGroups();
      void reloadResolveTasks({ first: true });
      await loadActiveResolveIds();
    } catch (error) {
      setResultsBulkStatus(`Resolve failed: ${error.message}`);
    } finally {
      state.resolving = false;
      syncResultsBulkBar();
    }
  }

  async function resolveFilteredFromResults() {
    const total = Number(state.total || 0);
    if (!total) return;
    const scope = els.bulkResolveScope?.value || 'unresolved';
    const limit = Number(els.bulkResolveLimit?.value || 50);
    const label = state.q ? `Query: ${state.q.slice(0, 60)}` : `Filtered (${Math.min(total, limit)})`;
    state.resolving = true;
    syncResultsBulkBar();
    setResultsBulkStatus(`Queueing up to ${Math.min(total, limit)} matching listing(s)…`);
    try {
      const result = await fetchJson('/api/listings/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'query',
          query: state.q,
          scope,
          limit,
          batch: label,
          groupLabel: label,
          ...currentSortPayload(),
        }),
      });
      const queued = Number(result.listingCount || 0);
      const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0;
      setResultsBulkStatus(
        `${result.groupId || 'Group'}: queued ${queued} listing${queued === 1 ? '' : 's'}${skipped ? ` (${skipped} skipped)` : ''}.`,
        result.groupId || '',
      );
      void loadResolveGroups();
      void reloadResolveTasks({ first: true });
      await loadActiveResolveIds();
    } catch (error) {
      setResultsBulkStatus(`Resolve failed: ${error.message}`);
    } finally {
      state.resolving = false;
      syncResultsBulkBar();
    }
  }

  async function loadResolveGroups() {
    if (!els.resolveGroupsList) return;
    try {
      const payload = await fetchJson('/api/resolve-groups?limit=25');
      state.resolveGroups = Array.isArray(payload.groups) ? payload.groups : [];
      state.resolveGroupsCanWrite = payload.canWrite === true;
      renderResolveGroups();
    } catch (error) {
      els.resolveGroupsList.innerHTML = `<div class="process-meta">Could not load resolve groups: ${escapeHtml(error.message)}</div>`;
    }
  }

  // redrawn every few seconds: only groups that changed are replaced (stable-table.js), so the
  // list does not flicker and a button keeps focus; the buttons work through one listener
  let resolveGroupsBound = false;
  function bindResolveGroupButtons() {
    if (resolveGroupsBound) return;
    resolveGroupsBound = true;
    els.resolveGroupsList.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-group-cancel], [data-group-retry]');
      if (!btn || btn.disabled) return;
      if (btn.dataset.groupCancel) {
        const groupId = btn.dataset.groupCancel;
        btn.disabled = true;
        try {
          await fetchJson(`/api/resolve-groups/${encodeURIComponent(groupId)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          await loadResolveGroups();
          await reloadResolveTasks();
        } catch (error) {
          alert(error.message || 'Could not cancel group.');
          btn.disabled = false;
        }
      } else {
        const groupId = btn.dataset.groupRetry;
        btn.disabled = true;
        try {
          await fetchJson(`/api/resolve-groups/${encodeURIComponent(groupId)}/retry-failed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          await loadResolveGroups();
          await reloadResolveTasks({ first: true });
        } catch (error) {
          alert(error.message || 'Could not retry failed items.');
          btn.disabled = false;
        }
      }
    });
  }

  function renderResolveGroups() {
    if (!els.resolveGroupsList) return;
    const groups = state.resolveGroups || [];
    if (!groups.length) {
      const empty = '<div class="process-meta">No resolve groups yet. Select listings or click "Resolve filtered" on the Listings tab to start a group.</div>';
      if (els.resolveGroupsList.innerHTML !== empty) els.resolveGroupsList.innerHTML = empty;
      return;
    }
    bindResolveGroupButtons();
    if (els.resolveGroupsList.querySelector(':scope > :not([data-key])')) els.resolveGroupsList.replaceChildren();
    const items = groups.map((group) => {
      const total = Math.max(1, Number(group.total || 0));
      const donePct = Math.round((group.succeeded / total) * 100);
      const runPct = Math.round((group.running / total) * 100);
      const failPct = Math.round((group.failed / total) * 100);
      const activeCount = (group.queued || 0) + (group.running || 0);
      const canWrite = state.resolveGroupsCanWrite;
      return { key: group.groupId, html: '<div class="resolve-group-row">'
        + '<div class="resolve-group-head">'
          + `<div class="resolve-group-title"><span class="resolve-group-ref">${escapeHtml(group.groupId)}</span><span>${escapeHtml(group.label || group.groupId)}</span></div>`
          + '<div class="resolve-group-actions">'
            + (canWrite && activeCount > 0 ? `<button type="button" class="secondary danger" data-group-cancel="${escapeHtml(group.groupId)}">Cancel remaining (${activeCount})</button>` : '')
            + (canWrite && group.failed > 0 ? `<button type="button" class="secondary" data-group-retry="${escapeHtml(group.groupId)}">Retry failed (${group.failed})</button>` : '')
          + '</div>'
        + '</div>'
        + `<div class="resolve-group-meter" aria-hidden="true"><span class="resolve-group-meter-done" style="width:${donePct}%"></span><span class="resolve-group-meter-run" style="width:${runPct}%"></span><span class="resolve-group-meter-fail" style="width:${failPct}%"></span></div>`
        + '<div class="resolve-group-meta">'
          + `<span><strong>${group.succeeded}</strong>/${group.total} done · <strong>${group.running}</strong> running · <strong>${group.queued}</strong> queued${group.failed ? ` · <strong>${group.failed}</strong> failed` : ''}${group.cancelled ? ` · ${group.cancelled} cancelled` : ''}</span>`
          + `<span>${escapeHtml(formatDate(group.updatedAt || group.createdAt))}</span>`
        + '</div>'
        + '</div>' };
    });
    patchKeyedHtml(els.resolveGroupsList, items);
  }

  async function refreshQueryResultStats() {
    const requestId = state.resultStatsRequestId + 1;
    const statsKey = listingsStatsKey();
    state.resultStatsRequestId = requestId;
    try {
      const payload = await fetchJson(buildListingsStatsUrl());
      if (requestId !== state.resultStatsRequestId || !state.lastResultMeta || state.lastResultMeta.statsKey !== statsKey) {
        return;
      }
      const resultStats = payload.resultStats || {};
      state.cachedResultStatsKey = statsKey;
      state.cachedResultStats = resultStats;
      state.lastResultMeta.resultStats = resultStats;
      state.lastResultMeta.resultStatsPending = false;
      state.lastResultMeta.resultStatsElapsedMs = payload.stats?.elapsedMs ?? 0;
      renderResultsMetaButton();
      if (els.queryResultDetailDialog?.open) {
        renderQueryResultDetail();
      }
    } catch (error) {
      if (requestId !== state.resultStatsRequestId || !state.lastResultMeta || state.lastResultMeta.statsKey !== statsKey) {
        return;
      }
      state.lastResultMeta.resultStatsPending = false;
      state.lastResultMeta.resultStatsError = error.message || 'Unable to load result statistics.';
      renderResultsMetaButton();
    }
  }

  function renderMeta(payload = {}) {
    const stats = payload.stats || {};
    const offset = stats.offset ?? 0;
    const warnings = payload.parsedQuery?.warnings || [];
    const hiddenQueued = queuedExclusionIds().length;
    const amounts = new Map();
    for (const row of state.rows) {
      if (row.numeric_price == null || row.numeric_price === '') continue;
      const value = Number(row.numeric_price);
      if (!Number.isFinite(value)) continue;
      const currency = row.price_currency || 'UNK';
      if (!amounts.has(currency)) amounts.set(currency, []);
      amounts.get(currency).push(value);
    }
    const priceByCurrency = [...amounts].map(([currency, values]) => ({
      currency,
      pricedCount: values.length,
      priceMin: Math.min(...values),
      priceMax: Math.max(...values),
      priceAverage: average(values),
      priceMedian: median(values),
      priceHistogram: priceHistogram(values),
    }));
    const pricedCount = priceByCurrency.reduce((count, group) => count + group.pricedCount, 0);
    const pageResultStats = {
      pricedCount,
      unpricedCount: state.rows.length - pricedCount,
      priceByCurrency,
      statusCounts: countBy(state.rows, 'detail_status'),
      sourceCounts: countBy(state.rows, 'source'),
    };
    const statsKey = listingsStatsKey();
    const cachedResultStats = state.cachedResultStatsKey === statsKey ? state.cachedResultStats : null;
    const resultStatsPending = stats.resultStatsDeferred === true && !stats.resultStats && !cachedResultStats;
    const resultStats = stats.resultStats || cachedResultStats || (resultStatsPending ? null : pageResultStats);
    state.lastResultMeta = {
      shown: state.rows.length,
      total: state.total,
      query: state.q || '',
      hiddenQueued,
      sort: [payload.sort, payload.sortDirection].filter(Boolean).join(' '),
      elapsedMs: stats.elapsedMs ?? 0,
      window: `${offset}-${offset + state.rows.length}`,
      warnings,
      resultStats,
      resultStatsPending,
      resultStatsError: '',
      resultStatsElapsedMs: stats.resultStats ? (stats.elapsedMs ?? 0) : 0,
      statsKey,
    };
    renderResultsMetaButton();
  }

  function renderQueryResultDetail() {
    const meta = state.lastResultMeta || {};
    if (els.queryResultDetailMeta) {
      els.queryResultDetailMeta.textContent = `${meta.shown || 0} of ${meta.total || 0} rows`;
    }
    if (els.queryResultDetailQuery) {
      els.queryResultDetailQuery.value = formatQueryText(meta.query || '');
    }
    if (els.queryResultDetailHighlight) {
      const formattedQuery = formatQueryText(meta.query || '');
      els.queryResultDetailHighlight.innerHTML = formattedQuery
        ? highlightQueryText(formattedQuery)
        : '<span class="query-result-empty">No query</span>';
    }
    if (els.queryResultDetailTableBody) {
      const resultStats = meta.resultStats || {};
      const prices = priceGroups(resultStats).flatMap((group) => {
        const label = currencyLabel(group.currency);
        return [
          [`${label} price span`, priceSpan(group)],
          [`${label} average`, formatListingMoney(group.priceAverage, group.currency)],
          [`${label} median`, formatListingMoney(group.priceMedian, group.currency)],
        ];
      });
      const rows = [
        ['Rows', `${meta.shown || 0} of ${meta.total || 0}`],
        ['Hidden queued', meta.hiddenQueued || 0],
        ['Sort', meta.sort || '-'],
        ['Query time', `${meta.elapsedMs || 0}ms`],
        ['Statistics', meta.resultStatsPending ? 'Loading full result' : (meta.resultStatsError || `${meta.resultStatsElapsedMs || 0}ms`)],
        ['Window', meta.window || '-'],
        ['Priced rows', `${resultStats.pricedCount || 0} priced / ${resultStats.unpricedCount || 0} unpriced`],
        ...prices,
        ['Status mix', formatTopCounts(resultStats.statusCounts || [])],
        ['Source mix', formatTopCounts(resultStats.sourceCounts || [])],
      ];
      els.queryResultDetailTableBody.innerHTML = rows.map(([key, value]) => (
        `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(value)}</td></tr>`
      )).join('');
    }
    if (els.queryResultChart) {
      els.queryResultChart.innerHTML = renderQueryResultChartHtml(meta.resultStats || {});
    }
    if (els.queryResultDetailWarning) {
      els.queryResultDetailWarning.textContent = (meta.warnings || []).join(' ');
    }
  }

  function openQueryResultDetail() {
    renderQueryResultDetail();
    els.queryResultDetailDialog?.showModal();
  }

  function renderQueryAssist() {
    if (els.queryDiagnostics) {
      const diagnosticsTarget = els.queryAssistMessage || els.queryDiagnostics.querySelector('.query-assist-message') || els.queryDiagnostics;
      const diagnostics = state.queryDiagnostics || [];
      const assistMode = state.queryAssistMode === 'remote-error'
        ? [{ severity: 'warning', message: 'Local suggestions only; server autocomplete is unavailable.' }]
        : [];
      const messages = [...assistMode, ...diagnostics];
      if (messages.length) {
        diagnosticsTarget.innerHTML = messages.map((item) => (
          `<span class="query-diagnostic ${escapeHtml(item.severity || 'info')}">${escapeHtml(item.message)}</span>`
        )).join('');
      } else {
        diagnosticsTarget.innerHTML = '';
      }
    }
    if (!els.queryAutocomplete) return;
    const activeControl = activeQueryControl();
    if (!state.querySuggestions.length || document.activeElement !== activeControl) {
      els.queryAutocomplete.hidden = true;
      els.queryAutocomplete.innerHTML = '';
      return;
    }
    els.queryAutocomplete.hidden = false;
    els.queryAutocomplete.innerHTML = state.querySuggestions.map((suggestion, index) => (
      `<button type="button" class="query-suggestion${index === state.querySuggestionIndex ? ' active' : ''}" data-index="${index}">`
        + `<span>${escapeHtml(suggestion.label)}</span>`
        + `<span>${escapeHtml(suggestion.detail || suggestion.kind || '')}</span>`
      + '</button>'
    )).join('');
  }

  function applyQuerySuggestion(suggestion) {
    const control = activeQueryControl();
    if (!suggestion || !control) return;
    const value = control.value;
    const start = Number.isFinite(suggestion.replacementStart) ? suggestion.replacementStart : control.selectionStart;
    const end = Number.isFinite(suggestion.replacementEnd) ? suggestion.replacementEnd : control.selectionEnd;
    const insertText = suggestion.insertText || suggestion.label || '';
    control.value = value.slice(0, start) + insertText + value.slice(end);
    syncQueryFromControl(control);
    const nextCursor = start + insertText.length;
    control.focus();
    control.setSelectionRange(nextCursor, nextCursor);
    renderLocalQueryCompletion(control);
    scheduleQueryCompletion();
  }

  function renderLocalQueryCompletion(control = activeQueryControl()) {
    if (!control) return;
    const query = control.value;
    const cursor = control.selectionStart ?? query.length;
    const payload = completeQueryLocally({
      source: querySourceFromText(query),
      query,
      cursor,
    });
    state.querySuggestions = payload.suggestions || [];
    state.querySuggestionIndex = state.querySuggestions.length ? 0 : -1;
    state.queryDiagnostics = [
      ...(payload.diagnostics || []),
      ...(payload.warnings || []).map((message) => ({ severity: 'warning', message })),
    ];
    state.queryAssistMode = 'local';
    renderQueryAssist();
  }

  async function requestQueryCompletion() {
    const control = activeQueryControl();
    if (!control) return;
    const requestSeq = state.queryCompletionSeq + 1;
    state.queryCompletionSeq = requestSeq;
    const query = control.value;
    const cursor = control.selectionStart ?? query.length;
    try {
      const payload = await fetchJson('/api/query/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: querySourceFromText(query), query, cursor }),
      });
      if (requestSeq !== state.queryCompletionSeq) return;
      if ((payload.suggestions || []).length) {
        state.querySuggestions = payload.suggestions || [];
      }
      state.querySuggestionIndex = state.querySuggestions.length ? 0 : -1;
      state.queryDiagnostics = [
        ...(payload.diagnostics || []),
        ...(payload.warnings || []).map((message) => ({ severity: 'warning', message })),
      ];
      state.queryAssistMode = 'remote';
      renderQueryAssist();
    } catch (_error) {
      if (requestSeq !== state.queryCompletionSeq) return;
      state.queryAssistMode = 'remote-error';
      renderQueryAssist();
    }
  }

  function scheduleQueryCompletion(delay = 650) {
    if (state.queryCompletionTimer) {
      clearTimeout(state.queryCompletionTimer);
    }
    state.queryCompletionTimer = setTimeout(() => {
      requestQueryCompletion();
    }, delay);
  }

  function renderInitialShell() {
    if (els.resultsMeta) {
      els.resultsMeta.textContent = 'Preparing listings...';
    }
    if (els.queryFieldSelect && els.queryFieldSelect.options.length === 0) {
      els.queryFieldSelect.innerHTML = '<option value="">Field</option>';
    }
    if (els.queryOperatorSelect && els.queryOperatorSelect.options.length === 0) {
      els.queryOperatorSelect.innerHTML = '<option value="contains">contains</option>';
    }
    renderResolveControls('Resolve queue is ready.');
  }

  function selectedRowForPov(data) {
    const selectedIds = new Set(data.map((row) => row.listing_id).filter(Boolean));
    state.selectedPovOrderIds = state.selectedPovOrderIds.filter((id) => selectedIds.has(id));
    const latestSelectedId = state.selectedPovOrderIds[state.selectedPovOrderIds.length - 1];
    return data.find((row) => row.listing_id === latestSelectedId) || data[data.length - 1] || null;
  }

  function renderLatestSelectedSnapshot(data = state.table?.getSelectedData?.() || []) {
    renderSnapshotPanel(selectedRowForPov(data));
  }

  function positionSnapshotPanel() {
    if (els.snapshotPanel.hidden) return;
    if (!window.matchMedia('(min-width: 1180px)').matches) {
      els.snapshotPanel.style.removeProperty('--snapshot-top');
      return;
    }

    const minTop = 12;
    const minHeight = 280;
    const maxTop = Math.max(minTop, window.innerHeight - minHeight - 12);
    const workspaceTop = els.listingsMain.getBoundingClientRect().top;
    const top = Math.min(Math.max(minTop, workspaceTop), maxTop);
    els.snapshotPanel.style.setProperty('--snapshot-top', `${top}px`);
  }

  function syncListingRestUrl(listingId, { replace = false } = {}) {
    const nextHash = listingId
      ? `#/listings/${encodeURIComponent(listingId)}`
      : '#/listings';
    if (window.location.hash === nextHash) return;
    if (window.location.pathname && /^\/listings\/[^/]+$/.test(window.location.pathname) && !listingId) {
      window.history.replaceState(null, '', `/${window.location.search}${nextHash}`);
      return;
    }
    if (replace) window.history.replaceState(null, '', nextHash);
    else window.history.pushState(null, '', nextHash);
  }

  function syncLastOpenedRowHighlight() {
    const id = state.lastOpenedListingId || '';
    for (const rowEl of document.querySelectorAll('#listingsTable .tabulator-row')) {
      rowEl.classList.toggle('is-last-opened', Boolean(id && rowEl.dataset.listingId === id));
    }
  }

  function renderSnapshotPanel(row, options = {}) {
    if (!row) {
      const wasOpen = Boolean(state.selectedSnapshotListingId);
      state.selectedSnapshotListingId = '';
      els.snapshotPanel.hidden = true;
      els.listingsMain.classList.remove('snapshot-open');
      document.body.classList.remove('listing-pov-open', 'listing-standalone-page');
      dockOpenedBesideItem = false;
      syncBulkDock();
      els.snapshotPanel.style.removeProperty('--snapshot-top');
      if (wasOpen && options.syncUrl !== false && /^#\/listings\/(?!backlog$|resolve-queue$|queue-audit$)[^/]+$/.test(window.location.hash)) {
        syncListingRestUrl('', { replace: Boolean(options.replaceUrl) });
      }
      setTimeout(() => {
        resizeListingsTable();
        syncLastOpenedRowHighlight();
      }, 0);
      return;
    }

    const drill = snapshotDrillQueries(row);
    const resolved = isResolvedPovRow(row);
    const titleText = displayTitleForRow(row);
    state.selectedSnapshotListingId = row.listing_id || '';
    if (row.listing_id) {
      state.lastOpenedListingId = row.listing_id;
      syncLastOpenedRowHighlight();
    }
    els.snapshotPanel.hidden = false;
    els.listingsMain.classList.add('snapshot-open');
    document.body.classList.add('listing-pov-open');
    if (options.standalone !== undefined) {
      document.body.classList.toggle('listing-standalone-page', Boolean(options.standalone));
    }
    syncBulkDock();
    if (options.syncUrl !== false && row.listing_id) {
      syncListingRestUrl(row.listing_id, { replace: Boolean(options.replaceUrl) });
    }
    positionSnapshotPanel();
    els.snapshotTitle.textContent = titleText;
    els.snapshotMeta.textContent = `${row.listing_id} · ${row.detail_status} · ${row.source || 'unknown source'}${row.source_keyword ? ' · ' + row.source_keyword : ''}`;
    const screenshotUrl = row.screenshotUrl ? apiUrl(row.screenshotUrl) : '';
    const snapshotUrl = row.snapshotUrl ? apiUrl(row.snapshotUrl) : '';
    els.snapshotImageWrap.classList.toggle('is-empty', !screenshotUrl);
    els.snapshotImageWrap.innerHTML = screenshotUrl
      ? `<a href="${escapeHtml(screenshotUrl)}" target="_blank" rel="noreferrer"><img class="snapshot-image" src="${escapeHtml(screenshotUrl)}" alt="Worker screenshot for ${escapeHtml(row.listing_id)}"></a>`
      : '<div class="empty-state">No worker screenshot yet. Click Resolve to capture full listing details and photos.</div>';
    loadListingPhotos(row.listing_id, Boolean(screenshotUrl));

    const priceText = listingPriceText(row, '—');
    const sourceRankText = [row.source || '—', row.last_seen_rank != null ? `#${row.last_seen_rank}` : ''].filter(Boolean).join(' · ');
    if (els.snapshotKpis) {
      const statusTone = row.detail_status === 'done' ? 'done' : row.detail_status === 'error' ? 'error' : 'processing';
      els.snapshotKpis.innerHTML = [
        `<div class="snapshot-kpi"><span class="snapshot-kpi-label">Price</span><strong class="snapshot-kpi-value">${escapeHtml(priceText)}</strong></div>`,
        `<div class="snapshot-kpi"><span class="snapshot-kpi-label">Status</span><strong class="snapshot-kpi-value snapshot-kpi-${statusTone}">${escapeHtml(row.detail_status || 'pending')}</strong></div>`,
        `<div class="snapshot-kpi"><span class="snapshot-kpi-label">Source · Rank</span><strong class="snapshot-kpi-value">${escapeHtml(sourceRankText)}</strong></div>`,
        `<div class="snapshot-kpi"><span class="snapshot-kpi-label">Last seen</span><strong class="snapshot-kpi-value">${escapeHtml(formatDate(row.last_seen_at) || '—')}</strong></div>`,
      ].join('');
    }

    const filterEntries = (list) => list.filter((item) => item && item[1] !== undefined && item[1] !== null && item[1] !== '');
    const sections = [
      {
        title: 'Listing Info',
        rows: filterEntries([
          ['Price', priceText !== '—' ? priceText : ''],
          ['Location', row.detail_location, drill.location],
          ['Condition', row.detail_condition],
          ['Seller', row.detail_seller_name, drill.seller],
          row.card_title && row.card_title.trim() !== titleText.trim() ? ['Card title', row.card_title] : null,
          ['Card text', row.card_text],
        ]),
      },
      {
        title: 'Discovery & Capture',
        rows: filterEntries([
          resolved ? null : ['Detail capture', 'Available row data is shown until capture completes.'],
          ['Status', row.detail_status, drill.status],
          ['Resolver', listingResolverStatusText(row)],
          ['Source', row.source, drill.source],
          ['Keyword', row.source_keyword, drill.keyword],
          ['Rank', row.last_seen_rank],
          ['Attempts', row.detail_attempts],
          ['Last error', row.detail_last_error],
        ]),
      },
      {
        title: 'Timeline',
        rows: filterEntries([
          ['First seen', formatDate(row.first_seen_at)],
          ['Last seen', formatDate(row.last_seen_at)],
          ['Completed', formatDate(row.detail_completed_at)],
          ['Resolver started', formatDate(row.resolver_workflow_started_at)],
          ['Resolver updated', formatDate(row.resolver_workflow_updated_at || row.resolver_updated_at)],
        ]),
      },
    ].filter((section) => section.rows.length > 0);

    els.snapshotDetails.innerHTML = sections.map((section) => (
      `<section class="snapshot-detail-section">`
      + `<h3 class="snapshot-section-heading">${escapeHtml(section.title)}</h3>`
      + `<dl class="detail-list">`
      + section.rows.map(([label, value, drillQuery]) => (
        `<dt>${escapeHtml(label)}</dt><dd>${drillQuery ? drillLink(value, drillQuery) : escapeHtml(value)}</dd>`
      )).join('')
      + `</dl></section>`
    )).join('');
    void loadSnapshotDescription(row);
    void loadSnapshotActivity(row);

    els.snapshotLinks.innerHTML = [
      row.listing_id ? `<button type="button" class="snapshot-resolve-button" data-listing-id="${escapeHtml(row.listing_id)}">${escapeHtml(listingResolveActionLabel(row))}</button>` : '',
      // follow it: re-checked on its own schedule, its changes on the Watchlist page
      row.listing_id ? `<button type="button" class="secondary snapshot-watch" data-watch-toggle data-listing-id="${escapeHtml(row.listing_id)}" aria-pressed="${watchState.has(row.listing_id)}">${escapeHtml(watchButtonLabel(row.listing_id))}</button>` : '',
      // a search for the same item, or an explore from it (Facebook listings for now)
      isFacebookListingId(row.listing_id) ? `<button type="button" class="secondary snapshot-item-task" data-item-task="search" data-listing-id="${escapeHtml(row.listing_id)}">Search similar</button>` : '',
      isFacebookListingId(row.listing_id) ? `<button type="button" class="secondary snapshot-item-task" data-item-task="explore" data-listing-id="${escapeHtml(row.listing_id)}">Explore from this</button>` : '',
      listingSiteLink(row.href, escapeHtml),
      snapshotUrl ? `<a class="button-link" href="${escapeHtml(snapshotUrl)}" target="_blank" rel="noreferrer">Snapshot</a>` : '',
      screenshotUrl ? `<a class="button-link" href="${escapeHtml(screenshotUrl)}" target="_blank" rel="noreferrer">Screenshot</a>` : '',
      drill.cheaperSameKeyword ? drillLink('Cheaper, same keyword', drill.cheaperSameKeyword) : '',
      drill.cheaperNearby ? drillLink('Cheaper nearby', drill.cheaperNearby) : '',
    ].filter(Boolean).join('');
    applyPaneResolveStatus(row.listing_id);
  }

  // The seller's description from the resolved page, shown first under the photos.
  let descriptionRender = 0;
  async function loadSnapshotDescription(row) {
    const listingId = row?.listing_id || '';
    const render = ++descriptionRender;
    if (!listingId || !isResolvedPovRow(row)) return;
    let text = '';
    try {
      text = await fetchListingDescription(fetchJson, listingId, row.detail_completed_at || '');
    } catch (_) {
      return;
    }
    if (render !== descriptionRender || state.selectedSnapshotListingId !== listingId || !text.trim()) return;
    els.snapshotDetails.querySelector('.snapshot-description-section')?.remove();
    els.snapshotDetails.insertAdjacentHTML('afterbegin', '<section class="snapshot-detail-section snapshot-description-section">'
      + '<h3 class="snapshot-section-heading">Description</h3>'
      + `<p class="snapshot-description-text">${escapeHtml(text.trim())}</p></section>`);
  }

  // What happened to the listing, newest first: sightings (with the query and task that
  // found it), resolves and their failures, and resolve-queue changes. Eight lines at
  // first; "Show all" loads the rest.
  let activityRender = 0;
  async function loadSnapshotActivity(row, { all = false } = {}) {
    const listingId = row?.listing_id || '';
    const render = ++activityRender;
    if (!listingId) return;
    let payload = {};
    try {
      payload = await fetchJson(`/api/listings/${encodeURIComponent(listingId)}/events?limit=${all ? 200 : 40}`);
    } catch (_) {
      return;
    }
    const events = payload.events || [];
    if (render !== activityRender || state.selectedSnapshotListingId !== listingId || !events.length) return;
    const folded = foldTimeline(events);
    const lines = all ? folded : folded.slice(0, 8);
    const canShowMore = !all && (folded.length > lines.length || payload.more);
    els.snapshotDetails.querySelector('.snapshot-activity-section')?.remove();
    els.snapshotDetails.insertAdjacentHTML('beforeend', '<section class="snapshot-detail-section snapshot-activity-section">'
      + '<h3 class="snapshot-section-heading">Activity</h3>'
      + `<ol class="snapshot-activity-list">${lines.map((line) => timelineLineHtml(line, { escapeHtml, formatDate, listingId })).join('')}</ol>`
      + (canShowMore ? '<button type="button" class="snapshot-activity-more">Show all</button>' : '')
      + (all && payload.more ? '<div class="snapshot-activity-when snapshot-activity-note">Showing the latest 200 events.</div>' : '')
      + `<div class="snapshot-activity-footer"><a href="${escapeHtml(auditRouteHash({ subject: listingId }))}">All events of this item in the audit log</a></div>`
      + '</section>');
    els.snapshotDetails.querySelector('.snapshot-activity-more')?.addEventListener('click', () => {
      void loadSnapshotActivity(row, { all: true });
    });
  }

  // Left/Right: previous/next listing of the table, in its current order and pages.
  function bindSnapshotArrowNavigation() {
    bindArrowNavigation({
      isOpen: () => Boolean(state.selectedSnapshotListingId) && !els.snapshotPanel.hidden && !anyDialogOpen(),
      step: async (delta) => {
        const currentId = state.selectedSnapshotListingId;
        const next = await stepTableRow(state.table, (data) => data?.listing_id === currentId, delta);
        if (next && state.selectedSnapshotListingId === currentId) renderSnapshotPanel(next);
      },
    });
  }

  async function openListingById(listingId, options = {}) {
    const id = String(listingId || '').trim();
    if (!id) {
      renderSnapshotPanel(null, { syncUrl: false });
      return;
    }
    const existing = state.rows.find((item) => item.listing_id === id)
      || state.backlogRows.find((item) => item.listing_id === id)
      || state.resolveQueueItems.find((item) => item.listing_id === id);
    if (existing) {
      renderSnapshotPanel(existing, options);
      return;
    }
    try {
      const payload = await fetchJson(`/api/listings/${encodeURIComponent(id)}`);
      if (payload?.item) {
        renderSnapshotPanel(payload.item, options);
      }
    } catch (error) {
      renderSnapshotPanel({
        listing_id: id,
        detail_status: 'error',
        card_title: `Listing ${id}`,
        detail_last_error: error?.message || 'Could not load listing.',
      }, options);
    }
  }

  // The pane's banner shows the shared resolve status (resolve-status.js) of the listing
  // it has open; the tray shows every resolve, whatever is open.
  function showPaneResolve(listingId, text, tone = 'processing', busy = true) {
    if (!listingId) return;
    const row = state.rows.find((item) => item.listing_id === listingId);
    setResolveStatus(listingId, { text, tone, busy, title: row ? listingDisplayTitle(row) : '' });
  }

  onResolveStatus((listingId) => applyPaneResolveStatus(listingId));

  function applyPaneResolveStatus(listingId) {
    if (!listingId || state.selectedSnapshotListingId !== listingId) return;
    const status = resolveStatusFor(listingId);
    const button = els.snapshotLinks.querySelector('.snapshot-resolve-button');
    const banner = els.snapshotResolveStatus || els.snapshotPanel?.querySelector('.snapshot-resolve-status');
    if (!status) {
      if (banner) {
        banner.hidden = true;
        banner.textContent = '';
        delete banner.dataset.tone;
      }
      return;
    }
    if (button) {
      if (!button.dataset.label) button.dataset.label = button.textContent;
      button.disabled = status.busy;
      button.classList.toggle('is-busy', status.busy);
      button.textContent = status.busy ? 'Resolving…' : button.dataset.label;
    }
    if (banner) {
      banner.hidden = false;
      banner.dataset.tone = status.tone || 'processing';
      banner.textContent = status.text;
    }
  }

  // The listing's own photos, fetched only for the open pane so the table stays light.
  let photoRender = 0;   // the pane re-renders (after a resolve, say): only the latest draws
  async function loadListingPhotos(listingId, hasScreenshot) {
    if (!listingId) return;
    const render = ++photoRender;
    let items = [];
    try {
      items = (await fetchJson(`/api/listings/media?listingId=${encodeURIComponent(listingId)}`)).items || [];
    } catch (_) {
      return;
    }
    if (render !== photoRender || state.selectedSnapshotListingId !== listingId || !items.length) return;
    const photoUrl = (item) => (/^https:\/\//i.test(item.url) ? item.url : apiUrl(item.url));
    const image = (item, className) => `<a href="${escapeHtml(photoUrl(item))}" target="_blank" rel="noreferrer">`
      + `<img class="${className}" src="${escapeHtml(photoUrl(item))}" alt="${escapeHtml(item.alt || 'Listing photo')}" loading="lazy" referrerpolicy="no-referrer"></a>`;
    const main = items.find((item) => item.major) || items[0];
    const rest = hasScreenshot ? items : items.filter((item) => item !== main);
    const strip = rest.length
      ? `<div class="snapshot-photos" aria-label="Listing photos">${rest.map((item) => image(item, 'snapshot-photo')).join('')}</div>`
      : '';
    if (hasScreenshot) els.snapshotImageWrap.insertAdjacentHTML('beforeend', strip);
    else els.snapshotImageWrap.innerHTML = image(main, 'snapshot-image') + strip;
  }

  // Drill-downs are expressed in the app's own lite-KQL, so a click lands in the
  // query bar as an editable query rather than a hidden filter state.
  function drillQuoteValue(value) {
    const text = String(value == null ? '' : value).replace(/"/g, ' ').trim();
    return text ? `"${text}"` : '';
  }

  function drillLink(label, query) {
    if (!query) return escapeHtml(label);
    return `<button type="button" class="button-link compact snapshot-drill-button" data-drill-query="${escapeHtml(query)}" title="${escapeHtml(query)}">${escapeHtml(label)}</button>`;
  }

  function snapshotDrillQueries(row) {
    const keyword = drillQuoteValue(row.source_keyword);
    const seller = drillQuoteValue(row.detail_seller_name);
    const city = drillQuoteValue(String(row.detail_location || '').split(',')[0]);
    const status = drillQuoteValue(row.detail_status);
    const source = drillQuoteValue(row.source);
    const price = Number(row.numeric_price);
    const currency = drillQuoteValue(row.price_currency);
    const priceCurrency = currency ? ` and currency == ${currency}` : '';
    const hasPrice = Number.isFinite(price) && price > 0;
    return {
      status: status ? `listings | where status == ${status} | sort by last_seen_at desc` : '',
      source: source ? `listings | where source == ${source} | sort by last_seen_at desc` : '',
      keyword: keyword ? `listings | where keyword == ${keyword} | sort by last_seen_at desc` : '',
      seller: seller ? `listings | where seller == ${seller} | sort by last_seen_at desc` : '',
      location: city ? `listings | where location contains ${city} | sort by price asc` : '',
      cheaperSameKeyword: keyword && hasPrice
        ? `listings | where keyword == ${keyword} and price < ${price}${priceCurrency} | sort by price desc`
        : '',
      cheaperNearby: city && hasPrice
        ? `listings | where location contains ${city} and price < ${price}${priceCurrency} | sort by price desc`
        : '',
    };
  }

  function resolveQueueTitle(item) {
    return item.detail_title || item.card_title || item.listing_id || '';
  }

  function renderResolveQueuePanel() {
    const items = state.resolveQueueItems;
    const events = state.resolveQueueEvents;
    const legacyQueued = items.filter((item) => item.status === 'queued').length;
    // listings added before the queue became tasks: one click hands them to the workers
    els.resolveQueuePanel.innerHTML = legacyQueued
      ? '<div class="settings-note resolve-legacy-note">'
        + `<span>${escapeHtml(legacyQueued)} listing${legacyQueued === 1 ? ' is' : 's are'} still waiting in the old resolve queue. </span>`
        + '<button type="button" class="secondary" id="sendLegacyQueueButton">Send them to the workers</button>'
        + '</div>'
      : '';
    document.getElementById('sendLegacyQueueButton')?.addEventListener('click', () => {
      resolveQueued().catch((error) => renderResolveControls(error.message));
    });

    const eventRows = events.length
      ? events.map((event) => (
        '<tr>'
          + `<td>${escapeHtml(formatDate(event.event_at))}</td>`
          + `<td><code>${escapeHtml(event.listing_id)}</code></td>`
          + `<td>${escapeHtml(event.event_type)}</td>`
          + `<td>${escapeHtml(event.status)}</td>`
          + `<td>${escapeHtml(event.workflow_run_id || '')}</td>`
        + '</tr>'
      )).join('')
      : '<tr><td colspan="5" class="empty-state">Resolve queue events appear here.</td></tr>';

    if (els.resolveQueueAuditPanel) {
      els.resolveQueueAuditPanel.innerHTML = '<section class="card resolve-queue-card">'
      + '<div class="resolve-queue-header">'
      + '<div><div class="label">Queue Audit</div>'
      + `<div class="process-meta">${escapeHtml(events.length)} recent queue events</div></div>`
      + '</div>'
      + '<div class="tablewrap compact-tablewrap"><table class="compact-kv-table resolve-queue-events"><thead><tr><th>Time</th><th>ID</th><th>Event</th><th>Status</th><th>Run</th></tr></thead><tbody>'
      + eventRows
      + '</tbody></table></div>'
      + '</section>';
    }
  }

  // ---- Resolve tasks: the workers' resolve tasks, a page at a time like the other tables
  const RESOLVE_TASK_STATES = { queued: 'Queued', leased: 'Accepted', running: 'Running', syncing: 'Saving results', succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled' };
  const ACTIVE_TASK_STATES = new Set(['queued', 'leased', 'running', 'syncing']);
  const resolveTaskFilter = { q: '', status: '', site: '' };
  let resolveTaskTable = null;
  let resolveTaskTableBuilt = false;
  let resolveTaskRefreshing = false;
  let resolveTaskTimer = null;
  let resolveTaskCanWrite = false;

  function listingHref(listingId) {
    const url = new URL('/', location.origin);
    const token = new URLSearchParams(location.search).get('token');
    if (token) url.searchParams.set('token', token);
    url.searchParams.set('q', `listings | where id == "${String(listingId).replace(/["\\]/g, '\\$&')}"`);
    url.searchParams.set('open', listingId);
    return url.toString();
  }

  function resolveTaskResult(run) {
    if (run.lastError) return run.lastError;
    const result = run.result || {};
    if (result.availability && result.availability !== 'unknown') return result.availability.replace(/_/g, ' ');
    return run.status === 'succeeded' ? 'Resolved' : '—';
  }

  function resolveTaskRow(run) {
    const task = run.task || {};
    const listingId = task.entityId || task.payload?.listing?.listing_id || '';
    return {
      id: task.taskId,
      ref: run.ref || '',
      listingId,
      title: task.payload?.listingTitle || listingId,
      site: String(task.strategy || '').startsWith('goofish') ? 'Goofish' : 'Facebook',
      status: RESOLVE_TASK_STATES[run.status] || run.status,
      active: ACTIVE_TASK_STATES.has(run.status),
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      worker: run.status === 'queued' ? (run.attempt > 0 ? 'Waiting to retry' : 'Next free worker') : run.workerId || '—',
      result: resolveTaskResult(run),
      batch: task.payload?.batch || '',
    };
  }

  async function requestResolveTasks(_url, _config, params = {}) {
    const search = new URLSearchParams({ kind: 'detail', page: String(params.page || 1), size: String(params.size || 25) });
    for (const [name, value] of Object.entries(resolveTaskFilter)) if (value) search.set(name, value);
    const sorter = (Array.isArray(params.sort) ? params.sort : [])[0];
    if (sorter) { search.set('sort', sorter.field); search.set('dir', sorter.dir === 'asc' ? 'asc' : 'desc'); }
    const payload = await fetchJson(`/api/task-runs?${search}`);
    resolveTaskCanWrite = payload.canWrite === true;
    const count = document.getElementById('resolveTaskCount');
    const filtered = Object.values(resolveTaskFilter).some(Boolean);
    if (count) {
      count.textContent = payload.total
        ? `${payload.total} resolve task${payload.total === 1 ? '' : 's'}${filtered ? ' match' : ''} · page ${payload.page} of ${payload.lastPage}`
        : filtered ? 'No resolve tasks match.' : '';
    }
    return { data: (payload.tasks || []).map(resolveTaskRow), last_page: payload.lastPage, last_row: payload.total };
  }

  function resolveTaskActions(cell) {
    const row = cell.getRow().getData();
    if (!row.active || !resolveTaskCanWrite) return '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = 'Cancel';
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      button.disabled = true;
      try {
        await fetchJson(`/api/tasks/${encodeURIComponent(row.id)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        await reloadResolveTasks();
      } catch (error) {
        renderResolveControls(error.message);
        button.disabled = false;
      }
    });
    return button;
  }

  function ensureResolveTaskTable() {
    const element = document.getElementById('resolveTasksTable');
    if (resolveTaskTable || !element) return;
    const dateCell = (cell) => (cell.getValue() ? formatDate(cell.getValue()) : '—');
    resolveTaskTable = new Tabulator(element, {
      layout: 'fitColumns',
      responsiveLayout: 'hide',
      placeholder: 'No resolve tasks yet. Add URLs above, or resolve listings from the results.',
      index: 'id',
      ajaxURL: '/api/task-runs',
      ajaxRequestFunc: requestResolveTasks,
      dataLoader: false,
      pagination: true,
      paginationMode: 'remote',
      paginationSize: 25,
      paginationSizeSelector: [25, 50, 100, 200],
      paginationCounter: 'rows',
      sortMode: 'remote',
      columnHeaderSortMulti: false,
      initialSort: [{ column: 'createdAt', dir: 'desc' }],
      columns: [
        { title: 'ID', field: 'ref', width: 105, headerSort: false, cssClass: 'task-ref' },
        {
          title: 'Listing', field: 'title', minWidth: 200, widthGrow: 3, headerSort: false, responsive: 0,
          formatter: (cell) => {
            const row = cell.getRow().getData();
            const link = document.createElement('a');
            link.href = listingHref(row.listingId);
            link.target = '_blank';
            link.rel = 'noopener';
            link.textContent = row.title || row.listingId;
            link.addEventListener('click', (event) => event.stopPropagation());
            return link;
          },
        },
        { title: 'Site', field: 'site', minWidth: 90, responsive: 3 },
        { title: 'Status', field: 'status', minWidth: 105, responsive: 0 },
        { title: 'Queued at', field: 'createdAt', minWidth: 150, formatter: dateCell, responsive: 2 },
        { title: 'Ended', field: 'endedAt', minWidth: 150, formatter: dateCell, responsive: 2 },
        { title: 'Worker', field: 'worker', minWidth: 130, headerSort: false, responsive: 3 },
        { title: 'Result', field: 'result', minWidth: 140, widthGrow: 2, headerSort: false, formatter: 'textarea', responsive: 1 },
        { title: 'Batch', field: 'batch', minWidth: 120, headerSort: false, responsive: 4 },
        { title: '', field: 'actions', width: 90, headerSort: false, formatter: resolveTaskActions, responsive: 0 },
      ],
    });
    resolveTaskTable.on('tableBuilt', () => {
      resolveTaskTableBuilt = true;
      element.setAttribute('role', 'table');
    });
    const filters = document.getElementById('resolveTaskFilters');
    let typing;
    const readFilters = () => {
      const next = { q: filters.elements.namedItem('q').value.trim(), status: filters.elements.namedItem('status').value, site: filters.elements.namedItem('site').value };
      if (JSON.stringify(next) === JSON.stringify(resolveTaskFilter)) return;
      Object.assign(resolveTaskFilter, next);
      void reloadResolveTasks({ first: true });
    };
    filters?.addEventListener('submit', (event) => { event.preventDefault(); readFilters(); });
    filters?.addEventListener('change', () => { clearTimeout(typing); readFilters(); });
    filters?.elements.namedItem('q')?.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(readFilters, 300); });
    filters?.addEventListener('reset', () => { clearTimeout(typing); setTimeout(readFilters, 0); });
  }

  async function reloadResolveTasks({ first = false } = {}) {
    if (!resolveTaskTableBuilt) return;
    // a poll redraws only the rows that changed and keeps the reader's place (stable-table.js)
    if (!first) {
      if (resolveTaskRefreshing) return;
      resolveTaskRefreshing = true;
      try {
        await refreshRemotePage(resolveTaskTable, document.getElementById('resolveTasksTable'), requestResolveTasks);
      } catch {
        // the next poll tries again
      } finally {
        resolveTaskRefreshing = false;
      }
      return;
    }
    const winY = window.scrollY;
    await Promise.resolve(resolveTaskTable.setPage(first ? 1 : resolveTaskTable.getPage() || 1)).catch(() => {});
    if (window.scrollY !== winY) window.scrollTo(window.scrollX, winY);
  }

  // listings with a resolve in progress, for "Hide listings being resolved"
  async function loadActiveResolveIds() {
    try {
      const payload = await fetchJson('/api/task-runs?kind=detail&status=active&size=200');
      state.activeResolveIds = (payload.tasks || []).map((run) => run.task?.entityId).filter(Boolean);
    } catch {
      state.activeResolveIds = [];
    }
  }

  function watchResolveTasks(active) {
    clearInterval(resolveTaskTimer);
    resolveTaskTimer = null;
    if (!active) return;
    ensureResolveTaskTable();
    if (resolveTaskTableBuilt) resolveTaskTable.redraw();
    resolveTaskTimer = setInterval(() => {
      if (!document.hidden && activeListingView() === 'resolveQueueView') {
        void reloadResolveTasks();
        void loadResolveGroups();
      }
    }, 5000);
  }

  function renderResolveControls(message = '') {
    if (message) {
      state.resolveMessage = message;
    }
    const count = state.selectedBacklogIds.length;
    const queuedCount = state.resolveQueueItems.filter((item) => item.status === 'queued').length;
    const clearableCount = state.resolveQueueItems.filter((item) => item.status === 'queued' || item.status === 'failed').length;
    const activeQueueCount = state.resolveQueueItems.length;
    const signature = JSON.stringify({
      message: state.resolveMessage,
      count,
      queuedCount,
      clearableCount,
      activeQueueCount,
      resolving: state.resolving,
      available: state.resolveQueueAvailable,
      hideQueued: state.hideQueuedResolve,
      selectedBacklogQueueIds: state.selectedBacklogQueueIds,
      queueItems: state.resolveQueueItems.map((item) => [item.listing_id, item.status, item.workflow_run_id]),
      queueEvents: state.resolveQueueEvents.map((event) => [event.event_id, event.event_type, event.status]),
    });
    if (signature === state.resolveControlsSignature) {
      return;
    }
    state.resolveControlsSignature = signature;
    els.queueSelectedButton.disabled = !state.resolveQueueAvailable || state.resolving || count === 0;
    els.resolveQueuedButton.disabled = !state.resolveQueueAvailable || state.resolving || queuedCount === 0;
    els.clearResolveQueueButton.disabled = !state.resolveQueueAvailable || state.resolving || clearableCount === 0;
    els.hideQueuedResolveCheckbox.disabled = !state.resolveQueueAvailable;
    els.hideQueuedResolveCheckbox.checked = state.hideQueuedResolve;
    els.resolveSelectedButton.disabled = state.resolving || count === 0;
    els.resolveCurrentButton.disabled = state.resolving || state.total === 0;
    if (queuedCount > 0 && count > 0 && !state.resolving) {
      els.listingResolveMeta.textContent = `${queuedCount} in queue. ${count} selected.`;
    } else if (queuedCount > 0 && !state.resolving) {
      els.listingResolveMeta.textContent = `${queuedCount} in queue${state.hideQueuedResolve ? ' and hidden from view' : ''}.`;
    } else if (count > 0 && !state.resolving) {
      els.listingResolveMeta.textContent = `${count} selected.`;
    } else {
      els.listingResolveMeta.textContent = state.resolveMessage;
    }
    renderResolveQueuePanel();
  }

  function backlogTitle(row) {
    return row.detail_title || row.card_title || row.listing_id || '';
  }

  // ---- Backlog: listings not yet resolved, a page at a time like the other tables
  let backlogTable = null;
  let backlogTableBuilt = false;

  function syncBacklogSelectionControls() {
    const resolving = new Set(state.activeResolveIds || []);
    const pageIds = state.backlogRows.map((row) => row.listing_id).filter((id) => id && !resolving.has(id));
    els.queueBacklogSelectedButton.disabled = state.selectedBacklogQueueIds.length === 0;
    els.queueBacklogSelectedButton.textContent = state.selectedBacklogQueueIds.length
      ? `Resolve selected (${state.selectedBacklogQueueIds.length})` : 'Resolve selected';
    els.queueBacklogVisibleButton.disabled = pageIds.length === 0;
  }

  function renderBacklogRows() {
    if (backlogTableBuilt) backlogTable.redraw(true);
    syncBacklogSelectionControls();
  }

  function backlogParams() {
    const params = new URLSearchParams({
      statusFilter: els.backlogStatusFilter.value,
      sourceFilter: els.backlogSourceFilter.value,
      keywordFilter: els.backlogKeywordFilter.value.trim(),
      backlogOrder: els.backlogOrder.value,
      seenTimeField: els.backlogSeenTimeField.value,
      seenAfter: els.backlogSeenAfter.value.trim(),
      seenBefore: els.backlogSeenBefore.value.trim(),
      retryDelaySeconds: els.backlogRetryDelaySeconds.value || '0',
    });
    if (els.backlogMaxAttempts.value) params.set('maxAttempts', els.backlogMaxAttempts.value);
    return params;
  }

  async function requestBacklog(_url, _config, params = {}) {
    const size = Math.max(1, Number.parseInt(params.size, 10) || 50);
    const page = Math.max(1, Number.parseInt(params.page, 10) || 1);
    const search = backlogParams();
    search.set('limit', String(size));
    search.set('offset', String((page - 1) * size));
    const payload = await fetchJson(apiUrl(`/api/backlog?${search.toString()}`));
    state.backlogRows = payload.rows || [];
    const total = Number(payload.total) || 0;
    const opts = payload.options || {};
    els.backlogMeta.textContent = `${total} listing${total === 1 ? '' : 's'} to resolve · status: ${opts.statusFilter || ''} · order: ${opts.backlogOrder || ''} · ${payload.stats?.elapsedMs ?? 0} ms`;
    const resolving = new Set(state.activeResolveIds || []);
    return {
      data: state.backlogRows.map((row) => ({ ...row, resolving: resolving.has(row.listing_id) })),
      last_page: Math.max(1, Math.ceil(total / size)),
      last_row: total,
    };
  }

  function ensureBacklogTable() {
    const element = document.getElementById('backlogTable');
    if (backlogTable || !element) return;
    const dateCell = (cell) => (cell.getValue() ? formatDate(cell.getValue()) : '—');
    backlogTable = new Tabulator(element, {
      layout: 'fitColumns',
      responsiveLayout: 'hide',
      placeholder: 'No listings match these controls.',
      index: 'listing_id',
      ajaxURL: '/api/backlog',
      ajaxRequestFunc: requestBacklog,
      dataLoader: false,
      pagination: true,
      paginationMode: 'remote',
      paginationSize: 50,
      paginationSizeSelector: [25, 50, 100, 200],
      paginationCounter: 'rows',
      selectableRows: true,
      selectableRowsCheck: (row) => !row.getData().resolving,
      columns: [
        { formatter: 'rowSelection', titleFormatter: 'rowSelection', titleFormatterParams: { rowRange: 'active' }, hozAlign: 'center', headerHozAlign: 'center', headerSort: false, width: 44, responsive: 0 },
        {
          title: 'Status', field: 'detail_status', width: 120, headerSort: false, responsive: 0,
          formatter: (cell) => {
            const row = cell.getRow().getData();
            const chip = document.createElement('span');
            chip.className = `status ${row.resolving ? 'running' : row.detail_status || ''}`;
            chip.textContent = row.resolving ? 'resolving' : row.detail_status || '';
            return chip;
          },
        },
        {
          title: 'Listing', field: 'card_title', minWidth: 200, widthGrow: 3, headerSort: false, responsive: 0,
          formatter: (cell) => {
            const row = cell.getRow().getData();
            const link = document.createElement('a');
            link.href = listingHref(row.listing_id);
            link.target = '_blank';
            link.rel = 'noopener';
            link.textContent = backlogTitle(row);
            link.addEventListener('click', (event) => event.stopPropagation());
            return link;
          },
        },
        { title: 'Source', field: 'source', minWidth: 90, headerSort: false, responsive: 3 },
        { title: 'Keyword', field: 'source_keyword', minWidth: 110, headerSort: false, responsive: 4 },
        { title: 'Rank', field: 'last_seen_rank', width: 70, hozAlign: 'right', headerSort: false, responsive: 5 },
        { title: 'Attempts', field: 'detail_attempts', width: 90, hozAlign: 'right', headerSort: false, responsive: 5 },
        { title: 'Last seen', field: 'last_seen_at', minWidth: 150, formatter: dateCell, headerSort: false, responsive: 2 },
        { title: 'Completed', field: 'detail_completed_at', minWidth: 150, formatter: dateCell, headerSort: false, responsive: 4 },
        { title: 'ID', field: 'listing_id', minWidth: 140, headerSort: false, cssClass: 'task-ref', responsive: 6 },
      ],
    });
    backlogTable.on('tableBuilt', () => {
      backlogTableBuilt = true;
      element.setAttribute('role', 'table');
    });
    backlogTable.on('rowSelectionChanged', (data) => {
      state.selectedBacklogQueueIds = data.map((row) => row.listing_id).filter(Boolean);
      syncBacklogSelectionControls();
    });
    backlogTable.on('dataProcessed', () => syncBacklogSelectionControls());
  }

  async function loadBacklogQueue() {
    await loadActiveResolveIds();
    ensureBacklogTable();
    if (!backlogTableBuilt) return;
    state.selectedBacklogQueueIds = [];
    await Promise.resolve(backlogTable.setPage(1)).catch((error) => {
      els.backlogMeta.textContent = `Backlog could not be loaded: ${error.message}`;
    });
  }

  async function queueBacklogIds(listingIds, label) {
    const ids = [...new Set(listingIds.map((id) => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return;
    const result = await fetchJson('/api/resolve-queue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingIds: ids }),
    });
    applyResolveQueuePayload(result);
    trackResolveTasks(result.tasks, { onDone: refreshAfterResolve });
    state.selectedBacklogQueueIds = state.selectedBacklogQueueIds.filter((id) => !ids.includes(id));
    await loadActiveResolveIds();
    void reloadResolveTasks({ first: true });
    const message = `${label}: ${resolveTasksMessage(result)}`;
    renderResolveControls(message);
    backlogTable?.deselectRow?.();
    if (backlogTableBuilt) await Promise.resolve(backlogTable.setPage(backlogTable.getPage() || 1)).catch(() => {});
    els.backlogMeta.textContent = message;
    if (state.hideQueuedResolve) {
      await reloadCurrentPage();
    }
  }

  function currentSortPayload() {
    const sorter = state.table?.getSorters?.()[0];
    if (!sorter) return {};
    return {
      sort: SORT_BY_FIELD[sorter.field] || '',
      sortDirection: sorter.dir === 'asc' ? 'asc' : 'desc',
    };
  }

  async function postResolveBatch(payload) {
    state.resolving = true;
    renderResolveControls('Starting detail worker...');
    try {
      const result = await fetchJson('/api/listings/resolve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, runtimeArgs: runtimeArgs() }),
      });
      if (result.task) {
        renderResolveControls('Listing detail queued for the next available worker.');
        showPaneResolve(payload.listingId, 'Queued: waiting for a worker…');
        watchResolveTask(result.task, payload.listingId);
        return result;
      }
      renderResolveControls(resolveTasksMessage(result));
      trackResolveTasks(result.tasks, { onDone: refreshAfterResolve });
      state.table?.deselectRow?.();
      return result;
    } catch (error) {
      renderResolveControls(`Detail worker start issue: ${error.message}`);
      showPaneResolve(payload.listingId, `Could not queue: ${error.message}`, 'error', false);
      throw error;
    } finally {
      state.resolving = false;
      renderResolveControls();
    }
  }

  function resolveTasksMessage(result = {}) {
    const queued = result.tasks?.length || 0;
    const skipped = result.skipped || [];
    const parts = [`${queued} resolve task${queued === 1 ? '' : 's'} queued for the workers`];
    if (skipped.length) {
      const reasons = {};
      for (const item of skipped) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
      parts.push(`${skipped.length} skipped (${Object.entries(reasons).map(([reason, n]) => `${n}: ${reason}`).join('; ')})`);
    }
    return `${parts.join(' · ')}.`;
  }

  const ADD_URL_ACTIONS = {
    resolve: 'Resolve queued',
    collect: 'Collect queued',
    skipped: 'Skipped',
    duplicate: 'Repeated',
    rejected: 'Not added',
  };

  function renderAddUrlsResult(result) {
    if (!els.addUrlsResult) return;
    const counts = result.counts || {};
    const added = (counts.resolve || 0) + (counts.collect || 0);
    const summary = [`${added} added`];
    for (const action of ['skipped', 'duplicate', 'rejected']) if (counts[action]) summary.push(`${counts[action]} ${ADD_URL_ACTIONS[action].toLowerCase()}`);
    if (result.truncated) summary.push(`${result.truncated} over the 200 limit were not read`);
    const rows = (result.results || []).map((entry) => {
      const what = entry.task
        ? `${entry.task.ref} · ${entry.action === 'resolve' ? `resolve ${entry.title || entry.listingId}` : entry.query ? `${entry.site} search “${entry.query}”` : 'Facebook feed'}`
        : entry.reason || '';
      return `<li class="add-urls-${escapeHtml(entry.action)}"><span class="status">${escapeHtml(ADD_URL_ACTIONS[entry.action] || entry.action)}</span> `
        + `<span class="add-urls-what">${escapeHtml(what)}</span><br><code>${escapeHtml(entry.url)}</code></li>`;
    }).join('');
    els.addUrlsResult.innerHTML = `<p class="process-meta">${escapeHtml(summary.join(' · '))} — batch “${escapeHtml(result.batch || '')}”.</p><ul class="add-urls-list">${rows}</ul>`;
  }

  async function addUrlsForWorkers() {
    const urls = String(els.addUrlsInput?.value || '').trim();
    if (!urls) {
      if (els.addUrlsResult) els.addUrlsResult.textContent = 'Paste at least one URL.';
      return;
    }
    if (els.addUrlsButton) els.addUrlsButton.disabled = true;
    if (els.addUrlsResult) els.addUrlsResult.textContent = 'Adding…';
    try {
      const result = await fetchJson('/api/url-intake', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ urls, force: Boolean(els.addUrlsForce?.checked) }),
      });
      renderAddUrlsResult(result);
      // keep the lines that were not added, so they can be fixed and sent again
      const kept = (result.results || []).filter((entry) => entry.action === 'rejected').map((entry) => entry.url);
      if (els.addUrlsInput) els.addUrlsInput.value = kept.join('\n');
      await loadRows();
    } catch (error) {
      if (els.addUrlsResult) els.addUrlsResult.textContent = error.message || 'The URLs could not be added.';
    } finally {
      if (els.addUrlsButton) els.addUrlsButton.disabled = false;
    }
  }

  async function addManualListing(options = {}) {
    const url = String(options.url || '').trim();
    if (!url) {
      renderResolveControls('Paste a Facebook Marketplace URL.');
      return;
    }
    if (els.manualListingAddButton) els.manualListingAddButton.disabled = true;
    if (els.manualListingDialogAddButton) els.manualListingDialogAddButton.disabled = true;
    try {
      const result = await fetchJson('/api/listings/manual', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url,
          fetchNow: Boolean(options.fetchNow),
          runtimeArgs: runtimeArgs(),
        }),
      });
      const listingId = result.manualListing?.listing?.listing_id || '';
      const fetchTask = result.manualListing?.fetch?.tasks?.[0];
      const processId = fetchTask?.ref || '';
      renderResolveControls(fetchTask
        ? `Added ${listingId}; resolve task ${fetchTask.ref} queued.`
        : `Added ${listingId || 'listing'} to backlog.`);
      if (els.manualListingUrl && options.clearToolbar !== false) els.manualListingUrl.value = '';
      if (els.manualListingFetchNow && options.clearToolbar !== false) els.manualListingFetchNow.checked = false;
      if (els.manualListingDialogUrl) els.manualListingDialogUrl.value = '';
      if (els.manualListingDialogFetchNow) els.manualListingDialogFetchNow.checked = false;
      if (els.manualListingDialogStatus) {
        els.manualListingDialogStatus.textContent = processId
          ? `Resolve task ${processId} queued.`
          : 'Added to backlog.';
      }
      els.manualListingDialog?.close();
      await loadResolveQueue();
      await loadRows();
      await loadBacklogQueue();
      return result;
    } catch (error) {
      const message = error.message || 'Listing URL could not be added.';
      renderResolveControls(`Manual add issue: ${message}`);
      if (els.manualListingDialogStatus) els.manualListingDialogStatus.textContent = message;
      throw error;
    } finally {
      if (els.manualListingAddButton) els.manualListingAddButton.disabled = false;
      if (els.manualListingDialogAddButton) els.manualListingDialogAddButton.disabled = false;
    }
  }

  function stripLogPrefix(line) {
    return String(line || '')
      .replace(/^\[[^\]]+\]\s*/, '')
      .replace(/^\[[^\]]+\]\s*/, '');
  }

  function summarizeProcessFailure(proc) {
    if (proc?.failureSummary) {
      return proc.failureSummary;
    }
    const lines = (proc?.logs || []).slice().reverse();
    const errorLine = lines.find((line) => /process_marketplace_homepage_backlog_error|error/i.test(line)
      && !/process_exit|npm error|^\[[^\]]+\]\s*>/.test(line));
    const raw = stripLogPrefix(errorLine || lines[0] || 'Worker ended with a review status.');
    const text = raw
      .replace(/^process_marketplace_homepage_backlog_error\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 260 ? `${text.slice(0, 257)}...` : text;
  }

  function stopResolveWatcher() {
    if (state.resolvePollTimer) {
      clearTimeout(state.resolvePollTimer);
      state.resolvePollTimer = null;
    }
    state.resolvePollInFlight = false;
    state.resolveProcessId = '';
    state.resolveControlsSignature = '';
  }

  async function pollResolveProcess() {
    const processId = state.resolveProcessId;
    if (!processId) return;
    const payload = await fetchJson('/api/workflows?reconcile=0&stats=0&config=0&remoteWorkers=0');
    if (state.resolveProcessId !== processId) return;
    const proc = (payload.processes || []).find((item) => item.id === processId);
    if (!proc) return;

    if (proc.status === 'running' || proc.status === 'starting' || proc.status === 'stopping') {
      renderResolveControls(`Detail worker ${proc.id}: ${proc.status}.`);
      return;
    }

    stopResolveWatcher();
    if (proc.status === 'failed' || proc.status === 'error' || proc.status === 'lost') {
      renderResolveControls(`Detail worker review: ${summarizeProcessFailure(proc)}`);
      await loadResolveQueue();
      return;
    }

    renderResolveControls(`Detail worker ${proc.id}: ${proc.status}.`);
    await loadResolveQueue();
    await reloadCurrentPage();
  }

  function resolvePollDelayMs() {
    return document.hidden ? 8000 : 2000;
  }

  function scheduleResolvePoll(delay = resolvePollDelayMs()) {
    if (state.resolvePollTimer) {
      clearTimeout(state.resolvePollTimer);
    }
    state.resolvePollTimer = setTimeout(async () => {
      if (state.resolvePollInFlight) {
        scheduleResolvePoll();
        return;
      }
      state.resolvePollInFlight = true;
      try {
        await pollResolveProcess();
      } catch (error) {
        stopResolveWatcher();
        renderResolveControls(`Detail worker status not available: ${error.message}`);
        return;
      } finally {
        state.resolvePollInFlight = false;
      }
      if (state.resolveProcessId) {
        scheduleResolvePoll();
      }
    }, delay);
  }

  // Single-listing Resolve/Update runs as a queued task: follow it, then reload
  // the table (same page) so the row and its open detail pane show the result.
  // Refresh the table once when several resolves end close together, and redraw the
  // open pane with the fresh detail (screenshot, photos, price).
  let resolveRefreshTimer = null;
  function refreshAfterResolve() {
    clearTimeout(resolveRefreshTimer);
    resolveRefreshTimer = setTimeout(async () => {
      await reloadCurrentPage();
      const openId = state.selectedSnapshotListingId;
      const fresh = openId && state.rows.find((item) => item.listing_id === openId);
      if (fresh) renderSnapshotPanel(fresh);
    }, 400);
  }

  function resolveTaskMessage(task, listingId) {
    const what = listingId ? `Listing ${listingId}` : 'Listing detail';
    if (task.status === 'succeeded') return `${what}: updated.`;
    if (task.status === 'cancelled') return `${what}: cancelled.`;
    if (task.status === 'failed') return `${what}: failed${task.lastError ? ` - ${task.lastError}` : ''}.`;
    return `${what}: a worker is opening it.`;
  }

  function watchResolveTask(record, listingId) {
    const taskId = record?.task?.taskId;
    if (!taskId) return;
    if (listingId) window.marketplaceFollowListingInLive?.(listingId);
    const row = state.rows.find((item) => item.listing_id === listingId);
    trackResolveTask(taskId, {
      listingId,
      ref: record.ref || '',
      title: (row && listingDisplayTitle(row)) || record.task?.payload?.listingTitle || '',
      onDone: (task) => {
        renderResolveControls(resolveTaskMessage(task, listingId));
        return refreshAfterResolve(task);
      },
    });
  }

  function watchResolveProcess(processId) {
    stopResolveWatcher();
    state.resolveProcessId = processId || '';
    if (!state.resolveProcessId) return;
    scheduleResolvePoll(1000);
  }

  // Facebook listing ids are bare numbers; eBay and Goofish ids carry their site
  function isFacebookListingId(listingId) {
    return /^\d{6,25}$/.test(String(listingId || ''));
  }

  async function resolveListing(row) {
    if (!row?.listing_id) return;
    try {
      await postResolveBatch({
        mode: listingResolveMode(row),
        listingId: row.listing_id,
      });
    } catch (error) {
      alert(error.message || 'Listing detail worker could not be started.');
    }
  }

  async function resolveSelected() {
    const selectedRows = state.table?.getSelectedData?.() || [];
    const listingIds = selectedRows
      .filter((row) => isBacklogRow(row))
      .map((row) => row.listing_id)
      .filter(Boolean);
    if (listingIds.length === 0) {
      renderResolveControls('Selected rows are outside the backlog.');
      return;
    }
    try {
      await postResolveBatch({
        mode: 'selected',
        listingIds,
      });
    } catch (error) {
      alert(error.message || 'Selected detail worker could not be started.');
    }
  }

  async function queueSelectedForResolve() {
    if (!state.resolveQueueAvailable) {
      renderResolveControls('Resolve queue is not enabled on this server. Direct processing is available.');
      return;
    }
    const selectedRows = state.table?.getSelectedData?.() || [];
    const listingIds = selectedRows
      .filter((row) => isBacklogRow(row))
      .map((row) => row.listing_id)
      .filter(Boolean);
    if (listingIds.length === 0) {
      renderResolveControls('Selected rows are outside the backlog.');
      return;
    }
    const result = await fetchJson('/api/resolve-queue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingIds }),
    });
    applyResolveQueuePayload(result);
    await loadActiveResolveIds();
    void reloadResolveTasks({ first: true });
    renderResolveControls(resolveTasksMessage(result));
    if (state.hideQueuedResolve) {
      state.table?.deselectRow?.();
      await reloadCurrentPage();
    }
  }

  async function clearResolveQueue(listingIds = []) {
    if (!state.resolveQueueAvailable) {
      renderResolveControls('Resolve queue is not enabled on this server. Direct processing is available.');
      return;
    }
    const result = await fetchJson('/api/resolve-queue', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listingIds }),
    });
    applyResolveQueuePayload(result);
    renderResolveControls(result.clearedCount > 0
      ? `${result.clearedCount} queue row(s) cleared.`
      : 'Resolve queue is clear.');
    await reloadCurrentPage();
  }

  async function resolveQueued() {
    if (!state.resolveQueueAvailable) {
      renderResolveControls('Resolve queue is not enabled on this server. Direct processing is available.');
      return;
    }
    const queuedCount = state.resolveQueueItems.filter((item) => item.status === 'queued').length;
    if (queuedCount === 0) {
      renderResolveControls('Resolve queue is ready.');
      return;
    }
    state.resolving = true;
    renderResolveControls('Starting queued detail worker...');
    try {
      const result = await fetchJson('/api/resolve-queue/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runtimeArgs: runtimeArgs() }),
      });
      applyResolveQueuePayload(result.queue || {});
      await loadActiveResolveIds();
      void reloadResolveTasks({ first: true });
      renderResolveControls(resolveTasksMessage(result));
      await reloadCurrentPage();
    } catch (error) {
      renderResolveControls(`Queued detail worker start issue: ${error.message}`);
      alert(error.message || 'Queued detail worker could not be started.');
    } finally {
      state.resolving = false;
      renderResolveControls();
    }
  }

  async function resolveCurrentView() {
    if (state.total === 0) return;
    const label = state.q ? `current query "${state.q}"` : 'all visible query results';
    if (!confirm(`Process backlog rows matching ${label}?`)) return;
    try {
      await postResolveBatch({
        mode: 'query',
        query: state.q,
        excludeListingIds: queuedExclusionIds(),
        ...currentSortPayload(),
      });
    } catch (error) {
      alert(error.message || 'Current view detail worker could not be started.');
    }
  }

  function renderQueryBuilder() {
    if (!els.queryFieldSelect) return;
    els.queryFieldSelect.innerHTML = state.queryFields.map((field) => (
      `<option value="${escapeHtml(field.value)}">${escapeHtml(field.label)}</option>`
    )).join('');
    updateQueryOperatorOptions();
  }

  function updateQueryOperatorOptions() {
    if (!els.queryFieldSelect || !els.queryOperatorSelect || !els.queryValueInput) return;
    const field = state.queryFields.find((item) => item.value === els.queryFieldSelect.value);
    els.queryOperatorSelect.innerHTML = operatorsForField(field).map((operator) => (
      `<option value="${escapeHtml(operator)}">${escapeHtml(operator)}</option>`
    )).join('');
    if (field?.values?.length) {
      els.queryValueInput.placeholder = field.values.join(', ');
    } else if (field?.type === 'date') {
      els.queryValueInput.placeholder = 'ago(7d) or 2026-05-08';
    } else {
      els.queryValueInput.placeholder = 'Value';
    }
  }

  function addQueryClause() {
    if (!els.queryFieldSelect || !els.queryOperatorSelect || !els.queryValueInput || !els.queryJoinSelect) return;
    const field = els.queryFieldSelect.value;
    const operator = els.queryOperatorSelect.value;
    const rawValue = els.queryValueInput.value.trim();
    if (!field || !operator || !rawValue) return;
    const values = rawValue.split(',').map((item) => item.trim()).filter(Boolean);
    const value = operator === 'in' || operator === '!in'
      ? '(' + values.map(quoteQueryValue).join(', ') + ')'
      : quoteQueryValue(rawValue);
    const clause = `${field} ${operator} ${value}`;
    const current = getQueryControlValue().trim();
    setQueryControlValue(current ? `${current} ${els.queryJoinSelect.value} ${clause}` : clause);
    els.queryValueInput.value = '';
  }

  async function loadQueryFields() {
    if (!els.queryFieldSelect) return;
    const payload = await fetchJson('/api/query-fields');
    state.queryFields = payload.fields || [];
    renderQueryBuilder();
  }

  function applyResolveQueuePayload(payload = {}) {
    state.resolveQueueItems = payload.items || [];
    state.resolveQueueEvents = payload.events || [];
    state.resolveQueueCounts = payload.counts || {};
    state.resolveQueueIds = state.resolveQueueItems
      .filter((item) => item.status === 'queued')
      .map((item) => item.listing_id)
      .filter(Boolean);
  }

  async function loadResolveQueue() {
    let payload = {};
    try {
      payload = await fetchJson('/api/resolve-queue');
      state.resolveQueueAvailable = true;
    } catch (error) {
      state.resolveQueueAvailable = false;
      payload = {};
      state.resolveMessage = 'Resolve queue is not enabled on this server. Direct processing is available.';
    }
    applyResolveQueuePayload(payload);
    await loadActiveResolveIds();
    renderResolveControls();
    void reloadResolveTasks();
    return payload;
  }

  async function loadRows() {
    if (!state.table) return;
    if (state.currentLimit !== state.limit) {
      state.table.setPageSize(state.limit);
      state.currentLimit = state.limit;
    }
    await state.table.setData(apiUrl('/api/listings'));
    renderResolveControls();
  }

  // Reload the rows in place: the same page and scroll position. For refreshes nobody asked
  // for (a resolve finished, the queue changed, new listings arrived), which must not send
  // someone reading page 4 back to page 1. A page that no longer exists (rows went away)
  // falls back to the last one. A new query or page size still starts at page 1 (loadRows).
  async function reloadCurrentPage() {
    if (!state.table) return;
    const holder = document.querySelector('#listingsTable .tabulator-tableholder');
    const scrollTop = holder?.scrollTop || 0;
    const scrollLeft = holder?.scrollLeft || 0;
    const winX = window.scrollX;
    const winY = window.scrollY;
    const page = Number(state.table.getPage?.()) || 1;
    try {
      await state.table.setPage(page);
    } catch (_error) {
      await Promise.resolve(state.table.setPage(Number(state.table.getPageMax?.()) || 1)).catch(() => {});
    }
    if (holder) { holder.scrollTop = scrollTop; holder.scrollLeft = scrollLeft; }
    if (window.scrollX !== winX || window.scrollY !== winY) window.scrollTo(winX, winY);
    renderResolveControls();
  }

  function isAllListingsResultView() {
    return state.activeListingView === 'queryResultsView'
      && !String(state.q || '').trim()
      && queuedExclusionIds().length === 0;
  }

  async function refreshAllListingsIfTotalChanged(totalRows) {
    const nextTotal = Number(totalRows);
    if (!Number.isFinite(nextTotal) || !state.table || !isAllListingsResultView()) {
      return false;
    }
    if (state.total === nextTotal) {
      return false;
    }
    await reloadCurrentPage();
    return true;
  }

  async function applyQuery(query, applyOptions = {}) {
    const nextQuery = String(query || '').trim();
    const querySource = querySourceFromText(nextQuery);
    if (querySource !== 'listings' && typeof config.routeQuerySource === 'function') {
      state.q = nextQuery;
      setQueryControlValue(state.q);
      syncSavedQuerySelect(state.q);
      state.querySuggestions = [];
      state.querySuggestionIndex = -1;
      renderQueryAssist();
      if (await config.routeQuerySource(querySource, state.q)) {
        return;
      }
    }
    state.q = nextQuery;
    setQueryControlValue(state.q);
    syncSavedQuerySelect(state.q);
    state.querySuggestions = [];
    state.querySuggestionIndex = -1;
    renderQueryAssist();
    state.selectedSnapshotListingId = '';
    renderSnapshotPanel(null);
    updateQueryParam(state.q, { replace: applyOptions.replace === true });
    document.dispatchEvent(new CustomEvent('marketplace-query-applied', {
      detail: { query: state.q },
    }));
    await loadRows();
  }

  async function setListingView(viewId, options = {}) {
    const normalizedView = (viewId === 'resolveQueueAuditView') ? 'resolveQueueView'
      : (viewId === 'backlogQueueView') ? 'queryResultsView'
      : viewId;
    const allowedViews = new Set(['queryResultsView', 'resolveQueueView']);
    const nextViewId = allowedViews.has(normalizedView) ? normalizedView : 'queryResultsView';
    const tab = document.querySelector(`.listing-subtabs .subtab[data-listing-view="${nextViewId}"]`);
    const view = document.getElementById(nextViewId);
    if (!tab || !view) return;
    for (const item of document.querySelectorAll('.listing-subtabs .subtab')) item.classList.remove('active');
    for (const item of document.querySelectorAll('.listing-view')) item.classList.remove('active');
    tab.classList.add('active');
    view.classList.add('active');
    watchResolveTasks(nextViewId === 'resolveQueueView');
    if (nextViewId === 'resolveQueueView' && options.load !== false) {
      void loadResolveGroups();
      await loadResolveQueue();
    }
    if (options.notify) {
      document.dispatchEvent(new CustomEvent('marketplace-listing-view-change', {
        detail: { listingView: nextViewId },
      }));
    }
  }

  function activeListingView() {
    return document.querySelector('.listing-view.active')?.id || 'queryResultsView';
  }

  function bindEvents() {
    bindSnapshotArrowNavigation();
    for (const tab of document.querySelectorAll('.listing-subtabs .subtab')) {
      tab.addEventListener('click', async () => {
        await setListingView(tab.dataset.listingView, { notify: true });
      });
    }
    document.getElementById('queryForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      await applyQuery(getQueryControlValue());
    });
    const bindQueryControl = (control) => {
      if (!control) return;
      control.addEventListener('input', () => {
        syncQueryFromControl(control);
        renderLocalQueryCompletion(control);
        scheduleQueryCompletion();
      });
      control.addEventListener('focus', () => {
        renderLocalQueryCompletion(control);
        scheduleQueryCompletion();
      });
      control.addEventListener('blur', () => {
        setTimeout(() => {
          state.querySuggestions = [];
          state.querySuggestionIndex = -1;
          renderQueryAssist();
        }, 120);
      });
      control.addEventListener('scroll', () => {
        if (control === els.queryEditor && els.queryHighlight) {
          els.queryHighlight.scrollTop = control.scrollTop;
          els.queryHighlight.scrollLeft = control.scrollLeft;
        }
      });
      control.addEventListener('keydown', (event) => {
        if (control === els.queryEditor && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          document.getElementById('queryForm').requestSubmit();
          return;
        }
      if (!state.querySuggestions.length || els.queryAutocomplete?.hidden) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        state.querySuggestionIndex = (state.querySuggestionIndex + 1) % state.querySuggestions.length;
        renderQueryAssist();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        state.querySuggestionIndex = (state.querySuggestionIndex - 1 + state.querySuggestions.length) % state.querySuggestions.length;
        renderQueryAssist();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        applyQuerySuggestion(state.querySuggestions[state.querySuggestionIndex] || state.querySuggestions[0]);
      } else if (event.key === 'Escape') {
        state.querySuggestions = [];
        state.querySuggestionIndex = -1;
        renderQueryAssist();
      }
      });
    };
    bindQueryControl(els.queryInput);
    bindQueryControl(els.queryEditor);
    for (const button of els.queryModeButtons || []) {
      button.addEventListener('click', () => {
        const previous = activeQueryControl();
        syncQueryFromControl(previous);
        setQueryMode(button.dataset.queryMode);
        activeQueryControl()?.focus();
      });
    }
    els.queryAutocomplete?.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const button = event.target.closest('.query-suggestion');
      if (!button) return;
      const index = Number.parseInt(button.dataset.index, 10);
      applyQuerySuggestion(state.querySuggestions[index]);
    });
    document.getElementById('clearButton').addEventListener('click', async () => {
      await applyQuery('');
    });
    document.getElementById('saveQueryButton')?.addEventListener('click', () => {
      saveCurrentQuery({ defaultShowInOverview: true }).catch((error) => {
        alert(error.message || 'Query could not be saved.');
      });
    });
    document.getElementById('copyQueryButton')?.addEventListener('click', () => {
      copyCurrentQuery().catch((error) => {
        alert(error.message || 'Query could not be copied.');
      });
    });
    document.getElementById('formatQueryButton')?.addEventListener('click', () => {
      const formatted = formatQueryText(getQueryControlValue());
      setQueryControlValue(formatted);
      activeQueryControl()?.focus();
      renderQueryAssist();
    });
    els.queryResultDetailCloseButton?.addEventListener('click', () => els.queryResultDetailDialog?.close());
    els.queryResultCopyButton?.addEventListener('click', () => {
      copyText(els.queryResultDetailQuery?.value || '').catch((error) => {
        alert(error.message || 'Query could not be copied.');
      });
    });
    els.queryResultChart?.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-query-price-min][data-query-price-max]');
      if (!button) return;
      const min = Number.parseFloat(button.dataset.queryPriceMin);
      const max = Number.parseFloat(button.dataset.queryPriceMax);
      if (!Number.isFinite(min) || !Number.isFinite(max)) return;
      els.queryResultDetailDialog?.close();
      try {
        await applyQuery(queryWithPriceRange(state.q, min, max, button.dataset.queryPriceCurrency));
      } catch (error) {
        alert(error.message || 'Price range query could not be applied.');
      }
    });
    els.queryFieldSelect?.addEventListener('change', updateQueryOperatorOptions);
    document.getElementById('addClauseButton')?.addEventListener('click', addQueryClause);
    document.getElementById('wrapQueryButton')?.addEventListener('click', () => {
      const current = getQueryControlValue().trim();
      if (current) setQueryControlValue('(' + current + ')');
    });
    for (const button of document.querySelectorAll('.example-query')) {
      button.addEventListener('click', async () => {
        await applyQuery(button.dataset.query || '');
      });
    }
    els.listingStatusTools?.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-query]');
      if (!button) return;
      await applyQuery(button.dataset.query || '');
    });
    els.listingLimitSelect?.addEventListener('change', async () => {
      state.limit = Number.parseInt(els.listingLimitSelect.value, 10) || 25;
      await loadRows();
    });
    document.getElementById('refreshListingsButton')?.addEventListener('click', loadRows);
    els.queueSelectedButton.addEventListener('click', () => {
      queueSelectedForResolve().catch((error) => {
        renderResolveControls(`Queue update issue: ${error.message}`);
        alert(error.message || 'Selected rows could not be added to queue.');
      });
    });
    els.resolveQueuedButton.addEventListener('click', resolveQueued);
    els.clearResolveQueueButton.addEventListener('click', () => {
      clearResolveQueue().catch((error) => {
        renderResolveControls(`Queue clear issue: ${error.message}`);
        alert(error.message || 'Resolve queue could not be cleared.');
      });
    });
    els.hideQueuedResolveCheckbox.addEventListener('change', async () => {
      state.hideQueuedResolve = els.hideQueuedResolveCheckbox.checked;
      await loadRows();
    });
    els.manualListingAddButton?.addEventListener('click', () => {
      addManualListing({
        url: els.manualListingUrl.value,
        fetchNow: els.manualListingFetchNow.checked,
      }).catch((error) => {
        alert(error.message || 'Listing URL could not be added.');
      });
    });
    els.manualListingUrl?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addManualListing({
        url: els.manualListingUrl.value,
        fetchNow: els.manualListingFetchNow.checked,
      }).catch((error) => {
        alert(error.message || 'Listing URL could not be added.');
      });
    });
    els.addUrlsForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      void addUrlsForWorkers();
    });
    els.addUrlsInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void addUrlsForWorkers();
      }
    });
    els.resolveSelectedButton.addEventListener('click', resolveSelected);
    els.resolveCurrentButton.addEventListener('click', resolveCurrentView);
    els.toggleSelectModeButton?.addEventListener('click', () => {
      setSelectMode(!state.selectMode);
      // on a phone, get the drawer out of the way so rows can be ticked
      if (state.selectMode && isBulkDrawer()) setBulkDrawer(false);
    });
    els.resultsBulkHandle?.addEventListener('click', (event) => {
      event.stopPropagation();
      setBulkDrawer(!isBulkOpen());
    });
    els.resultsBulkClose?.addEventListener('click', () => setBulkDrawer(false));
    splitViewQuery?.addEventListener?.('change', () => syncBulkDock());
    bulkDrawerQuery?.addEventListener?.('change', () => {
      els.resultsBulkBar?.classList.remove('is-open');
      closeBulkPopovers();
      syncBulkDock();
    });
    syncBulkDock({ resize: false });
    document.addEventListener('click', (event) => {
      if (isBulkDrawer() && els.resultsBulkBar?.classList.contains('is-open') && !clickedWithin(event, '#resultsBulkBar, #resultsBulkHandle')) setBulkDrawer(false);
    });
    els.selectPageListingsButton?.addEventListener('click', selectCurrentPageListings);
    els.clearSelectedListingsButton?.addEventListener('click', () => {
      state.bulkSelectedIds.clear();
      syncBulkRowVisuals();
      syncResultsBulkBar();
    });
    els.bulkResolveScope?.addEventListener('change', syncResultsBulkBar);
    els.bulkResolveLimit?.addEventListener('change', syncResultsBulkBar);
    els.bulkScheduleToggleButton?.addEventListener('click', (event) => {
      event.stopPropagation();
      const opening = Boolean(els.bulkSchedulePopover?.hidden);
      closeBulkPopovers();
      if (opening && els.bulkSchedulePopover) {
        if (els.bulkScheduleQueryPreview) {
          els.bulkScheduleQueryPreview.textContent = state.q ? `Query: ${state.q}` : 'All matching listings';
        }
        if (els.bulkScheduleLabelInput && !els.bulkScheduleLabelInput.value) {
          els.bulkScheduleLabelInput.value = state.q ? state.q.slice(0, 60) : 'Filtered listings';
        }
        els.bulkSchedulePopover.hidden = false;
        els.bulkScheduleToggleButton.setAttribute('aria-expanded', 'true');
      }
    });
    els.columnsToggleButton?.addEventListener('click', (event) => {
      event.stopPropagation();
      const opening = Boolean(els.columnsPopover?.hidden);
      closeBulkPopovers();
      if (opening && els.columnsPopover) {
        els.columnsPopover.hidden = false;
        els.columnsToggleButton.setAttribute('aria-expanded', 'true');
        renderColumnsPanel();
      }
    });
    els.columnsPopover?.addEventListener('change', (event) => {
      const box = event.target.closest('[data-column-show]');
      const field = box?.closest('[data-field]')?.dataset.field;
      if (field) updateColumnPrefs(setColumnShown(state.columnPrefs, field, box.checked));
    });
    els.columnsPopover?.addEventListener('click', (event) => {
      const move = event.target.closest('[data-column-move]');
      if (move) {
        const field = move.closest('[data-field]')?.dataset.field;
        if (field) updateColumnPrefs(moveColumn(state.columnPrefs, field, Number(move.dataset.columnMove)));
        els.columnsPopover.querySelector(`[data-field="${CSS.escape(field)}"] [data-column-move="${move.dataset.columnMove}"]`)?.focus();
        return;
      }
      if (event.target.closest('[data-column-reset]')) {
        clearColumnPrefs();
        updateColumnPrefs(loadColumnPrefs(COLUMNS));
      }
    });
    els.bulkScheduleCancelButton?.addEventListener('click', closeBulkPopovers);
    els.bulkSchedulePopover?.addEventListener('submit', (event) => { void saveResolveQuerySchedule(event); });
    document.addEventListener('click', (event) => {
      if (!clickedWithin(event, '#bulkScheduleWrap, #columnsWrap')) closeBulkPopovers();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { closeBulkPopovers(); if (isBulkDrawer()) setBulkDrawer(false); }
    });
    els.resultsResolveSelectedButton?.addEventListener('click', () => { void resolveBulkSelectedFromResults(); });
    els.resultsResolveFilteredButton?.addEventListener('click', () => { void resolveFilteredFromResults(); });
    els.refreshResolveGroupsButton?.addEventListener('click', () => { void loadResolveGroups(); });
    // pasting URLs lives on the Resolve Queue tab (Add URLs)
    els.manualListingAddBacklogButton?.addEventListener('click', async () => {
      await setListingView('resolveQueueView', { notify: true });
      els.addUrlsInput?.focus();
    });
    document.getElementById('manualListingCloseButton')?.addEventListener('click', () => els.manualListingDialog?.close());
    els.manualListingForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      addManualListing({
        url: els.manualListingDialogUrl.value,
        fetchNow: els.manualListingDialogFetchNow.checked,
      }).catch(() => {});
    });
    els.refreshBacklogButton.addEventListener('click', () => {
      loadBacklogQueue().catch((error) => {
        els.backlogMeta.textContent = `Backlog could not be loaded: ${error.message}`;
      });
    });
    for (const control of [
      els.backlogStatusFilter,
      els.backlogSourceFilter,
      els.backlogOrder,
      els.backlogSeenTimeField,
      els.backlogMaxAttempts,
      els.backlogRetryDelaySeconds,
    ]) {
      control.addEventListener('change', () => {
        loadBacklogQueue().catch((error) => {
          els.backlogMeta.textContent = `Backlog could not be loaded: ${error.message}`;
        });
      });
    }
    for (const control of [els.backlogKeywordFilter, els.backlogSeenAfter, els.backlogSeenBefore]) {
      control.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        loadBacklogQueue().catch((error) => {
          els.backlogMeta.textContent = `Backlog could not be loaded: ${error.message}`;
        });
      });
    }
    els.queueBacklogSelectedButton.addEventListener('click', () => {
      queueBacklogIds(state.selectedBacklogQueueIds, 'Backlog selection').catch((error) => {
        renderResolveControls(`Backlog queue issue: ${error.message}`);
        alert(error.message || 'Selected backlog rows could not be added.');
      });
    });
    els.queueBacklogVisibleButton.addEventListener('click', () => {
      const resolving = new Set(state.activeResolveIds || []);
      const visibleIds = state.backlogRows
        .map((row) => row.listing_id)
        .filter((listingId) => listingId && !resolving.has(listingId));
      if (!window.confirm(`Resolve the ${visibleIds.length} listings on this page? Each becomes a task for the workers.`)) return;
      queueBacklogIds(visibleIds, 'Backlog page').catch((error) => {
        renderResolveControls(`Backlog queue issue: ${error.message}`);
        alert(error.message || 'Visible backlog rows could not be added.');
      });
    });
    // Floating helper when selecting text inside an item detail view to create a title filter.
    const selectionHelper = document.createElement('div');
    selectionHelper.id = 'selectionFilterHelper';
    selectionHelper.className = 'selection-filter-helper';
    selectionHelper.setAttribute('role', 'toolbar');
    selectionHelper.setAttribute('aria-label', 'Filter by selected text');
    selectionHelper.hidden = true;
    const filterTitleBtn = document.createElement('button');
    filterTitleBtn.type = 'button';
    filterTitleBtn.dataset.selectionAction = 'replace';
    const appendFilterBtn = document.createElement('button');
    appendFilterBtn.type = 'button';
    appendFilterBtn.className = 'secondary';
    appendFilterBtn.dataset.selectionAction = 'append';
    appendFilterBtn.textContent = '+ Add to filter';
    selectionHelper.append(filterTitleBtn, appendFilterBtn);
    document.body.append(selectionHelper);

    let selectedKeyword = '';
    let selectionTimer = null;
    const hideSelectionHelper = () => {
      selectedKeyword = '';
      selectionHelper.hidden = true;
    };
    const selectionDetailContainer = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      if (!el || el.closest('input, textarea, select, button, #selectionFilterHelper')) return null;
      return el.closest('#snapshotPanel, #recommendationDetailDialog');
    };
    const updateSelectionHelper = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.rangeCount) { hideSelectionHelper(); return; }
      const raw = sel.toString().replace(/\s+/g, ' ').trim();
      if (!raw || raw.length > 120) { hideSelectionHelper(); return; }
      const range = sel.getRangeAt(0);
      const container = selectionDetailContainer(range.commonAncestorContainer);
      if (!container || container.hidden) { hideSelectionHelper(); return; }
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) { hideSelectionHelper(); return; }
      selectedKeyword = raw;
      const preview = raw.length > 28 ? `${raw.slice(0, 27)}…` : raw;
      filterTitleBtn.textContent = `Filter title: "${preview}"`;
      filterTitleBtn.title = `Filter listings where title contains "${raw}"`;
      appendFilterBtn.hidden = !String(state.q || '').trim();
      const mountHost = container.tagName === 'DIALOG' ? container : document.body;
      if (selectionHelper.parentElement !== mountHost) mountHost.append(selectionHelper);
      selectionHelper.hidden = false;
      const helperRect = selectionHelper.getBoundingClientRect();
      const top = rect.top - helperRect.height - 8 >= 8
        ? rect.top - helperRect.height - 8
        : Math.min(window.innerHeight - helperRect.height - 8, rect.bottom + 8);
      const left = Math.max(8, Math.min(window.innerWidth - helperRect.width - 8, rect.left + (rect.width - helperRect.width) / 2));
      selectionHelper.style.top = `${Math.round(top)}px`;
      selectionHelper.style.left = `${Math.round(left)}px`;
    };
    const scheduleSelectionHelper = () => {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(updateSelectionHelper, 40);
    };
    document.addEventListener('selectionchange', scheduleSelectionHelper);
    document.addEventListener('mouseup', scheduleSelectionHelper);
    document.addEventListener('keyup', (event) => {
      if (event.key === 'Escape') hideSelectionHelper();
      else scheduleSelectionHelper();
    });
    window.addEventListener('scroll', hideSelectionHelper, true);
    selectionHelper.addEventListener('pointerdown', (event) => event.preventDefault());
    selectionHelper.addEventListener('click', async (event) => {
      const btn = event.target.closest('button[data-selection-action]');
      if (!btn || !selectedKeyword) return;
      const keyword = selectedKeyword;
      const append = btn.dataset.selectionAction === 'append';
      hideSelectionHelper();
      window.getSelection?.()?.removeAllRanges?.();
      const recDialog = document.getElementById('recommendationDetailDialog');
      if (recDialog?.open) recDialog.close();
      const nextQuery = queryWithTitleKeyword(state.q, keyword, { append });
      if (window.location.hash && !window.location.hash.startsWith('#/listings')) {
        window.location.hash = '#/listings';
      }
      await applyQuery(nextQuery);
    });

    const closeSnapshot = () => {
      state.selectedSnapshotListingId = '';
      renderSnapshotPanel(null);
    };
    document.getElementById('closeSnapshotButton').addEventListener('click', closeSnapshot);
    document.getElementById('backToListingsButton')?.addEventListener('click', closeSnapshot);
    document.getElementById('copySnapshotUrlButton')?.addEventListener('click', async (event) => {
      const id = state.selectedSnapshotListingId;
      if (!id) return;
      const btn = event.currentTarget;
      const restUrl = `${window.location.origin}/listings/${encodeURIComponent(id)}`;
      try {
        await navigator.clipboard.writeText(restUrl);
        btn.textContent = 'Copied URL';
        setTimeout(() => { btn.textContent = 'Copy URL'; }, 1500);
      } catch {
        window.prompt('Item URL:', restUrl);
      }
    });
    els.snapshotPanel.addEventListener('click', (event) => {
      const drillButton = event.target.closest('[data-drill-query]');
      if (!drillButton) return;
      event.preventDefault();
      renderSnapshotPanel(null);
      applyQuery(drillButton.dataset.drillQuery);
    });
    // the Watch button follows the shared watched state (loaded once, kept by the Watchlist)
    watchState.configure(fetchJson);
    const paintWatchButtons = () => {
      for (const watch of els.snapshotLinks.querySelectorAll('[data-watch-toggle]')) {
        watch.textContent = watchButtonLabel(watch.dataset.listingId);
        watch.setAttribute('aria-pressed', String(watchState.has(watch.dataset.listingId)));
      }
    };
    watchState.onChange(paintWatchButtons);
    void watchState.load();
    els.snapshotLinks.addEventListener('click', async (event) => {
      const watch = event.target.closest('[data-watch-toggle]');
      if (watch) {
        watch.disabled = true;
        try {
          await watchState.toggle(watch.dataset.listingId);
        } catch (error) {
          alert(error.message || 'The watchlist could not be changed.');
        } finally {
          watch.disabled = false;
          paintWatchButtons();
        }
        return;
      }
      const itemTask = event.target.closest('[data-item-task]');
      if (itemTask) {
        const listingId = itemTask.dataset.listingId;
        const row = state.rows.find((item) => item.listing_id === listingId)
          || state.backlogRows.find((item) => item.listing_id === listingId);
        // the pane's own title when the row is not on the loaded page (opened from a link)
        const title = row ? listingDisplayTitle(row) : (els.snapshotTitle?.textContent || '').trim();
        void openItemTaskDialog({ fetchJson, listing: { listing_id: listingId, title }, operation: itemTask.dataset.itemTask });
        return;
      }
      const button = event.target.closest('.snapshot-resolve-button');
      if (!button) return;
      const row = state.rows.find((item) => item.listing_id === button.dataset.listingId)
        || state.backlogRows.find((item) => item.listing_id === button.dataset.listingId)
        || state.resolveQueueItems.find((item) => item.listing_id === button.dataset.listingId);
      showPaneResolve(button.dataset.listingId, 'Sending to a worker…');
      resolveListing(row || { listing_id: button.dataset.listingId, detail_status: 'done' });
    });
    // a dialog opened from the item (Search similar, Explore) sits over it: its own taps and
    // Escape close the dialog only, never the item beneath
    const inDialog = (target) => Boolean(target?.closest?.('dialog'));
    const dialogOpen = () => Boolean(document.querySelector('dialog[open]'));
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || els.snapshotPanel.hidden || dialogOpen() || inDialog(event.target)) return;
      state.selectedSnapshotListingId = '';
      renderSnapshotPanel(null);
    });
    let downOutsideSnapshot = false;
    const isModalSnapshot = () => (
      !els.snapshotPanel.hidden
      && !document.body.classList.contains('listing-standalone-page')
      && window.innerWidth < 1180
    );
    document.addEventListener('pointerdown', (event) => {
      downOutsideSnapshot = isModalSnapshot() && !els.snapshotPanel.contains(event.target) && !inDialog(event.target) && !dialogOpen();
    });
    document.addEventListener('click', (event) => {
      const shouldClose = downOutsideSnapshot && isModalSnapshot() && !els.snapshotPanel.contains(event.target) && !inDialog(event.target);
      downOutsideSnapshot = false;
      if (shouldClose) closeSnapshot();
    });
    window.addEventListener('resize', () => {
      positionSnapshotPanel();
      resizeListingsTable();
    });
    window.visualViewport?.addEventListener?.('resize', resizeListingsTable);
    window.addEventListener('scroll', positionSnapshotPanel, { passive: true });
  }

  function savedQueriesForOverview(options = {}) {
    const includeAll = options.includeAll === true;
    return state.savedQueries
      .filter((item) => includeAll || item.showInOverview === true)
      .map((item) => ({
        id: item.id,
        label: item.label,
        query: item.query,
        source: item.source,
        showInOverview: item.showInOverview === true,
      }));
  }

  function toggleSavedQueryOverview(id) {
    return toggleSavedQueryOverviewAsync(id);
  }

  async function toggleSavedQueryOverviewAsync(id) {
    const item = state.savedQueries.find((candidate) => candidate.id === id);
    if (!item) return null;
    if (item.source === 'default') {
      const payload = await fetchJson('/api/saved-queries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: item.id,
          label: item.label,
          query: item.query,
          showInOverview: item.showInOverview !== true,
        }),
      });
      return upsertSavedQueryInState(payload.query);
    }
    if (item.source !== 'server') {
      const payload = await fetchJson('/api/saved-queries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: item.label,
          query: item.query,
          showInOverview: item.showInOverview !== true,
        }),
      });
      return upsertSavedQueryInState(payload.query);
    }
    const payload = await fetchJson(`/api/saved-queries/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ showInOverview: item.showInOverview !== true }),
    });
    return upsertSavedQueryInState(payload.query);
  }

  return {
    bindEvents,
    renderHead,
    renderInitialShell,
    loadQueryFields,
    loadResolveQueue,
    loadBacklogQueue,
    loadRows,
    reloadCurrentPage,
    hasLoadedRows: () => Boolean(state.table && state.rowsLoaded),
    resize: resizeListingsTable,
    applyQuery,
    saveCurrentQuery,
    ensureSavedQueriesLoaded,
    reloadSavedQueries,
    savedQueriesForOverview,
    toggleSavedQueryOverview,
    setListingView,
    activeListingView,
    openListingById,
    closeListingDetail: () => renderSnapshotPanel(null, { syncUrl: false }),
    refreshAllListingsIfTotalChanged,
  };
}
