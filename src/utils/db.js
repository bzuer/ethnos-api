const REQUEST_HEADROOM_MS = 500;

const readPositiveMs = (value, fallback) => {
  const parsed = Number(String(value ?? '').trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const DB_QUERY_TIMEOUT_MS = readPositiveMs(process.env.DB_QUERY_TIMEOUT_MS, 6000);
const REQUEST_TIMEOUT_MS = Math.max(1000 + REQUEST_HEADROOM_MS, readPositiveMs(process.env.REQUEST_TIMEOUT_MS, 5000));

const DEFAULT_MS = Math.max(1000, Math.min(DB_QUERY_TIMEOUT_MS, REQUEST_TIMEOUT_MS - REQUEST_HEADROOM_MS));

function secondsFromMs(ms) {
  const val = Number(ms);
  const effective = !Number.isFinite(val) || val <= 0 ? DEFAULT_MS : Math.min(val, DEFAULT_MS);
  return Math.max(0.1, Math.round((effective / 1000) * 10) / 10);
}

function withTimeout(sql, ms = DEFAULT_MS) {
  const secs = secondsFromMs(ms);
  return `SET STATEMENT max_statement_time=${secs} FOR ${sql}`;
}

const STATEMENT_TIMEOUT_ERRNOS = new Set([1969, 3024]);
const STATEMENT_TIMEOUT_TEXT = /max_statement_time exceeded|query execution was interrupted|maximum statement execution time exceeded/i;

function isStatementTimeout(error) {
  if (!error) return false;
  const src = error.original || error.parent || error;
  if (src.code === 'ER_STATEMENT_TIMEOUT' || error.code === 'ER_STATEMENT_TIMEOUT') return true;
  if (STATEMENT_TIMEOUT_ERRNOS.has(src.errno) || STATEMENT_TIMEOUT_ERRNOS.has(error.errno)) return true;
  const text = src.sqlMessage || src.text || error.message || '';
  return STATEMENT_TIMEOUT_TEXT.test(String(text));
}

const primaryPublicationOrder = (alias) => `${alias}.doi IS NULL, ${alias}.year DESC, ${alias}.id DESC`;

function primaryPublicationId(workRef = 'w.id', matchConditions = '') {
  const conditions = [`p2.work_id = ${workRef}`, matchConditions].filter(Boolean).join(' AND ');
  return `SELECT p2.id FROM publications p2 WHERE ${conditions} ORDER BY ${primaryPublicationOrder('p2')} LIMIT 1`;
}

const escapeLikeTerm = (value) => String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);

const likeContains = (value) => `%${escapeLikeTerm(value)}%`;

function latestPublicationJoin(alias = 'pub', joinType = 'LEFT', matchConditions = '') {
  return `${joinType} JOIN publications ${alias} ON ${alias}.id = (${primaryPublicationId('w.id', matchConditions)})`;
}

module.exports = {
  withTimeout,
  DEFAULT_MS,
  REQUEST_TIMEOUT_MS,
  isStatementTimeout,
  primaryPublicationOrder,
  primaryPublicationId,
  latestPublicationJoin,
  escapeLikeTerm,
  likeContains
};
