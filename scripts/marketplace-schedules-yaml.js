'use strict';

// Declarative YAML export, parser, and diff planner for marketplace_task_schedules.
// Zero external dependencies; tailored to the schedule schema (comments, quoted/unquoted
// scalars, multiline `|` / `>` KQL blocks, flow/block arrays, and human durations).

const DURATION_UNITS = [
  ['w', 604800],
  ['d', 86400],
  ['h', 3600],
  ['m', 60],
  ['s', 1],
];

const SUPPORTED_KINDS = new Set([
  'goofish_search',
  'facebook_homepage',
  'facebook_search',
  'facebook_explore',
  'ebay_search',
  'ebay_explore',
  'resolve_query',
]);

function formatDuration(intervalMs) {
  const seconds = Math.max(1, Math.round(Number(intervalMs || 0) / 1000));
  for (const [unit, factor] of DURATION_UNITS) {
    if (seconds % factor === 0) return `${seconds / factor}${unit}`;
  }
  return `${seconds}s`;
}

function parseDurationSeconds(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (/^\d+$/.test(text)) {
    const n = Number.parseInt(text, 10);
    return n > 0 ? n : null;
  }
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(w|wk|weeks?|d|days?|h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)$/);
  if (!match) return null;
  const amount = Number(match[1]);
  const unitChar = match[2][0];
  const factor = DURATION_UNITS.find(([u]) => u === unitChar)?.[1];
  if (!factor || !Number.isFinite(amount) || amount <= 0) return null;
  const seconds = Math.round(amount * factor);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

