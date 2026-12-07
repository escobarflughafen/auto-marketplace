'use strict';

// Which part of Facebook Marketplace a task looks at: an area in the URL and a radius.
//
// Facebook reads the area from the path, /marketplace/<area>/…, where <area> is either a
// name Facebook chose (nyc, la, philly, sanantonio — not guessable) or a numeric place id
// for smaller places (Bellingham is 107946072559714). An area it does not know is not an
// error: it redirects to /marketplace/ in the visitor's own city, so every page we collect
// is checked against the area we asked for (checkFacebookArea).
//
// The radius is read from radius_in_km on feed and category pages and from radius on
// search pages, so both are always sent. A plain /marketplace/search with no area shows
// San Francisco, so every URL carries an area; tasks default to Vancouver.
//
// Probed signed out on 2026-12-07; see VERIFIED_FACEBOOK_AREAS.

const {
  FACEBOOK_UNKNOWN_AREA_SLUGS,
  getKnownMarketplaceAreaFromLocation,
  inferMarketplaceAreaFromLocation,
} = require('./marketplace-utils');

const FACEBOOK_DEFAULT_AREA = 'vancouver';
const MAX_RADIUS_KM = 500;

// Cities whose area Facebook gave us through its own location picker, and that showed the
// right city with a 40 km search. label is what Facebook prints after "Location: ".
const VERIFIED_FACEBOOK_AREAS = Object.freeze([
  // Canada
  { area: 'vancouver', label: 'Vancouver, British Columbia' },
  { area: 'victoria', label: 'Victoria, British Columbia' },
  { area: 'calgary', label: 'Calgary, Alberta' },
  { area: 'edmonton', label: 'Edmonton, Alberta' },
  { area: 'winnipeg', label: 'Winnipeg, Manitoba' },
  { area: 'toronto', label: 'Toronto, Ontario' },
  { area: 'ottawa', label: 'Ottawa, Ontario' },
  { area: 'hamilton', label: 'Hamilton, Ontario' },
  { area: 'montreal', label: 'Montreal, Quebec' },
  { area: 'quebec', label: 'Quebec, Quebec' },
  { area: 'halifax', label: 'Halifax, Nova Scotia' },
  // United States
  { area: '107946072559714', label: 'Bellingham, Washington' },
  { area: 'seattle', label: 'Seattle, Washington' },
  { area: 'portland', label: 'Portland, Oregon' },
  { area: 'sanfrancisco', label: 'San Francisco, California' },
  { area: 'sanjose', label: 'San Jose, California' },
  { area: 'sac', label: 'Sacramento, California' },
  { area: 'la', label: 'Los Angeles, California' },
  { area: 'sandiego', label: 'San Diego, California' },
  { area: 'vegas', label: 'Las Vegas, Nevada' },
  { area: 'phoenix', label: 'Phoenix, Arizona' },
  { area: 'saltlakecity', label: 'Salt Lake City, Utah' },
  { area: 'denver', label: 'Denver, Colorado' },
  { area: 'dallas', label: 'Dallas, Texas' },
  { area: 'houston', label: 'Houston, Texas' },
  { area: 'austin', label: 'Austin, Texas' },
  { area: 'sanantonio', label: 'San Antonio, Texas' },
  { area: 'minneapolis', label: 'Minneapolis, Minnesota' },
  { area: 'chicago', label: 'Chicago, Illinois' },
  { area: 'detroit', label: 'Detroit, Michigan' },
  { area: 'nashville', label: 'Nashville, Tennessee' },
  { area: 'atlanta', label: 'Atlanta, Georgia' },
  { area: 'orlando', label: 'Orlando, Florida' },
  { area: 'miami', label: 'Miami, Florida' },
  { area: 'washington-dc', label: 'Washington D.C.' },
  { area: 'philly', label: 'Philadelphia, Pennsylvania' },
  { area: 'nyc', label: 'New York, New York' },
  { area: 'boston', label: 'Boston, Massachusetts' },
  // Mexico
  { area: 'mexicocity', label: 'Mexico City, Mexico' },
  { area: 'guadalajara', label: 'Guadalajara, Jalisco' },
  { area: 'monterrey', label: 'Monterrey, Nuevo Leon, Mexico' },
]);

function invalidArgs(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'invalid_workflow_args' });
}

function plain(text) {
  return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\./g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

const VERIFIED_BY_NAME = new Map();
for (const entry of VERIFIED_FACEBOOK_AREAS) {
  const city = entry.label.split(',')[0];
  for (const key of [entry.area, entry.label, city]) {
    if (!VERIFIED_BY_NAME.has(plain(key))) VERIFIED_BY_NAME.set(plain(key), entry.area);
  }
}

function verifiedArea(area) {
  return VERIFIED_FACEBOOK_AREAS.find((entry) => entry.area === area) || null;
}

// { area, radiusKm } from a Marketplace page URL (a feed, category or search page);
// null when the URL is not a Marketplace page with an area.
function facebookAreaFromUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { return null; }
  if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'marketplace' || !parts[1] || ['search', 'category', 'item', 'you', 'create'].includes(parts[1])) return null;
  const radius = Number.parseInt(url.searchParams.get('radius_in_km') || url.searchParams.get('radius') || '', 10);
  return { area: parts[1].toLowerCase(), radiusKm: Number.isInteger(radius) && radius > 0 ? radius : null };
}

