'use strict';

// Short, countable codes for why a task attempt (or a server request) failed. The free
// text stays as it is; the code is what lists, filters and counts use. Order matters:
// the first rule that matches wins, so specific causes come before broad ones.

const ERROR_CODES = Object.freeze({
  server_error: 'Server error',
  signed_out: 'Signed out',
  login_wall: 'Login page shown',
  blocked: 'Blocked or verification',
  listing_unavailable: 'Listing unavailable',
  detail_inaccessible: 'Listing not shown',
  no_results: 'No results',
  timeout: 'Timed out',
  network: 'Network error',
  browser_closed: 'Browser closed or crashed',
  lease_expired: 'Lease expired',
  worker_restarted: 'Worker restarted',
  profile_busy: 'Browser profile busy',
  cancelled: 'Cancelled',
  unknown: 'Other',
});

const RULES = [
  ['lease_expired', /^lease expired$/i],
  ['worker_restarted', /worker restarted/i],
  ['profile_busy', /\b(profile_busy|draining)\b|profile (is )?(busy|in use)/i],
  ['cancelled', /\bcancel(l)?ed\b/i],
  ['server_error', /\bis not a function\b|cannot read propert|\b(type|reference|syntax|range)error\b|internal (server )?error|task result projection|\bHTTP 5\d\d\b|\bstatus 5\d\d\b/i],
  ['signed_out', /signed[_ ]?out|not signed in|sign-?in (is )?required|auth(entication)?[_ ]required|session (has )?expired|logged out/i],
  ['login_wall', /\/login\b|login page|log in to (continue|see)|\/checkpoint\b/i],
  ['blocked', /captcha|verify (that )?you('| a)re (a )?human|slide to verify|rate[- ]?limit|too many requests|\bblocked\b|punish|x5sec|security check/i],
  // the page came up without the listing (deleted, or hidden from this browser): not proof it is gone
  ['detail_inaccessible', /details are not accessible|did not show this listing|instead of the listing/i],
  ['listing_unavailable', /no longer available|listing (is )?(unavailable|removed|deleted)|listing_unavailable|item (has been )?(sold|removed)|page (was )?not found|\b404\b/i],
  ['no_results', /no[_ ]results/i],
  ['timeout', /timeout \d+ ?ms exceeded|timed out|\btimeout\b|ETIMEDOUT/i],
  ['network', /net::ERR_|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network error/i],
  ['browser_closed', /target (page, context or browser )?(has been )?closed|browser has (been )?(closed|disconnected)|page crashed|browser crashed|protocol error/i],
];

// -> one of ERROR_CODES' keys, or '' when there is no error
function classifyErrorCode(message) {
  const text = String(message ?? '').trim();
  if (!text) return '';
  for (const [code, pattern] of RULES) {
    if (pattern.test(text)) return code;
  }
  return 'unknown';
}

function errorCodeLabel(code) {
  return ERROR_CODES[code] || '';
}

module.exports = {
  ERROR_CODES,
  classifyErrorCode,
  errorCodeLabel,
};