function yamlScalar(value) {
  const text = String(value ?? '');
  if (text === '') return '""';
  if (/^(true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(text) || /[:#\[\]{},&*!|>'"%@`\n\r]/.test(text) || /^\s|\s$/.test(text)) {
    return JSON.stringify(text);
  }
  return text;
}

function extractQueryFromTask(task = {}) {
  const payload = task.payload || {};
  if (payload.query) return String(payload.query);
  const args = Array.isArray(payload.adapterArgs) ? payload.adapterArgs : [];
  const idx = args.indexOf('--query');
  return idx >= 0 && args[idx + 1] ? String(args[idx + 1]) : '';
}

function extractMaxItemsFromTask(task = {}) {
  const payload = task.payload || {};
  if (Number.isInteger(payload.maxItems) && payload.maxItems > 0) return payload.maxItems;
  const args = Array.isArray(payload.adapterArgs) ? payload.adapterArgs : [];
  const idx = args.indexOf('--max-items');
  if (idx >= 0) {
    const n = Number.parseInt(args[idx + 1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function scheduleToEntry(schedule) {
  const task = schedule?.task || {};
  const payload = task.payload || {};
  const kind = String(task.strategy || 'goofish_search');
  const entry = {
    key: String(schedule.id || '').trim(),
    kind,
    enabled: Boolean(schedule.enabled),
    every: formatDuration(schedule.intervalMs || 3_600_000),
  };
  if (kind === 'facebook_explore' || kind === 'ebay_explore') {
    const seeds = Array.isArray(payload.seedQueries) && payload.seedQueries.length
      ? payload.seedQueries.map((s) => String(s).trim()).filter(Boolean)
      : extractQueryFromTask(task).split(',').map((s) => s.trim()).filter(Boolean);
    entry.seeds = seeds;
    entry.walks = Number.isInteger(payload.randomWalksBetweenSeeds) ? payload.randomWalksBetweenSeeds : 1;
  } else if (kind !== 'facebook_homepage') {
    entry.query = extractQueryFromTask(task);
  }
  if (kind.startsWith('facebook_')) {
    if (payload.area) entry.area = String(payload.area);
    if (Number.isInteger(payload.radiusKm) && payload.radiusKm > 0) entry.radiusKm = payload.radiusKm;
  }
  if (kind.startsWith('ebay_') && Number.isFinite(payload.maxPrice)) {
    entry.maxPrice = Number(payload.maxPrice);
  }
  if (kind === 'resolve_query') {
    entry.scope = String(payload.scope || 'unresolved');
    if (payload.workflowLabel) entry.label = String(payload.workflowLabel);
  }
  const maxItems = extractMaxItemsFromTask(task);
  if (maxItems) entry.maxItems = maxItems;
  return entry;
}

function exportSchedulesYaml(schedules = []) {
  const lines = [
    '# Marketplace task schedules (version 1)',
    '# Edit values, toggle enabled, or add entries with a unique key, then click Check.',
    'version: 1',
    'schedules:',
  ];
  if (!schedules.length) {
    lines[lines.length - 1] = 'schedules: []';
    return `${lines.join('\n')}\n`;
  }
  for (const schedule of schedules) {
    const e = scheduleToEntry(schedule);
    lines.push(`  - key: ${yamlScalar(e.key)}`);
    lines.push(`    kind: ${e.kind}`);
    lines.push(`    enabled: ${e.enabled ? 'true' : 'false'}`);
    lines.push(`    every: ${e.every}`);
    if (e.label) lines.push(`    label: ${yamlScalar(e.label)}`);
    if (e.scope) lines.push(`    scope: ${e.scope}`);
    if (Array.isArray(e.seeds)) {
      lines.push(`    seeds: [${e.seeds.map(yamlScalar).join(', ')}]`);
      lines.push(`    walks: ${e.walks}`);
    } else if (e.query !== undefined) {
      if (e.query.includes('\n') || e.query.length > 90) {
        lines.push('    query: |');
        for (const qLine of e.query.split('\n')) {
          lines.push(`      ${qLine}`);
        }
      } else {
        lines.push(`    query: ${yamlScalar(e.query)}`);
      }
    }
    if (e.area) lines.push(`    area: ${yamlScalar(e.area)}`);
    if (e.radiusKm != null) lines.push(`    radiusKm: ${e.radiusKm}`);
    if (e.maxPrice != null) lines.push(`    maxPrice: ${e.maxPrice}`);
    if (e.maxItems != null) lines.push(`    maxItems: ${e.maxItems}`);
  }
  return `${lines.join('\n')}\n`;
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalarValue(raw) {
  const text = stripInlineComment(String(raw || '')).trim();
  if (text === '' || text === 'null' || text === '~') return '';
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') inDouble = !inDouble;
      if (ch === ',' && !inSingle && !inDouble) {
        items.push(String(parseScalarValue(cur)));
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(String(parseScalarValue(cur)));
    return items;
  }
  return text;
}

function parseSchedulesYaml(yamlText) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  const errors = [];
  let version = 1;
  let inSchedules = false;
  const schedules = [];
  let current = null;
  let currentListField = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      currentListField = null;
      const top = trimmed.match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
      if (!top) {
        errors.push(`Line ${lineNo}: expected top-level key.`);
        continue;
      }
      const [, topKey, rest] = top;
      if (topKey === 'version') {
        version = Number(parseScalarValue(rest)) || 1;
        inSchedules = false;
      } else if (topKey === 'schedules') {
        inSchedules = true;
        const restTrimmed = stripInlineComment(rest).trim();
        if (restTrimmed === '[]') inSchedules = false;
      } else {
        inSchedules = false;
      }
      continue;
    }

    if (!inSchedules) continue;

    // New schedule item: "  - key: ..."
    const itemStart = rawLine.match(/^(\s*)-\s+(.*)$/);
    if (itemStart && itemStart[1].length <= 3) {
      currentListField = null;
      current = { __line: lineNo };
      schedules.push(current);
      const kv = itemStart[2].match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
      if (!kv) {
        errors.push(`Line ${lineNo}: expected "key: value" after "-".`);
        continue;
      }
      current[kv[1]] = parseScalarValue(kv[2]);
      continue;
    }

    // Block list item under currentListField (e.g. seeds:)
    if (current && currentListField && /^\s+-\s+/.test(rawLine)) {
      const val = rawLine.replace(/^\s+-\s+/, '');
      current[currentListField].push(String(parseScalarValue(val)));
      continue;
    }

    if (!current) {
      errors.push(`Line ${lineNo}: unexpected indented line before any "- key:" entry.`);
      continue;
    }

    const kv = trimmed.match(/^([a-zA-Z0-9_]+)\s*:(.*)$/);
    if (!kv) {
      errors.push(`Line ${lineNo}: could not parse "${trimmed}".`);
      continue;
    }
    const [, field, rawVal] = kv;
    const valTrimmed = stripInlineComment(rawVal).trim();
    currentListField = null;

    if (valTrimmed === '|' || valTrimmed === '>' || valTrimmed === '|-' || valTrimmed === '>-') {
      const fold = valTrimmed.startsWith('>');
      const blockLines = [];
      let blockIndent = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!nextLine.trim()) {
          blockLines.push('');
          i += 1;
          continue;
        }
        const nextIndent = nextLine.length - nextLine.trimStart().length;
        if (nextIndent <= indent) break;
        if (blockIndent === null) blockIndent = nextIndent;
        blockLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)));
        i += 1;
      }
      while (blockLines.length && blockLines[blockLines.length - 1] === '') blockLines.pop();
      current[field] = fold ? blockLines.join(' ').trim() : blockLines.join('\n').trim();
      continue;
    }

    if (valTrimmed === '' && field === 'seeds') {
      current.seeds = [];
      currentListField = 'seeds';
      continue;
    }

    current[field] = parseScalarValue(rawVal);
  }

  const seenKeys = new Set();
  const normalized = [];
  for (const item of schedules) {
    const lineNo = item.__line || 0;
    const key = String(item.key || '').trim();
    if (!key || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) {
      errors.push(`Line ${lineNo}: key must be 1–128 characters of letters, digits, "-" or "_".`);
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push(`Line ${lineNo}: duplicate schedule key "${key}".`);
      continue;
    }
    seenKeys.add(key);
    const kind = String(item.kind || '').trim();
    if (!SUPPORTED_KINDS.has(kind)) {
      errors.push(`Line ${lineNo} (${key}): unsupported kind "${kind}".`);
      continue;
    }
    const intervalSeconds = parseDurationSeconds(item.every ?? item.intervalSeconds);
    if (!intervalSeconds) {
      errors.push(`Line ${lineNo} (${key}): invalid "every" duration "${item.every ?? ''}" (use e.g. 30m, 4h, 1d).`);
      continue;
    }
    const entry = {
      key,
      kind,
      enabled: item.enabled === undefined ? true : Boolean(item.enabled),
      every: formatDuration(intervalSeconds * 1000),
      intervalSeconds,
    };
    if (kind === 'facebook_explore' || kind === 'ebay_explore') {
      const seeds = Array.isArray(item.seeds)
        ? item.seeds.map((s) => String(s).trim()).filter(Boolean)
        : String(item.seeds ?? item.query ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!seeds.length) {
        errors.push(`Line ${lineNo} (${key}): ${kind} requires at least one seed in "seeds" or "query".`);
        continue;
      }
      entry.seeds = seeds;
      entry.walks = item.walks != null && item.walks !== '' ? Math.max(0, Number(item.walks)) : 1;
    } else if (kind !== 'facebook_homepage') {
      const q = String(item.query || '').trim();
      // a watchlist resolve has no query: its listings are the watched ones that are due
      const watchlistScope = kind === 'resolve_query' && String(item.scope || '').trim().toLowerCase() === 'watchlist';
      if (!q && !watchlistScope) {
        errors.push(`Line ${lineNo} (${key}): ${kind} requires a non-empty "query".`);
        continue;
      }
      entry.query = q;
    }
    if (kind.startsWith('facebook_')) {
      if (item.area) entry.area = String(item.area).trim();
      if (item.radiusKm != null && item.radiusKm !== '') entry.radiusKm = Number(item.radiusKm);
    }
    if (kind.startsWith('ebay_') && item.maxPrice != null && item.maxPrice !== '') {
      entry.maxPrice = Number(item.maxPrice);
    }
    if (kind === 'resolve_query') {
      const scope = String(item.scope || 'unresolved').trim().toLowerCase();
      if (!['unresolved', 'all', 'force', 'recheck', 'watchlist'].includes(scope)) {
        errors.push(`Line ${lineNo} (${key}): invalid scope "${scope}".`);
        continue;
      }
      entry.scope = scope;
      if (item.label) entry.label = String(item.label).trim();
    }
    if (item.maxItems != null && item.maxItems !== '') {
      entry.maxItems = Number(item.maxItems);
    }
    normalized.push(entry);
  }

  return { version, schedules: normalized, errors };
}

