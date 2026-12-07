const {
  getSource,
  resolveField,
} = require('./lite-kql-fields');
const { parseLiteKql } = require('./lite-kql-parser');
const { resolveTimeValue } = require('./lite-kql-time');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function addDiagnostic(diagnostics, message, severity = 'error') {
  diagnostics.push({ severity, message, start: 0, end: 0 });
}

function operatorAllowed(field, operator) {
  return (field.operators || []).includes(operator);
}

function conditionCost(field, operator) {
  if (field.indexed && ['==', 'in', '>=', '>', '<=', '<'].includes(operator)) return 10;
  if (field.type === 'number' || field.type === 'date') return 30;
  if (operator === '==' || operator === '!=') return 40;
  return 80;
}

// ago(7d) / now() become the ISO timestamp they stand for, compared like a typed date.
function resolveTimeValues(node, field, diagnostics, now) {
  const timeValues = (node.values || []).filter((value) => value?.type === 'time');
  if (!timeValues.length) return node.values;
  if (field.type !== 'date') {
    addDiagnostic(diagnostics, `${timeValues[0].fn}() compares times; ${field.name} is not a date field.`);
    return null;
  }
  if (timeValues.some((value) => value.invalid)) return null;
  const values = node.values.map((value) => (value?.type === 'time'
    ? { type: 'string', value: resolveTimeValue(value, now), raw: value.raw, time: value.fn }
    : value));
  const outOfRange = values.find((value) => value?.time && value.value === null);
  if (outOfRange) {
    addDiagnostic(diagnostics, `${outOfRange.raw} falls outside the dates that can be compared.`);
    return null;
  }
  return values;
}

function validateExpression(node, sourceName, diagnostics, now = Date.now()) {
  if (!node) return null;
  if (node.type === 'term') {
    return {
      ...node,
      cost: 90,
    };
  }
  if (node.type === 'not') {
    return {
      ...node,
      child: validateExpression(node.child, sourceName, diagnostics, now),
      cost: 85,
    };
  }
  if (node.type === 'and' || node.type === 'or') {
    return {
      ...node,
      left: validateExpression(node.left, sourceName, diagnostics, now),
      right: validateExpression(node.right, sourceName, diagnostics, now),
      cost: node.type === 'and' ? 60 : 70,
    };
  }
  if (node.type !== 'condition') return node;

  const field = resolveField(sourceName, node.field);
  if (!field) {
    addDiagnostic(diagnostics, `Unknown field "${node.field}" for ${sourceName}.`);
    return { ...node, invalid: true, cost: 100 };
  }
  if (!operatorAllowed(field, node.operator)) {
    addDiagnostic(diagnostics, `Operator "${node.operator}" is not valid for ${field.name}.`);
    return { ...node, field: field.name, fieldMeta: field, invalid: true, cost: 100 };
  }
  if (node.operator === 'between' && node.values.length < 2) {
    addDiagnostic(diagnostics, `Operator "between" requires two values.`);
  }
  const values = resolveTimeValues(node, field, diagnostics, now);
  if (!values) return { ...node, field: field.name, fieldMeta: field, invalid: true, cost: 100 };
  return {
    ...node,
    values,
    field: field.name,
    fieldMeta: field,
    cost: conditionCost(field, node.operator),
  };
}

function flattenAnd(node, items = []) {
  if (!node) return items;
  if (node.type === 'and') {
    flattenAnd(node.left, items);
    flattenAnd(node.right, items);
  } else {
    items.push(node);
  }
  return items;
}

function rebuildAnd(items) {
  if (!items.length) return null;
  return items.reduce((left, right) => (left ? { type: 'and', left, right } : right), null);
}

const RANGE_OPERATORS = new Set(['>=', '>', '<=', '<', 'between']);

