const { postgres: reviewPrice, listingStatsQueries } = require('./marketplace-price-review');
const { resolveField } = require('./lite-kql-fields');
const { parseLiteKql, looksLikeLiteKql } = require('./lite-kql-parser');
const { planLiteKql, clampLimit } = require('./lite-kql-planner');
const { LiteKqlError } = require('./lite-kql-sqlite');
const { POSTGRES_LISTING_PRICE_SQL } = require('./postgres-price-sql');

function escapeLikeValue(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
}

function createPlaceholderState() {
  let index = 0;
  return {
    next() {
      index += 1;
      return `$${index}`;
    },
  };
}

function sqlExpressionForField(field) {
  if (field.name === 'price') return POSTGRES_LISTING_PRICE_SQL;
  if (field.name === 'currency') return reviewPrice.currency;
  if (field.expression) return field.expression;
  if (field.column) return field.column;
  return null;
}

function valueForField(field, value) {
  const raw = value?.value ?? value;
  if (field.type === 'number') {
    const parsed = Number.parseFloat(String(raw).replace(/,/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return String(raw ?? '');
}

function textConditionForColumn(column, operator, value, placeholders) {
  const not = operator.startsWith('!') || operator === '!=';
  const positive = not ? 'NOT ILIKE' : 'ILIKE';
  const escaped = escapeLikeValue(value);
  let pattern = escaped;
  if (operator.includes('contains') || operator.includes('has') || operator === '=~' || operator === '!~') {
    pattern = `%${escaped}%`;
  } else if (operator.includes('startswith')) {
    pattern = `${escaped}%`;
  } else if (operator.includes('endswith')) {
    pattern = `%${escaped}`;
  }
  const placeholder = placeholders.next();
  if (operator === '==' || operator === '!=') {
    return {
      sql: `${column} ${operator === '!=' ? '!=' : '='} ${placeholder}`,
      params: [String(value)],
    };
  }
  return {
    sql: `${column} ${positive} ${placeholder} ESCAPE E'\\\\'`,
    params: [pattern],
  };
}

function textConditionForField(field, operator, value, placeholders) {
  const columns = field.columns || [sqlExpressionForField(field)].filter(Boolean);
  const parts = columns.map((column) => textConditionForColumn(column, operator, value, placeholders));
  if (parts.length === 1) return parts[0];
  const joiner = operator.startsWith('!') || operator === '!=' ? ' AND ' : ' OR ';
  return {
    sql: parts.map((part) => `(${part.sql})`).join(joiner),
    params: parts.flatMap((part) => part.params),
  };
}

// Speed only: the SQL below must keep each query's meaning exactly. Two Postgres facts it
// relies on: on a UTF-8 database `a ILIKE b` is computed as `lower(a) LIKE lower(b)`, and
// `x LIKE ANY (ARRAY[p, q])` is `x LIKE p OR x LIKE q`, nulls included.

const MERGEABLE_TEXT_OPERATORS = new Set(['contains', 'startswith', 'endswith']);

function flattenNodes(node, type) {
  if (node?.type !== type) return [node];
  return [...flattenNodes(node.left, type), ...flattenNodes(node.right, type)];
}

function mergeableTextCondition(node) {
  return node?.type === 'condition' && !node.invalid && node.fieldMeta?.type === 'text'
    && !node.fieldMeta.eventRun && MERGEABLE_TEXT_OPERATORS.has(node.operator)
    && Boolean((node.fieldMeta.columns || [sqlExpressionForField(node.fieldMeta)]).filter(Boolean).length);
}

function likePattern(operator, value) {
  const escaped = escapeLikeValue(value);
  if (operator === 'startswith') return `${escaped}%`;
  if (operator === 'endswith') return `%${escaped}`;
  return `%${escaped}%`;
}

// `title contains "a" or title contains "b" or …` lower-cases each title column once per row
// and tries every pattern on it, instead of one ILIKE (and one lower-casing) per pattern.
function compileMergedOr(node, placeholders) {
  const children = flattenNodes(node, 'or');
  const groups = new Map();
  for (const child of children) {
    if (!mergeableTextCondition(child)) continue;
    const key = child.fieldMeta.name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(child);
  }
  const merged = [...groups.values()].filter((group) => group.length > 1);
  if (!merged.length) return null;
  const mergedNodes = new Set(merged.flat());
  const parts = [];
  for (const group of merged) {
    const field = group[0].fieldMeta;
    const columns = (field.columns || [sqlExpressionForField(field)]).filter(Boolean);
    const params = group.map((child) => likePattern(child.operator, valueForField(field, child.values[0])));
    const patterns = params.map(() => `lower(${placeholders.next()}::text)`).join(', ');
    // the same placeholders serve every column of the field
    parts.push({
      sql: columns.map((column) => `lower(${column}) LIKE ANY (ARRAY[${patterns}])`).join(' OR '),
      params,
    });
  }
  for (const child of children) {
    if (mergedNodes.has(child)) continue;
    const compiled = compileCondition(child, placeholders);
    if (compiled) parts.push(compiled);
  }
  return {
    sql: parts.map((part) => `(${part.sql})`).join(' OR '),
    params: parts.flatMap((part) => part.params),
  };
}

// A condition that keeps only rows matching some text: these narrow a query the most.
function narrowsRows(node) {
  if (!node) return false;
  if (node.type === 'term') return true;
  if (node.type === 'or') return narrowsRows(node.left) && narrowsRows(node.right);
  if (node.type === 'and') return narrowsRows(node.left) || narrowsRows(node.right);
  return node.type === 'condition' && !node.invalid && node.fieldMeta?.type === 'text' && !node.fieldMeta.eventRun
    && ['contains', 'startswith', 'endswith', '==', 'in'].includes(node.operator);
}

// Postgres runs the cheapest-looking conditions first, so in `title contains "x" and title
// !contains "y" and …` it tests every exclusion on every row before the one condition that
// would leave a handful. A CASE is always evaluated in order: the narrowing conditions run
// first and the rest only on the rows they keep. In a WHERE only TRUE rows pass, and
// `n AND CASE WHEN n THEN r ELSE false END` is TRUE exactly when `n AND r` is.
// Only text tests are worth holding back: status, price, date and run conditions are cheap or
// indexed, so they stay plain ANDs the planner can use as it likes.
function mentionsText(node) {
  if (!node) return false;
  if (node.type === 'term') return true;
  if (node.type === 'not') return mentionsText(node.child);
  if (node.type === 'and' || node.type === 'or') return mentionsText(node.left) || mentionsText(node.right);
  return node.type === 'condition' && node.fieldMeta?.type === 'text' && !node.fieldMeta.eventRun;
}

function compileWhereExpression(expression, placeholders) {
  const conjuncts = flattenNodes(expression, 'and').filter(Boolean);
  const narrowing = conjuncts.filter(narrowsRows);
  const heldBack = conjuncts.filter((node) => !narrowsRows(node) && mentionsText(node));
  if (!narrowing.length || !heldBack.length) return compileCondition(expression, placeholders);
  const plain = conjuncts.filter((node) => !narrowsRows(node) && !mentionsText(node));
  const compileAll = (nodes) => {
    const parts = nodes.map((node) => compileCondition(node, placeholders)).filter(Boolean);
    if (!parts.length) return null;
    return { sql: parts.map((part) => `(${part.sql})`).join(' AND '), params: parts.flatMap((part) => part.params) };
  };
  const plainPart = compileAll(plain);
  const first = compileAll(narrowing);
  const again = compileAll(narrowing);
  const rest = compileAll(heldBack);
  if (!first || !rest) return compileCondition(expression, placeholders);
  const parts = [plainPart, first].filter(Boolean);
  return {
    sql: `${parts.map((part) => part.sql).join(' AND ')} AND CASE WHEN ${again.sql} THEN ${rest.sql} ELSE false END`,
    params: [...parts.flatMap((part) => part.params), ...again.params, ...rest.params],
  };
}

function compileCondition(node, placeholders) {
  if (!node) return null;
  if (node.type === 'term') {
    const value = `%${escapeLikeValue(node.value)}%`;
    const columns = [
      'listing_id',
      'href',
      'card_title',
      'card_text',
      'detail_title',
      'detail_location',
      'detail_seller_name',
      'source',
      'source_keyword',
      'detail_json',
    ];
    const params = [];
    const clauses = columns.map((column) => {
      params.push(value);
      return `${column} ILIKE ${placeholders.next()} ESCAPE E'\\\\'`;
    });
    return {
      sql: `(${clauses.join('\n        OR ')})`,
      params,
    };
  }
  if (node.type === 'not') {
    const child = compileCondition(node.child, placeholders);
    return child ? { sql: `NOT (${child.sql})`, params: child.params } : null;
  }
  if (node.type === 'or') {
    const merged = compileMergedOr(node, placeholders);
    if (merged) return merged;
  }
  if (node.type === 'and' || node.type === 'or') {
    const left = compileCondition(node.left, placeholders);
    const right = compileCondition(node.right, placeholders);
    if (!left) return right;
    if (!right) return left;
    return {
      sql: `(${left.sql}) ${node.type.toUpperCase()} (${right.sql})`,
      params: [...left.params, ...right.params],
    };
  }
  if (node.type !== 'condition' || node.invalid || !node.fieldMeta) return null;

  const field = node.fieldMeta;
  const operator = node.operator;
  const expression = sqlExpressionForField(field);
  if (field.eventRun) {
    const values = (operator === 'in' || operator === '!in' ? node.values : node.values.slice(0, 1))
      .map((item) => valueForField(field, item)).filter(Boolean);
    if (!values.length) return null;
    const negate = operator === '!=' || operator === '!in';
    return {
      sql: `listing_id ${negate ? 'NOT ' : ''}IN (SELECT run_events.listing_id FROM listing_events run_events WHERE run_events.workflow_run_id IN (${values.map(() => placeholders.next()).join(', ')}))`,
      params: values,
    };
  }
  if (operator === 'in' || operator === '!in') {
    const values = node.values.map((item) => valueForField(field, item)).filter((item) => item !== null && item !== '');
    if (!values.length) return null;
    if (field.type === 'text' && field.columns?.length) {
      const conditions = values.map((value) => textConditionForField(field, operator === '!in' ? '!=' : '==', value, placeholders));
      return {
        sql: conditions.map((condition) => `(${condition.sql})`).join(operator === '!in' ? ' AND ' : ' OR '),
        params: conditions.flatMap((condition) => condition.params),
      };
    }
    return {
      sql: `${expression} ${operator === '!in' ? 'NOT ' : ''}IN (${values.map(() => placeholders.next()).join(', ')})`,
      params: values,
    };
  }
  if (operator === 'between') {
    const first = valueForField(field, node.values[0]);
    const second = valueForField(field, node.values[1]);
    if (first === null || second === null) return null;
    return {
      sql: `(${expression}) BETWEEN ${placeholders.next()} AND ${placeholders.next()}`,
      params: [first, second],
    };
  }
  if (field.type === 'number') {
    const value = valueForField(field, node.values[0]);
    if (value === null) return null;
    return {
      sql: `(${expression}) ${operator === '==' ? '=' : operator} ${placeholders.next()}`,
      params: [value],
    };
  }
  if (field.type === 'date' && ['<', '<=', '>', '>=', '==', '!='].includes(operator)) {
    return {
      sql: `${expression} ${operator === '==' ? '=' : operator} ${placeholders.next()}`,
      params: [valueForField(field, node.values[0])],
    };
  }
  return textConditionForField(field, operator, valueForField(field, node.values[0]), placeholders);
}

function whereFromPlan(plan, excludeListingIds = [], placeholders = createPlaceholderState()) {
  const clauses = [];
  const params = [];
  const condition = compileWhereExpression(plan.expression, placeholders);
  if (condition) {
    clauses.push(condition.sql);
    params.push(...condition.params);
  }
  const ids = [...new Set((Array.isArray(excludeListingIds) ? excludeListingIds : [excludeListingIds])
    .flatMap((item) => String(item || '').split(','))
    .map((item) => item.trim())
    .filter(Boolean))];
  if (ids.length) {
    clauses.push(`listing_id NOT IN (${ids.map(() => placeholders.next()).join(', ')})`);
    params.push(...ids);
  }
  return {
    sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
    placeholders,
  };
}

function orderByFromPlan(plan, override = {}) {
  const sortField = override.sort
    ? resolveField(plan.source, override.sort)
    : resolveField(plan.source, plan.sort?.field);
  const direction = String(override.sortDirection || plan.sort?.direction || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const fieldName = sortField?.name || 'last_seen_at';
  if (fieldName === 'price') return `ORDER BY ${POSTGRES_LISTING_PRICE_SQL} ${direction} NULLS LAST, last_seen_at DESC`;
  if (fieldName === 'rank') return `ORDER BY COALESCE(last_seen_rank, 999999) ${direction}, last_seen_at DESC`;
  if (fieldName === 'title') return `ORDER BY LOWER(COALESCE(NULLIF(detail_title, ''), NULLIF(card_title, ''), '')) ${direction}, last_seen_at DESC`;
  if (fieldName === 'seller') return `ORDER BY LOWER(COALESCE(NULLIF(detail_seller_name, ''), '')) ${direction}, last_seen_at DESC`;
  if (fieldName === 'condition') return `ORDER BY LOWER(COALESCE(NULLIF(detail_condition, ''), '')) ${direction}, last_seen_at DESC`;
  if (fieldName === 'location') return `ORDER BY LOWER(COALESCE(NULLIF(detail_location, ''), '')) ${direction}, last_seen_at DESC`;
  return `ORDER BY ${sortField?.column || 'last_seen_at'} ${direction}, first_seen_at ${direction}`;
}

function ensurePlan(query, options = {}) {
  const ast = parseLiteKql(query, { source: options.source || 'listings' });
  const plan = planLiteKql(ast, options);
  const errors = plan.diagnostics.filter((item) => item.severity !== 'warning');
  if (errors.length) {
    throw new LiteKqlError(errors[0].message, plan.diagnostics);
  }
  if (plan.source !== 'listings') {
    throw new LiteKqlError(`Source "${plan.source}" cannot be queried from listings endpoint.`, plan.diagnostics);
  }
  return plan;
}

function buildLiteListingsQuery(options = {}) {
  const plan = ensurePlan(options.query || '', options);
  const placeholders = createPlaceholderState();
  const where = whereFromPlan(plan, options.excludeListingIds, placeholders);
  const limit = clampLimit(plan.limit || options.limit);
  const offset = Math.max(0, Number.parseInt(plan.offset ?? options.offset, 10) || 0);
  return {
    parsedQuery: {
      mode: 'lite-kql',
      dialect: 'postgres',
      source: plan.source,
      ast: plan.ast,
      plan,
      diagnostics: plan.diagnostics,
      warnings: plan.warnings,
      sort: plan.sort?.field || 'last_seen_at',
      sortDirection: plan.sort?.direction || 'desc',
    },
    sql: `
      SELECT
        listing_id,
        href,
        source,
        source_keyword,
        card_title,
        card_text,
        first_seen_at,
        last_seen_at,
        last_seen_rank,
        detail_status,
        detail_attempts,
        detail_last_error,
        detail_completed_at,
        detail_listed_ago,
        detail_title,
        detail_price,
        detail_location,
        detail_condition,
        detail_seller_name,
        screenshot_path,
        snapshot_path,
        ${POSTGRES_LISTING_PRICE_SQL} AS numeric_price,
        ${reviewPrice.currency} AS price_currency
      FROM homepage_listings
      ${where.sql}
      ${orderByFromPlan(plan, options)}
      LIMIT ${placeholders.next()} OFFSET ${placeholders.next()}
    `,
    params: [...where.params, limit, offset],
    limit,
    offset,
  };
}

function positiveIntOrNull(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function buildLiteListingIdsQuery(options = {}) {
  const plan = ensurePlan(options.query || '', options);
  const placeholders = createPlaceholderState();
  const where = whereFromPlan(plan, options.excludeListingIds, placeholders);
  const extra = options.backlogOnly === false ? '' : "detail_status IN ('pending', 'error', 'processing')";
  const whereSql = [where.sql.replace(/^WHERE\s+/i, ''), extra].filter(Boolean).join(' AND ');
  const planLimit = positiveIntOrNull(plan.limit);
  const optionLimit = positiveIntOrNull(options.limit);
  const effectiveLimit = planLimit && optionLimit
    ? Math.min(planLimit, optionLimit)
    : (planLimit || optionLimit);
  const params = [...where.params];
  let limitSql = '';
  if (effectiveLimit) {
    limitSql = `LIMIT ${placeholders.next()}`;
    params.push(effectiveLimit);
  }
  return {
    parsedQuery: { mode: 'lite-kql', dialect: 'postgres', source: plan.source, plan, diagnostics: plan.diagnostics, warnings: plan.warnings },
    sql: `
      SELECT listing_id
      FROM homepage_listings
      ${whereSql ? `WHERE ${whereSql}` : ''}
      ${orderByFromPlan(plan, options)}
      ${limitSql}
    `,
    params,
  };
}

function buildLiteCountQuery(options = {}) {
  const plan = ensurePlan(options.query || '', options);
  const placeholders = createPlaceholderState();
  const where = whereFromPlan(plan, options.excludeListingIds, placeholders);
  return {
    parsedQuery: { mode: 'lite-kql', dialect: 'postgres', source: plan.source, plan, diagnostics: plan.diagnostics, warnings: plan.warnings },
    sql: `
      SELECT COUNT(*) AS total
      FROM homepage_listings
      ${where.sql}
    `,
    params: where.params,
  };
}

function buildLiteListingsStatsQueries(options = {}) {
  const plan = ensurePlan(options.query || '', options);
  const placeholders = createPlaceholderState();
  const where = whereFromPlan(plan, options.excludeListingIds, placeholders);
  return listingStatsQueries(
    { mode: 'lite-kql', dialect: 'postgres', source: plan.source, plan, diagnostics: plan.diagnostics, warnings: plan.warnings },
    where,
    reviewPrice,
  );
}

module.exports = {
  LiteKqlError,
  POSTGRES_LISTING_PRICE_SQL,
  looksLikeLiteKql,
  buildLiteListingsQuery,
  buildLiteListingIdsQuery,
  buildLiteCountQuery,
  buildLiteListingsStatsQueries,
};