function scheduleEntryToApiBody(entry) {
  const [marketplace, operation] = entry.kind.split('_');
  const body = {
    id: entry.key,
    kind: entry.kind,
    marketplace,
    operation,
    intervalSeconds: entry.intervalSeconds,
    enabled: entry.enabled,
  };
  if (Array.isArray(entry.seeds)) {
    body.query = entry.seeds.join(', ');
    body.seedQueries = entry.seeds;
    body.randomWalksBetweenSeeds = entry.walks;
  } else if (entry.query !== undefined) {
    body.query = entry.query;
  }
  if (entry.area) body.area = entry.area;
  if (entry.radiusKm != null) body.radiusKm = entry.radiusKm;
  if (entry.maxPrice != null) body.maxPrice = entry.maxPrice;
  if (entry.scope) body.scope = entry.scope;
  if (entry.label) body.label = entry.label;
  if (entry.maxItems != null) body.maxItems = entry.maxItems;
  return body;
}

function comparableEntry(entry) {
  const out = {
    kind: entry.kind,
    enabled: Boolean(entry.enabled),
    every: entry.every,
  };
  if (Array.isArray(entry.seeds)) {
    out.seeds = entry.seeds;
    out.walks = entry.walks;
  } else if (entry.query !== undefined) {
    out.query = entry.query;
  }
  if (entry.area) out.area = entry.area;
  if (entry.radiusKm != null) out.radiusKm = entry.radiusKm;
  if (entry.maxPrice != null) out.maxPrice = entry.maxPrice;
  if (entry.scope) out.scope = entry.scope;
  if (entry.label) out.label = entry.label;
  if (entry.maxItems != null) out.maxItems = entry.maxItems;
  return out;
}

