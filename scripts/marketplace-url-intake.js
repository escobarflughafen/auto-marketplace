'use strict';

// Add URLs: what a pasted list of marketplace URLs turns into. Each line is checked
// (openable, a supported site), classified the same way the Live view classifies the
// page on screen (marketplace-sites.js classifyListingUrl), and mapped onto a task the
// workers already run:
//   listing page                       -> resolve that listing        (resolve)
//   Facebook Marketplace feed          -> Facebook homepage collect   (collect, facebook_homepage)
//   search page, search words only     -> search collect              (collect, <site>_search)
// Pages the current tasks cannot reproduce are refused with a reason instead of being
// collected wrongly: a search or category page with filters (price, radius, sort...)
// would lose them, and a Goofish home page has no collector yet. These are what a
// future "collect this exact page" task is for.
//
// This module decides only; the server creates the listing rows and tasks.

const { isOpenableUrl } = require('./marketplace-egress-guard');
const { classifyListingUrl, siteById } = require('./marketplace-sites');

const MAX_URLS = 200;
// tracking and share parameters that do not change what a page lists
const IGNORED_PARAMS = /^(utm_\w+|ref|ref\w*|referral\w*|tracking|fbclid|mibextid|rdid|share_url|spm|spm\w*|from|scm|_t|ut_sk|tk|wfr|sourceType|share\w*)$/i;

function splitUrls(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split(/[\s,]+/);
  return lines.map((line) => String(line || '').trim()).filter(Boolean);
}

function extraParams(url, allowed) {
  const extras = [];
  for (const name of url.searchParams.keys()) {
    if (allowed.includes(name) || IGNORED_PARAMS.test(name)) continue;
    if (!extras.includes(name)) extras.push(name);
  }
  return extras;
}

function planUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return { url: raw, action: 'rejected', reason: 'Not a URL.' }; }
  if (!/^https?:$/.test(url.protocol) || !isOpenableUrl(url.href)) {
    return { url: raw, action: 'rejected', reason: 'Only public http(s) addresses can be opened.' };
  }
  const kind = classifyListingUrl(url.href);
  const site = kind.site || '';
  const label = siteById(site)?.label || site;
  if (kind.type === 'detail') {
    return { url: raw, action: 'resolve', site, listingId: kind.listingId, itemId: kind.itemId, href: kind.href, key: `resolve:${kind.listingId}` };
  }
  if (kind.type === 'search') {
    const extras = extraParams(url, site === 'facebook' ? ['query'] : ['q']);
    if (kind.area || extras.length) {
      return {
        url: raw, action: 'rejected', site,
        reason: `This ${label} search has ${kind.area ? `an area (${kind.area})` : ''}${kind.area && extras.length ? ' and ' : ''}${extras.length ? `filters (${extras.join(', ')})` : ''}; a search task would run without them. Paste a plain search, or open it in the Live browser and collect it there.`,
      };
    }
    const strategy = `${site}_search`;
    return { url: raw, action: 'collect', site, strategy, query: kind.query, key: `${strategy}:${kind.query.toLowerCase()}` };
  }
  if (kind.type === 'homepage') {
    if (site !== 'facebook') {
      return { url: raw, action: 'rejected', site, reason: `${label} home page collecting is not a task yet; search it or collect it in the Live browser.` };
    }
    if (kind.area || kind.category || extraParams(url, []).length) {
      return { url: raw, action: 'rejected', site, reason: 'Only the plain Marketplace feed can be collected as a task; an area or category page would be collected as the main feed.' };
    }
    return { url: raw, action: 'collect', site, strategy: 'facebook_homepage', query: '', key: 'facebook_homepage' };
  }
  return { url: raw, action: 'rejected', site, reason: kind.reason ? `${kind.reason[0].toUpperCase()}${kind.reason.slice(1)}.` : 'Not a listing, search or feed page.' };
}

// -> { entries: [{ url, action: resolve|collect|duplicate|rejected, ... }], counts, truncated }
function planUrlIntake(input, { max = MAX_URLS } = {}) {
  const urls = splitUrls(input);
  const truncated = urls.length > max ? urls.length - max : 0;
  const seen = new Set();
  const entries = urls.slice(0, max).map((raw) => {
    const entry = planUrl(raw);
    if (entry.key) {
      if (seen.has(entry.key)) return { url: raw, action: 'duplicate', reason: 'Listed earlier in this paste.' };
      seen.add(entry.key);
    }
    return entry;
  });
  const counts = {};
  for (const entry of entries) counts[entry.action] = (counts[entry.action] || 0) + 1;
  return { entries, counts, truncated };
}

module.exports = { MAX_URLS, planUrlIntake };