function numberOf(value) {
  const parsed = Number.parseFloat(String(value?.value ?? value ?? '').replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function conditionKey(node) {
  return JSON.stringify([node.field, node.operator, (node.values || []).map((value) => [value?.type, value?.value])]);
}

// Within one AND list: drop repeated conditions, and fold the bounds on each number field
// into its tightest range, so "where price >= 1 and price <= 500 | where price >= 10 and
// price <= 50" plans as one "price between 10 .. 50". Each mention of a computed field
// (price is a long SQL expression) costs a full evaluation per row, so this matters.
function mergeAndConditions(items) {
  const seen = new Set();
  const ranges = new Map();
  const out = [];
  for (const node of items) {
    if (node?.type !== 'condition' || node.invalid || !node.fieldMeta) {
      out.push(node);
      continue;
    }
    const key = conditionKey(node);
    if (seen.has(key)) continue;
    seen.add(key);
    const field = node.fieldMeta;
    const values = (node.values || []).map(numberOf);
    if (field.type !== 'number' || field.eventRun || !RANGE_OPERATORS.has(node.operator) || values.some((value) => value === null)) {
      out.push(node);
      continue;
    }
    let range = ranges.get(node.field);
    if (!range) {
      range = { field: node.field, fieldMeta: field, lower: null, upper: null, slot: out.length };
      ranges.set(node.field, range);
      out.push(range);
    }
    const tighten = (side, value, inclusive) => {
      const current = range[side];
      const better = !current
        || (side === 'lower' ? value > current.value : value < current.value)
        || (value === current.value && !inclusive && current.inclusive);
      if (better) range[side] = { value, inclusive };
    };
    if (node.operator === 'between') {
      tighten('lower', Math.min(values[0], values[1]), true);
      tighten('upper', Math.max(values[0], values[1]), true);
    } else if (node.operator === '>=' || node.operator === '>') {
      tighten('lower', values[0], node.operator === '>=');
    } else {
      tighten('upper', values[0], node.operator === '<=');
    }
  }
  const number = (value) => ({ type: 'number', value, raw: String(value) });
  const conditionFor = (range, operator, values) => ({
    type: 'condition', field: range.field, fieldMeta: range.fieldMeta, operator, values,
    cost: conditionCost(range.fieldMeta, operator),
  });
  return out.flatMap((node) => {
    if (!node || node.type === 'condition' || !('slot' in node)) return [node];
    const { lower, upper, fieldMeta } = node;
    if (lower?.inclusive && upper?.inclusive && operatorAllowed(fieldMeta, 'between')) {
      return [conditionFor(node, 'between', [number(lower.value), number(upper.value)])];
    }
    return [
      ...(lower ? [conditionFor(node, lower.inclusive ? '>=' : '>', [number(lower.value)])] : []),
      ...(upper ? [conditionFor(node, upper.inclusive ? '<=' : '<', [number(upper.value)])] : []),
    ];
  });
}

function optimizeExpression(node) {
  if (!node) return null;
  if (node.type === 'and') {
    return rebuildAnd(mergeAndConditions(flattenAnd(node)).sort((a, b) => (a.cost || 100) - (b.cost || 100)));
  }
  if (node.type === 'or') {
    return {
      ...node,
      left: optimizeExpression(node.left),
      right: optimizeExpression(node.right),
    };
  }
  if (node.type === 'not') {
    return {
      ...node,
      child: optimizeExpression(node.child),
    };
  }
  return node;
}

function expressionHasIndexedFilter(node) {
  if (!node) return false;
  if (node.type === 'condition') return Boolean(node.fieldMeta?.indexed);
  return expressionHasIndexedFilter(node.left) || expressionHasIndexedFilter(node.right) || expressionHasIndexedFilter(node.child);
}

function expressionHasTextScan(node) {
  if (!node) return false;
  if (node.type === 'term') return true;
  if (node.type === 'condition') {
    return node.fieldMeta?.type === 'text' && !['==', '!=', 'in', '!in'].includes(node.operator);
  }
  return expressionHasTextScan(node.left) || expressionHasTextScan(node.right) || expressionHasTextScan(node.child);
}

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_LIMIT);
}

function planLiteKql(astOrQuery, options = {}) {
  const ast = typeof astOrQuery === 'string'
    ? parseLiteKql(astOrQuery, { source: options.source || 'listings' })
    : astOrQuery;
  const diagnostics = [...(ast.diagnostics || [])];
  const warnings = [];
  const source = getSource(ast.source);
  if (!source) {
    addDiagnostic(diagnostics, `Unknown source "${ast.source}".`);
  }

  let expression = null;
  let sort = source?.defaultSort || { field: 'last_seen_at', direction: 'desc' };
  let limit = clampLimit(options.limit);
  let offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  let aggregate = null;

  for (const stage of ast.stages || []) {
    if (stage.type === 'where') {
      const planned = validateExpression(stage.expression, ast.source, diagnostics, options.now ?? Date.now());
      expression = expression ? { type: 'and', left: expression, right: planned } : planned;
    } else if (stage.type === 'sort') {
      const field = resolveField(ast.source, stage.field);
      if (!field) {
        addDiagnostic(diagnostics, `Unknown sort field "${stage.field}".`);
      } else {
        sort = { field: field.name, direction: stage.direction === 'asc' ? 'asc' : 'desc', fieldMeta: field };
      }
    } else if (stage.type === 'take') {
      limit = clampLimit(stage.value);
    } else if (stage.type === 'skip') {
      offset = Math.max(0, Number.parseInt(stage.value, 10) || 0);
    } else if (stage.type === 'summarize') {
      if (stage.aggregate === 'count') {
        aggregate = { type: 'count' };
      } else {
        addDiagnostic(diagnostics, 'Only summarize count() is supported.');
      }
    }
  }

  expression = optimizeExpression(expression);
  if (expressionHasTextScan(expression) && !expressionHasIndexedFilter(expression)) {
    warnings.push('Text search may scan many rows. Add status, source, keyword, rank, or seen-time filters for faster results.');
  }

  return {
    source: ast.source,
    expression,
    sort,
    limit,
    offset,
    aggregate,
    diagnostics,
    warnings,
    ast,
  };
}

module.exports = {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  planLiteKql,
  clampLimit,
};