// What an edit of one schedule changes, field by field: [{ field, from, to }]
function scheduleChanges(beforeSchedule, afterSchedule) {
  const before = comparableEntry(scheduleToEntry(beforeSchedule));
  const after = comparableEntry(scheduleToEntry(afterSchedule));
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => field !== 'enabled' && JSON.stringify(before[field]) !== JSON.stringify(after[field]))
    .map((field) => ({ field, from: before[field] ?? null, to: after[field] ?? null }));
}

function planScheduleDiff(existingSchedules = [], desiredEntries = [], { prune = false } = {}) {
  const existingByKey = new Map();
  for (const sched of existingSchedules) {
    const e = scheduleToEntry(sched);
    existingByKey.set(e.key, { schedule: sched, entry: e });
  }
  const desiredKeys = new Set();
  const create = [];
  const update = [];
  const unchanged = [];
  for (const entry of desiredEntries) {
    desiredKeys.add(entry.key);
    const prev = existingByKey.get(entry.key);
    if (!prev) {
      create.push({ key: entry.key, kind: entry.kind, every: entry.every, enabled: entry.enabled });
      continue;
    }
    const before = comparableEntry(prev.entry);
    const after = comparableEntry(entry);
    const allFields = new Set([...Object.keys(before), ...Object.keys(after)]);
    const changes = [];
    for (const field of allFields) {
      if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
        changes.push({ field, from: before[field] ?? null, to: after[field] ?? null });
      }
    }
    if (changes.length) {
      update.push({ key: entry.key, kind: entry.kind, changes });
    } else {
      unchanged.push(entry.key);
    }
  }
  const toPrune = [];
  if (prune) {
    for (const [key, { entry }] of existingByKey.entries()) {
      if (!desiredKeys.has(key)) toPrune.push({ key, kind: entry.kind });
    }
  }
  return { create, update, unchanged, prune: toPrune };
}

module.exports = {
  yamlScalar,
  stripInlineComment,
  parseScalarValue,
  formatDuration,
  parseDurationSeconds,
  scheduleToEntry,
  exportSchedulesYaml,
  parseSchedulesYaml,
  scheduleEntryToApiBody,
  planScheduleDiff,
  scheduleChanges,
};
