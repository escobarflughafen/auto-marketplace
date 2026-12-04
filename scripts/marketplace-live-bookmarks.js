'use strict';

// Bookmarks for the Live browser: the pages each site adapter offers (quickPages: feed,
// search with {query}), plus pages people save. Saved bookmarks are shared by everyone
// using this dashboard and kept in artifacts/live-view/bookmarks.json. Only public
// http(s) addresses can be saved (the same rule as the address bar and the egress guard).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_BOOKMARKS = 200;
const MAX_LABEL = 80;

function cleanLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
}

function createBookmarkStore({ rootDir, sites = require('./marketplace-sites'), guard = require('./marketplace-egress-guard') }) {
  const file = path.join(rootDir, 'artifacts', 'live-view', 'bookmarks.json');
  const describe = (url) => {
    const kind = sites.classifyListingUrl(url.replace('{query}', 'x'));
    return { site: kind.site || '', type: kind.type, collectable: kind.type !== 'other' };
  };

  function readSaved() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.bookmarks) ? data.bookmarks : [];
    } catch { return []; }
  }
  function writeSaved(bookmarks) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ bookmarks }, null, 2)}\n`);
    fs.renameSync(tmp, file);
  }

  function builtIn() {
    return sites.siteAdapters().flatMap((site) => (site.quickPages || []).map((page, n) => ({
      id: `${site.id}-${n}`,
      label: page.label,
      url: page.url,
      needsQuery: page.url.includes('{query}'),
      builtIn: true,
      ...describe(page.url),
    })));
  }

  function list() {
    return { builtIn: builtIn(), saved: readSaved().map((b) => ({ ...b, ...describe(b.url) })) };
  }

  function add({ label, url }) {
    let parsed;
    try { parsed = new URL(String(url || '').trim()); } catch { throw Object.assign(new Error('That is not a web address'), { status: 400 }); }
    if (!guard.isOpenableUrl(parsed.href)) {
      throw Object.assign(new Error('Only sites on the public internet can be bookmarked'), { status: 400 });
    }
    const saved = readSaved();
    const existing = saved.find((b) => b.url === parsed.href);
    if (existing) return existing;
    if (saved.length >= MAX_BOOKMARKS) throw Object.assign(new Error(`At most ${MAX_BOOKMARKS} bookmarks`), { status: 400 });
    const bookmark = {
      id: crypto.randomUUID(),
      label: cleanLabel(label) || parsed.hostname + parsed.pathname,
      url: parsed.href,
      addedAt: new Date().toISOString(),
    };
    writeSaved([...saved, bookmark]);
    return bookmark;
  }

  function remove(id) {
    const saved = readSaved();
    const kept = saved.filter((b) => b.id !== id);
    if (kept.length === saved.length) return false;
    writeSaved(kept);
    return true;
  }

  return { add, list, remove, file };
}

// The address a bookmark opens: {query} filled with the search words.
function bookmarkUrl(url, query = '') {
  if (!String(url).includes('{query}')) return String(url);
  const words = String(query || '').trim();
  if (!words) throw Object.assign(new Error('Search words are needed'), { status: 400 });
  return String(url).replace('{query}', encodeURIComponent(words));
}

module.exports = { MAX_BOOKMARKS, bookmarkUrl, createBookmarkStore };
