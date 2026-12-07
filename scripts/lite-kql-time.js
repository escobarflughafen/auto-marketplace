// KQL time functions for date comparisons: ago(7d), now(), now(-1h).
// The parser keeps them as { type: 'time' } values; the planner turns each into an ISO
// timestamp, so the SQL compilers bind it as a plain parameter like a typed date.

const TIME_FUNCTIONS = new Set(['ago', 'now']);

const UNIT_MS = new Map([
  ['d', 86_400_000], ['day', 86_400_000], ['days', 86_400_000],
  ['h', 3_600_000], ['hr', 3_600_000], ['hrs', 3_600_000], ['hour', 3_600_000], ['hours', 3_600_000],
  ['m', 60_000], ['min', 60_000], ['mins', 60_000], ['minute', 60_000], ['minutes', 60_000],
  ['s', 1000], ['sec', 1000], ['secs', 1000], ['second', 1000], ['seconds', 1000],
  ['ms', 1], ['millisecond', 1], ['milliseconds', 1],
  // finer KQL units; Date keeps whole milliseconds, so these round
  ['microsecond', 0.001], ['microseconds', 0.001], ['us', 0.001],
  ['tick', 0.0001], ['ticks', 0.0001],
]);

// The furthest a Date can reach either side of 1970.
const MAX_DATE_MS = 8.64e15;

// "7d", "1.5h", "-30m", "+1h", "250ms" -> whole milliseconds; null when it is not a timespan.
function parseTimespan(text) {
  const match = /^([+-]?\d+(?:\.\d+)?)\s*([a-z]+)$/i.exec(String(text ?? '').trim());
  if (!match) return null;
  const unit = UNIT_MS.get(match[2].toLowerCase());
  if (!unit) return null;
  const ms = Math.round(Number.parseFloat(match[1]) * unit);
  return Number.isFinite(ms) ? ms + 0 : null;   // + 0 turns -0 into 0
}

// The function name and its argument texts -> { offsetMs } or { error }.
function timeFunctionOffset(name, args = []) {
  const fn = String(name || '').toLowerCase();
  if (!TIME_FUNCTIONS.has(fn)) return { error: `Unknown time function "${name}".` };
  if (fn === 'now' && !args.length) return { offsetMs: 0 };
  if (args.length !== 1) {
    return { error: fn === 'ago' ? 'ago() takes one timespan, like ago(7d).' : 'now() takes no value or one offset, like now(-1h).' };
  }
  const ms = parseTimespan(args[0]);
  if (ms === null) {
    return { error: `"${args[0]}" is not a timespan. Use a number and a unit: d, h, m, s or ms (for example 7d or 12h).` };
  }
  if (Math.abs(ms) > MAX_DATE_MS) return { error: `${fn}(${args[0]}) is too far from now.` };
  return { offsetMs: fn === 'ago' ? -ms : ms };
}

// The ISO time a parsed value stands for, or null when it falls outside what a Date holds.
function resolveTimeValue(value, now = Date.now()) {
  const base = now instanceof Date ? now.getTime() : Number(now);
  const time = base + value.offsetMs;
  return Number.isFinite(time) && Math.abs(time) <= MAX_DATE_MS ? new Date(time).toISOString() : null;
}

const DATE_VALUE_SUGGESTIONS = [
  { label: 'ago(1h)', detail: 'Within the last hour' },
  { label: 'ago(1d)', detail: 'Within the last day' },
  { label: 'ago(7d)', detail: 'Within the last week' },
  { label: 'ago(30d)', detail: 'Within the last 30 days' },
  { label: 'now()', detail: 'The current time' },
];

module.exports = {
  TIME_FUNCTIONS,
  DATE_VALUE_SUGGESTIONS,
  parseTimespan,
  timeFunctionOffset,
  resolveTimeValue,
};
