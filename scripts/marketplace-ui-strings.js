'use strict';

// The dashboard's words live in frontend/marketplace-monitor/strings/<lang>.json, one file
// per language, nested by page. Pages carry {{t:some.key}} where text goes; the server
// fills those in when it serves a page and embeds the strings as JSON for the page's
// scripts, which read them through t() in strings.js. A key missing from a language falls
// back to English, and a key missing from English shows as the key itself.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_LANGUAGE = 'en';
const LANGUAGE_COOKIE = 'marketplace-lang';
const PLACEHOLDER = /\{\{t:([A-Za-z0-9_.-]+)\}\}/g;
const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function defaultStringsDir() {
  return path.join(process.cwd(), 'frontend', 'marketplace-monitor', 'strings');
}

const fileCache = new Map();

function readLanguageFile(dir, lang) {
  const file = path.join(dir, `${lang}.json`);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.strings;
  const strings = JSON.parse(fs.readFileSync(file, 'utf8'));
  fileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, strings });
  return strings;
}

function availableLanguages(dir = defaultStringsDir()) {
  try {
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((lang) => LANGUAGE_CODE.test(lang))
      .sort();
  } catch {
    return [];
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A language's strings laid over English, so every key English has is present.
function mergeStrings(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = isPlainObject(value) && isPlainObject(base[key]) && !isPluralForms(value)
      ? mergeStrings(base[key], value)
      : value;
  }
  return merged;
}

function loadUiStrings(lang = DEFAULT_LANGUAGE, { dir = defaultStringsDir() } = {}) {
  const english = readLanguageFile(dir, DEFAULT_LANGUAGE) || {};
  if (lang === DEFAULT_LANGUAGE) return english;
  const translated = readLanguageFile(dir, lang);
  return translated ? mergeStrings(english, translated) : english;
}

const PLURAL_CATEGORIES = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

// {"one": "1 listing", "other": "{count} listings"}: a string with plural forms.
function isPluralForms(value) {
  return isPlainObject(value) && 'other' in value
    && Object.keys(value).every((key) => PLURAL_CATEGORIES.has(key));
}

function lookupString(strings, key) {
  let value = strings;
  for (const part of String(key).split('.')) {
    if (!isPlainObject(value) || !(part in value)) return undefined;
    value = value[part];
  }
  return value;
}

function parseCookies(header = '') {
  const cookies = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      cookies[name] = part.slice(index + 1).trim();
    }
  }
  return cookies;
}

// The first of ?lang=, the language cookie, then Accept-Language (in its own order of
// preference) that has a strings file; English otherwise. "fr-CA" also matches "fr".
function chooseUiLanguage({ queryLang = '', cookieHeader = '', acceptLanguage = '' } = {}, available = [DEFAULT_LANGUAGE]) {
  const known = new Map(available.map((lang) => [lang.toLowerCase(), lang]));
  const match = (candidate) => {
    const lang = String(candidate || '').trim().toLowerCase();
    if (!lang) return null;
    return known.get(lang) || known.get(lang.split('-')[0]) || null;
  };
  const accepted = String(acceptLanguage)
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
      const weight = q ? Number.parseFloat(q.slice(2)) : 1;
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((entry) => entry.tag && entry.tag !== '*' && entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
    .map((entry) => entry.tag);
  for (const candidate of [queryLang, parseCookies(cookieHeader)[LANGUAGE_COOKIE], ...accepted]) {
    const lang = match(candidate);
    if (lang) return lang;
  }
  return DEFAULT_LANGUAGE;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// JSON that is safe inside <script type="application/json">: no "</script>" or "<!--".
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function placeholderKeys(html) {
  return [...String(html).matchAll(PLACEHOLDER)].map((match) => match[1]);
}

function renderUiPage(html, { lang = DEFAULT_LANGUAGE, strings = {}, scriptSrc = '/app/strings.js' } = {}) {
  let page = String(html).replace(PLACEHOLDER, (_, key) => {
    const value = lookupString(strings, key);
    if (typeof value === 'string') return escapeHtml(value);
    if (isPluralForms(value)) return escapeHtml(value.other);
    return escapeHtml(key);
  });
  page = page.replace(/<html\b([^>]*?)\blang="[^"]*"/i, (_, before) => `<html${before}lang="${escapeHtml(lang)}"`);
  const embed = `<script id="ui-strings" type="application/json">${scriptJson({ lang, strings })}</script>\n`
    + `  <script src="${escapeHtml(scriptSrc)}"></script>\n`;
  const headEnd = page.search(/<\/head>/i);
  return headEnd >= 0 ? `${page.slice(0, headEnd)}${embed}${page.slice(headEnd)}` : `${embed}${page}`;
}

function renderUiPageForRequest(html, request, requestUrl, { dir = defaultStringsDir() } = {}) {
  const lang = chooseUiLanguage({
    queryLang: requestUrl?.searchParams?.get('lang') || '',
    cookieHeader: request?.headers?.cookie || '',
    acceptLanguage: request?.headers?.['accept-language'] || '',
  }, availableLanguages(dir));
  return renderUiPage(html, { lang, strings: loadUiStrings(lang, { dir }) });
}

module.exports = {
  DEFAULT_LANGUAGE,
  LANGUAGE_COOKIE,
  availableLanguages,
  chooseUiLanguage,
  escapeHtml,
  isPluralForms,
  loadUiStrings,
  lookupString,
  mergeStrings,
  placeholderKeys,
  renderUiPage,
  renderUiPageForRequest,
};
