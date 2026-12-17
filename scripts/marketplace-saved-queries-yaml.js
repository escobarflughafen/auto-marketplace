'use strict';

// Saved views (the overview's tiles) as one YAML document, edited in bulk the way
// marketplace-schedules-yaml.js edits schedules: export, edit, check the plan, apply.
//
//   version: 1
//   queries:
//     - key: saved-pentax-67
//       label: PENTAX 67
//       pinned: true
//       query: |
//         listings | where title contains "pentax 67"
//
// The order of the list is the order of the tiles. A query missing from the document is
// kept (after the listed ones) unless the apply prunes it.

const { yamlScalar, stripInlineComment, parseScalarValue } = require('./marketplace-schedules-yaml');
const { looksLikeLiteKql } = require('./lite-kql-parser');
const { planLiteKql } = require('./lite-kql-planner');

const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const FIELDS = new Set(['key', 'label', 'pinned', 'query']);

function queryToEntry(query = {}) {
  return {
    key: String(query.id || query.query_id || '').trim(),
    label: String(query.label || '').replace(/\s+/g, ' ').trim(),
    pinned: query.showInOverview === true || query.show_in_overview === true,
    query: String(query.query || '').trim(),
  };
}

function exportSavedQueriesYaml(queries = []) {
  const lines = [
    '# Saved views (version 1). The list order is the tile order on the overview.',
    '# Edit labels or queries, set pinned, reorder, or add an entry with a new key, then Check.',
    'version: 1',
  ];
  if (!queries.length) {
    lines.push('queries: []');
    return `${lines.join('\n')}\n`;
  }
  lines.push('queries:');
  for (const query of queries) {
    const entry = queryToEntry(query);
    lines.push(`  - key: ${yamlScalar(entry.key)}`);
    lines.push(`    label: ${yamlScalar(entry.label)}`);
    lines.push(`    pinned: ${entry.pinned ? 'true' : 'false'}`);
    lines.push('    query: |');
    for (const queryLine of entry.query.split('\n')) lines.push(queryLine ? `      ${queryLine}` : '');
  }
  return `${lines.join('\n')}\n`;
}

// A query the overview cannot run is an error now rather than a "!" tile later. KQL goes
// through the planner; the older "title contains …" form has its own lenient parser.
function queryProblem(queryText) {
  if (!looksLikeLiteKql(queryText)) return '';
  try {
    const errors = (planLiteKql(queryText).diagnostics || []).filter((item) => item.severity === 'error');
    return errors.map((item) => item.message).join(' ');
  } catch (error) {
    return error.message || 'The query could not be read.';
  }
}

