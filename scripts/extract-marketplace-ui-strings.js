#!/usr/bin/env node
'use strict';

// Moves the words in the dashboard's HTML pages into strings/en.json and leaves a
// {{t:key}} in their place: text between tags and the title, aria-label, placeholder
// and alt attributes. Scripts, styles, <pre> and <textarea> contents are left alone, as
// is anything already a placeholder, so it can be run again after a page changes.
// Text that appears on more than one page goes under "common"; a string already in
// en.json keeps its key.

const fs = require('node:fs');
const path = require('node:path');

const FRONTEND_DIR = path.join(__dirname, '..', 'frontend', 'marketplace-monitor');
const TRANSLATED_ATTRIBUTES = new Set(['title', 'aria-label', 'placeholder', 'alt']);
const SKIPPED_ELEMENTS = new Set(['script', 'style', 'pre', 'textarea']);
const TAG = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/?([A-Za-z][^\s/>]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/gi;
const ATTRIBUTE = /(\s+)([^\s=/>]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/g;
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', middot: '·', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', times: '×', rarr: '→', larr: '←' };

function usage() {
  return [
    'Usage: node scripts/extract-marketplace-ui-strings.js [options] [page.html ...]',
    '',
    'Moves the text of the dashboard pages into a strings file and puts {{t:key}} in its place.',
    'With no pages given, every .html file in frontend/marketplace-monitor is done.',
    '',
    'Options:',
    '  --strings <path>   Strings file to add to (default: frontend/marketplace-monitor/strings/en.json)',
    '  --dry-run          Print what would be added; change no files',
    '  -h, --help         Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { pages: [], strings: path.join(FRONTEND_DIR, 'strings', 'en.json'), dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strings') options.strings = path.resolve(argv[++i] || '');
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else options.pages.push(path.resolve(arg));
  }
  if (!options.pages.length) {
    options.pages = fs.readdirSync(FRONTEND_DIR).filter((name) => name.endsWith('.html')).sort().map((name) => path.join(FRONTEND_DIR, name));
  }
  return options;
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const hasWords = (text) => /\p{L}/u.test(text) && !text.includes('{{t:');

// Splits a page into the pieces worth translating, each with where it sits so the page
// can be put back together with placeholders.
function findPageStrings(html) {
  const pieces = [];
  let skipping = null;
  let last = 0;
  const addText = (start, end) => {
    if (skipping || end <= start) return;
    const raw = html.slice(start, end);
    const lead = raw.match(/^\s*/)[0];
    const trail = raw.slice(lead.length).match(/\s*$/)[0];
    const inner = raw.slice(lead.length, raw.length - trail.length);
    const text = decodeEntities(inner).replace(/\s+/g, ' ');
    if (hasWords(text)) pieces.push({ start: start + lead.length, end: end - trail.length, text, wrap: (placeholder) => placeholder });
  };
  for (const match of html.matchAll(TAG)) {
    addText(last, match.index);
    last = match.index + match[0].length;
    const name = (match[1] || '').toLowerCase();
    if (!name) continue;
    const closing = match[0][1] === '/';
    if (skipping) {
      if (closing && name === skipping) skipping = null;
      continue;
    }
    const attributesStart = match.index + 1 + match[1].length;
    for (const attr of (match[2] || '').matchAll(ATTRIBUTE)) {
      const [, , attrName, , quoted] = attr;
      if (!quoted || !TRANSLATED_ATTRIBUTES.has(attrName.toLowerCase())) continue;
      const quote = quoted[0] === '"' || quoted[0] === "'" ? quoted[0] : '';
      const value = quote ? quoted.slice(1, -1) : quoted;
      const text = decodeEntities(value);
      if (!hasWords(text)) continue;
      const valueStart = attributesStart + attr.index + attr[0].length - quoted.length;
      pieces.push({ start: valueStart, end: valueStart + quoted.length, text, wrap: (placeholder) => `${quote || '"'}${placeholder}${quote || '"'}` });
    }
    if (!closing && SKIPPED_ELEMENTS.has(name)) skipping = name;
  }
  addText(last, html.length);
  return pieces;
}

function slugFor(text) {
  const words = text.normalize('NFKD').toLowerCase().match(/[a-z0-9]+/g) || [];
  const slug = words.slice(0, 6).map((word, i) => (i ? word[0].toUpperCase() + word.slice(1) : word)).join('');
  return /^[0-9]/.test(slug) ? `n${slug}` : (slug || 'text');
}

function flatten(strings, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(strings)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(full, value);
    else if (value && typeof value === 'object') flatten(value, full, out);
  }
  return out;
}

function setKey(strings, key, value) {
  const parts = key.split('.');
  let node = strings;
  for (const part of parts.slice(0, -1)) node = node[part] ||= {};
  node[parts.at(-1)] = value;
}

function extract({ pages, strings }) {
  const existing = flatten(strings);
  const keyForText = new Map([...existing].map(([key, value]) => [value, key]).reverse());
  const found = pages.map((page) => ({ page, pieces: findPageStrings(page.html) }));
  const pagesUsing = new Map();
  for (const { page, pieces } of found) {
    for (const { text } of pieces) {
      if (!pagesUsing.has(text)) pagesUsing.set(text, new Set());
      pagesUsing.get(text).add(page.name);
    }
  }
  const added = [];
  const keyFor = (text, pageName) => {
    if (keyForText.has(text)) return keyForText.get(text);
    const section = pagesUsing.get(text).size > 1 ? 'common' : pageName;
    const base = `${section}.${slugFor(text)}`;
    let key = base;
    for (let n = 2; existing.has(key); n += 1) key = `${base}${n}`;
    existing.set(key, text);
    keyForText.set(text, key);
    setKey(strings, key, text);
    added.push({ key, text });
    return key;
  };
  const rendered = found.map(({ page, pieces }) => {
    let html = '';
    let at = 0;
    for (const piece of pieces) {
      html += page.html.slice(at, piece.start) + piece.wrap(`{{t:${keyFor(piece.text, page.name)}}}`);
      at = piece.end;
    }
    return { ...page, html: html + page.html.slice(at), count: pieces.length };
  });
  return { pages: rendered, strings, added };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const strings = fs.existsSync(options.strings) ? JSON.parse(fs.readFileSync(options.strings, 'utf8')) : {};
  const pages = options.pages.map((file) => ({ file, name: path.basename(file, '.html'), html: fs.readFileSync(file, 'utf8') }));
  const result = extract({ pages, strings });
  for (const page of result.pages) console.log(`${path.relative(process.cwd(), page.file)}: ${page.count} strings`);
  console.log(`${result.added.length} new keys`);
  if (options.dryRun) {
    for (const { key, text } of result.added) console.log(`  ${key}: ${JSON.stringify(text)}`);
    return;
  }
  fs.mkdirSync(path.dirname(options.strings), { recursive: true });
  fs.writeFileSync(options.strings, `${JSON.stringify(result.strings, null, 2)}\n`);
  for (const page of result.pages) fs.writeFileSync(page.file, page.html);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 1;
  }
}

module.exports = { decodeEntities, extract, findPageStrings, parseArgs, slugFor };