// What a person typed or pasted -> Facebook's area token. Accepts a Marketplace URL
// (copied after choosing the place in the Live browser), a checked city name, an area
// token, or a numeric place id. '' when empty.
function normalizeFacebookArea(raw) {
  const text = String(raw ?? '').trim().slice(0, 300);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) {
    const fromUrl = facebookAreaFromUrl(text);
    if (!fromUrl) throw invalidArgs('Paste a Facebook Marketplace page for the area, like https://www.facebook.com/marketplace/la/.');
    return fromUrl.area;
  }
  const verified = VERIFIED_BY_NAME.get(plain(text));
  if (verified) return verified;
  const known = getKnownMarketplaceAreaFromLocation(text);
  if (known) return known;
  if (FACEBOOK_UNKNOWN_AREA_SLUGS.has(inferMarketplaceAreaFromLocation(text))) {
    throw invalidArgs(`Facebook has no area name for ${text}. Choose it in the Live browser's location picker and paste the Marketplace URL instead.`);
  }
  const token = text.toLowerCase().replace(/\s+/g, '');
  if (!/^[a-z0-9-]{1,60}$/.test(token)) {
    throw invalidArgs('Area must be a city from the list, a Marketplace area like "la" or a place number, or a pasted Marketplace URL.');
  }
  return token;
}

// The radius in km, or null for Facebook's own default (65 km).
function normalizeRadiusKm(raw) {
  if (raw == null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_RADIUS_KM) {
    throw invalidArgs(`Radius must be a whole number of kilometres from 1 to ${MAX_RADIUS_KM}.`);
  }
  return value;
}

// Both radius parameters: feed pages read radius_in_km, search pages read radius.
function withFacebookRadius(url, radiusKm) {
  if (!radiusKm) return url;
  const next = new URL(url);
  next.searchParams.set('radius_in_km', String(radiusKm));
  next.searchParams.set('radius', String(radiusKm));
  return next.toString();
}

function buildFacebookFeedUrl(area = FACEBOOK_DEFAULT_AREA, radiusKm = null) {
  return withFacebookRadius(`https://www.facebook.com/marketplace/${encodeURIComponent(area || FACEBOOK_DEFAULT_AREA)}/`, radiusKm);
}

// "Location: Bellingham, Washington, Within 65 km" -> { label, radiusKm }
function parseFacebookLocationLabel(text) {
  const raw = String(text || '').replace(/^Location:\s*/i, '').trim();
  if (!raw) return { label: '', radiusKm: null };
  const within = /,?\s*Within\s+(\d+)\s*(km|mi)\b/i.exec(raw);
  const label = within ? raw.slice(0, within.index).trim() : raw;
  let radiusKm = null;
  if (within) radiusKm = within[2].toLowerCase() === 'mi' ? Math.round(Number(within[1]) * 1.60934) : Number(within[1]);
  return { label, radiusKm };
}

async function readFacebookLocationLabel(page) {
  try {
    return await page.evaluate(() => [...document.querySelectorAll('[aria-label]')]
      .map((element) => element.getAttribute('aria-label'))
      .find((label) => /^Location:/i.test(label || '')) || '');
  } catch {
    return '';
  }
}

// Did Facebook show the area we asked for? It redirects an area it does not know to its own
// default, so the page's own URL is the proof; the "Location: …" label names what it shows.
async function checkFacebookArea(page, { area, radiusKm = null } = {}) {
  if (!area) return { ok: true };
  const shown = facebookAreaFromUrl(page.url());
  const location = parseFacebookLocationLabel(await readFacebookLocationLabel(page));
  const result = { shownArea: shown?.area || '', shownLabel: location.label, shownRadiusKm: location.radiusKm };
  const expected = verifiedArea(area)?.label || area;
  if (!shown || shown.area !== String(area).toLowerCase()) {
    return { ...result, ok: false, reason: `Facebook showed ${location.label || 'its default area'} instead of ${expected}; "${area}" is not a Marketplace area it knows.` };
  }
  if (radiusKm && location.radiusKm != null && location.radiusKm !== radiusKm) {
    return { ...result, ok: false, reason: `Facebook showed ${location.label || expected} within ${location.radiusKm} km instead of ${radiusKm} km.` };
  }
  return { ...result, ok: true };
}

module.exports = {
  FACEBOOK_DEFAULT_AREA,
  MAX_RADIUS_KM,
  VERIFIED_FACEBOOK_AREAS,
  buildFacebookFeedUrl,
  checkFacebookArea,
  facebookAreaFromUrl,
  normalizeFacebookArea,
  normalizeRadiusKm,
  parseFacebookLocationLabel,
  withFacebookRadius,
};