function parseSavedQueriesYaml(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const errors = [];
  const items = [];
  let version = 1;
  let inQueries = false;
  let sawQueries = false;
  let current = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      const top = trimmed.match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
      if (!top) {
        errors.push(`Line ${lineNo}: expected "version:" or "queries:".`);
        continue;
      }
      inQueries = top[1] === 'queries';
      if (top[1] === 'version') version = Number(parseScalarValue(top[2])) || 1;
      else if (inQueries) {
        sawQueries = true;
        if (stripInlineComment(top[2]).trim() === '[]') inQueries = false;
      } else errors.push(`Line ${lineNo}: unknown top-level key "${top[1]}".`);
      continue;
    }
    if (!inQueries) continue;

    const itemStart = rawLine.match(/^(\s*)-\s+(.*)$/);
    let field;
    let rawValue;
    let fieldIndent = indent;
    if (itemStart && itemStart[1].length <= 3) {
      current = { line: lineNo };
      items.push(current);
      const kv = itemStart[2].match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
      if (!kv) {
        errors.push(`Line ${lineNo}: expected "key: value" after "-".`);
        continue;
      }
      [, field, rawValue] = kv;
      fieldIndent = itemStart[1].length + 2;
    } else {
      if (!current) {
        errors.push(`Line ${lineNo}: a field before the first "- key:" entry.`);
        continue;
      }
      const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
      if (!kv) {
        errors.push(`Line ${lineNo}: could not read "${trimmed}".`);
        continue;
      }
      [, field, rawValue] = kv;
    }
    if (!FIELDS.has(field)) {
      errors.push(`Line ${lineNo}: unknown field "${field}" (use key, label, pinned, query).`);
      continue;
    }

    const marker = stripInlineComment(rawValue).trim();
    if (['|', '|-', '>', '>-'].includes(marker)) {
      const block = [];
      let blockIndent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim()) {
          block.push('');
          i += 1;
          continue;
        }
        const nextIndent = next.length - next.trimStart().length;
        if (nextIndent <= fieldIndent) break;
        if (blockIndent === null) blockIndent = nextIndent;
        block.push(next.slice(Math.min(blockIndent, nextIndent)));
        i += 1;
      }
      while (block.length && block[block.length - 1] === '') block.pop();
      current[field] = marker.startsWith('>') ? block.join(' ').trim() : block.join('\n').trim();
      continue;
    }
    current[field] = parseScalarValue(rawValue);
  }
  if (!sawQueries && !errors.length) errors.push('No "queries:" list.');

  const seen = new Set();
  const queries = [];
  for (const item of items) {
    const key = String(item.key ?? '').trim();
    const where = `Line ${item.line}${key ? ` (${key})` : ''}`;
    if (!KEY_PATTERN.test(key)) {
      errors.push(`${where}: key must be 1–80 lowercase letters, digits, "-" or "_".`);
      continue;
    }
    if (seen.has(key)) {
      errors.push(`${where}: the key "${key}" is used twice.`);
      continue;
    }
    seen.add(key);
    const label = String(item.label ?? '').replace(/\s+/g, ' ').trim();
    if (!label) {
      errors.push(`${where}: needs a label.`);
      continue;
    }
    const query = String(item.query ?? '').trim();
    if (!query) {
      errors.push(`${where}: needs a query.`);
      continue;
    }
    const problem = queryProblem(query);
    if (problem) {
      errors.push(`${where}: ${problem}`);
      continue;
    }
    if (item.pinned !== undefined && item.pinned !== '' && typeof item.pinned !== 'boolean') {
      errors.push(`${where}: pinned is true or false.`);
      continue;
    }
    queries.push({ key, label, pinned: item.pinned === true, query });
  }
  return { version, queries, errors };
}

// existing: the stored queries in tile order; desired: parsed entries in document order.
// -> { create, update, unchanged, prune, order: { from, to } | null, positions }
// positions is every kept key in its new order, which the apply writes.
function planSavedQueryDiff(existing = [], desired = [], { prune = false } = {}) {
  const current = existing.map(queryToEntry);
  const byKey = new Map(current.map((entry) => [entry.key, entry]));
  const desiredKeys = new Set(desired.map((entry) => entry.key));
  const create = [];
  const update = [];
  const unchanged = [];
  for (const entry of desired) {
    const before = byKey.get(entry.key);
    if (!before) {
      create.push({ key: entry.key, label: entry.label, pinned: entry.pinned });
      continue;
    }
    const changes = ['label', 'pinned', 'query']
      .filter((field) => before[field] !== entry[field])
      .map((field) => ({ field, from: before[field], to: entry[field] }));
    if (changes.length) update.push({ key: entry.key, label: entry.label, changes });
    else unchanged.push(entry.key);
  }
  const left = current.filter((entry) => !desiredKeys.has(entry.key));
  const removed = prune ? left.map((entry) => ({ key: entry.key, label: entry.label })) : [];
  const positions = [...desired.map((entry) => entry.key), ...(prune ? [] : left.map((entry) => entry.key))];
  const from = current.map((entry) => entry.key).filter((key) => positions.includes(key));
  const to = positions.filter((key) => byKey.has(key));
  const order = JSON.stringify(from) === JSON.stringify(to) ? null : { from, to };
  return { create, update, unchanged, prune: removed, order, positions };
}

function planHasChanges(plan) {
  return Boolean(plan.create.length || plan.update.length || plan.prune.length || plan.order);
}

module.exports = {
  queryToEntry,
  exportSavedQueriesYaml,
  parseSavedQueriesYaml,
  planSavedQueryDiff,
  planHasChanges,
};
