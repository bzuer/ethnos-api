const { sequelize } = require('../models');
const { withTimeout, isStatementTimeout, latestPublicationJoin } = require('./db');
const { hydrateAuthorsForWorks, hydrateAuthorCountsByWork } = require('./hydration');
const { contributorNames, countDistinctContributors } = require('../dto/helpers');
const {
  DEFAULT_CITATION_TYPE,
  formatCitationEntry,
  formatUnresolvedReference
} = require('../dto/citations.dto');

const COUNT_BUDGET_MS = 2000;
const FALLBACK_COUNT_BUDGET_MS = 1000;
const CITING_WINDOW_BUDGET_MS = 2500;
const CITING_WINDOW_MAX_ROUNDS = 8;
const STATEMENT_FLOOR_MS = 250;
const INLINE_CITATION_CAP = 100;
const INLINE_AUTHOR_CAP = 3;

const citationTypeSql = (alias = 'wr') => `COALESCE(${alias}.citation_type, '${DEFAULT_CITATION_TYPE}')`;

const normalizeDoiValue = (value) => {
  if (!value) return null;
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//, '')
    .replace(/^doi:\s*/, '')
    .replace(/\/+$/, '');
  return normalized || null;
};

const buildDoiCandidates = (dois = []) => {
  const candidates = new Set();
  for (const doi of dois) {
    if (!doi) continue;
    const raw = String(doi).trim();
    const normalized = normalizeDoiValue(raw);
    if (!normalized) continue;
    candidates.add(raw);
    candidates.add(normalized);
    candidates.add(`https://doi.org/${normalized}`);
    candidates.add(`http://doi.org/${normalized}`);
    candidates.add(`doi:${normalized}`);
    candidates.add(`DOI:${normalized}`);
  }
  return Array.from(candidates);
};

const fetchWorkDois = async (workId) => {
  const rows = await sequelize.query(withTimeout(`
    SELECT doi
    FROM publications
    WHERE work_id = ?
      AND doi IS NOT NULL
      AND TRIM(doi) <> ''
  `), { replacements: [workId], type: sequelize.QueryTypes.SELECT });
  return rows.map((row) => row.doi);
};

const buildIncomingTarget = ({ workId, dois = [], citationType = null }) => {
  const doiCandidates = buildDoiCandidates(dois);
  const conditions = [['wr.cited_work_id = ?', [workId]]];
  if (doiCandidates.length) {
    conditions.push([`wr.cited_doi IN (${doiCandidates.map(() => '?').join(',')})`, doiCandidates]);
  }
  const typeSql = citationType ? ` AND ${citationTypeSql('wr')} = ?` : '';
  const typeParams = citationType ? [citationType] : [];
  const doiPlaceholders = doiCandidates.map(() => '?').join(',');
  const citingBranches = [[
    `SELECT wr.citing_work_id FROM work_references wr WHERE wr.cited_work_id = ?${typeSql}`,
    [workId, ...typeParams]
  ]];
  if (doiCandidates.length) {
    citingBranches.push([`
      SELECT wr.citing_work_id
      FROM (
        SELECT d.id FROM work_references d WHERE d.cited_doi IN (${doiPlaceholders})
        EXCEPT
        SELECT l.id FROM work_references l WHERE l.cited_work_id = ?
      ) unlinked
      INNER JOIN work_references wr ON wr.id = unlinked.id${typeSql}
    `, [...doiCandidates, workId, ...typeParams]]);
  }
  return {
    citingSql: citingBranches.map(([sql]) => sql).join(' UNION '),
    citingParams: citingBranches.flatMap(([, params]) => params),
    idsSql: conditions
      .map(([sql]) => `SELECT wr.id FROM work_references wr WHERE ${sql}${typeSql}`)
      .join(' UNION '),
    idsParams: conditions.flatMap(([, params]) => [...params, ...typeParams]),
    matchSql: `(${conditions.map(([sql]) => sql).join(' OR ')})${typeSql}`,
    matchParams: [...conditions.flatMap(([, params]) => params), ...typeParams]
  };
};

const citingWindowExhausted = () => {
  const error = new Error('Citing works window exceeded its budget');
  error.code = 'ER_STATEMENT_TIMEOUT';
  return error;
};

const selectCitingWorkIds = async (target, limit, offset) => {
  const needed = offset + limit;
  const startedAt = Date.now();
  let windowSize = Math.ceil(needed * 1.25) + 25;

  for (let round = 1; ; round += 1) {
    const remainingMs = Math.max(STATEMENT_FLOOR_MS, CITING_WINDOW_BUDGET_MS - (Date.now() - startedAt));
    const rows = await sequelize.query(withTimeout(`
      SELECT wr.citing_work_id
      FROM (
        SELECT refs.id FROM (${target.idsSql}) refs ORDER BY refs.id DESC LIMIT ?
      ) recent
      INNER JOIN work_references wr ON wr.id = recent.id
      ORDER BY recent.id DESC
    `, remainingMs), { replacements: [...target.idsParams, windowSize], type: sequelize.QueryTypes.SELECT });

    const citingWorkIds = Array.from(new Set(rows.map((row) => row.citing_work_id)));
    if (citingWorkIds.length >= needed || rows.length < windowSize) {
      return citingWorkIds.slice(offset, needed);
    }
    if (round >= CITING_WINDOW_MAX_ROUNDS || Date.now() - startedAt >= CITING_WINDOW_BUDGET_MS) {
      throw citingWindowExhausted();
    }
    windowSize *= 2;
  }
};

const fetchCitingRows = async ({ limit = INLINE_CITATION_CAP, offset = 0, ...request }) => {
  const target = buildIncomingTarget(request);
  const citingWorkIds = await selectCitingWorkIds(target, limit, offset);
  if (!citingWorkIds.length) return [];

  const rows = await sequelize.query(withTimeout(`
    SELECT
      wr.citing_work_id,
      MIN(${citationTypeSql('wr')}) AS citation_type,
      CASE
        WHEN SUM(wr.status = 'RESOLVED') > 0 THEN 'RESOLVED'
        WHEN SUM(wr.status = 'PENDING') > 0 THEN 'PENDING'
        ELSE 'FAILED'
      END AS citation_status
    FROM work_references wr
    WHERE wr.citing_work_id IN (${citingWorkIds.map(() => '?').join(',')})
      AND ${target.matchSql}
    GROUP BY wr.citing_work_id
  `), { replacements: [...citingWorkIds, ...target.matchParams], type: sequelize.QueryTypes.SELECT });

  const rowsByCitingWork = new Map(rows.map((row) => [row.citing_work_id, row]));
  return citingWorkIds.filter((id) => rowsByCitingWork.has(id)).map((id) => rowsByCitingWork.get(id));
};

const countCitingWorks = async (request) => {
  const { citingSql, citingParams, idsSql, idsParams } = buildIncomingTarget(request);
  try {
    const [row] = await sequelize.query(withTimeout(`
      SELECT COUNT(*) AS total FROM (${citingSql}) citing
    `, COUNT_BUDGET_MS), { replacements: citingParams, type: sequelize.QueryTypes.SELECT });
    return { total: parseInt(row?.total, 10) || 0, exact: true };
  } catch (error) {
    if (!isStatementTimeout(error)) throw error;
    const [row] = await sequelize.query(withTimeout(
      `SELECT COUNT(*) AS total FROM (${idsSql}) refs`,
      FALLBACK_COUNT_BUDGET_MS
    ), { replacements: idsParams, type: sequelize.QueryTypes.SELECT });
    return { total: parseInt(row?.total, 10) || 0, exact: false };
  }
};

const fetchOutgoingResolvedRows = (workId) => sequelize.query(withTimeout(`
  SELECT
    wr.cited_work_id,
    MIN(${citationTypeSql('wr')}) AS citation_type,
    MIN(wr.cited_doi) AS cited_doi
  FROM work_references wr
  WHERE wr.citing_work_id = ?
    AND wr.cited_work_id IS NOT NULL
    AND wr.status = 'RESOLVED'
  GROUP BY wr.cited_work_id
  ORDER BY wr.cited_work_id DESC
  LIMIT ${INLINE_CITATION_CAP}
`), { replacements: [workId], type: sequelize.QueryTypes.SELECT });

const fetchUnresolvedRows = (workId) => sequelize.query(withTimeout(`
  SELECT
    wr.cited_doi,
    wr.status,
    wr.created_at,
    wr.resolved_at,
    ${citationTypeSql('wr')} AS citation_type
  FROM work_references wr
  WHERE wr.citing_work_id = ?
    AND wr.status IN ('PENDING', 'FAILED')
  ORDER BY wr.id DESC
  LIMIT ${INLINE_CITATION_CAP}
`), { replacements: [workId], type: sequelize.QueryTypes.SELECT });

const summarizeCitationWorks = async (workIds) => {
  const summaries = new Map();
  if (!workIds.length) return summaries;
  const [rows, authorsByWork, authorCounts] = await Promise.all([
    sequelize.query(withTimeout(`
      SELECT
        w.id AS work_id,
        w.title,
        p.type,
        p.year AS publication_year,
        p.doi,
        p.open_access,
        v.name AS venue_name,
        v.abbreviated_name AS venue_abbreviated_name
      FROM works w
      ${latestPublicationJoin('p', 'LEFT')}
      LEFT JOIN venues v ON v.id = p.venue_id
      WHERE w.id IN (${workIds.map(() => '?').join(',')})
    `), { replacements: workIds, type: sequelize.QueryTypes.SELECT }),
    hydrateAuthorsForWorks(workIds, INLINE_AUTHOR_CAP),
    hydrateAuthorCountsByWork(workIds)
  ]);
  for (const row of rows) {
    const authors = authorsByWork.get(row.work_id) || [];
    summaries.set(row.work_id, {
      ...row,
      authors: contributorNames(authors).join('; ') || null,
      authors_count: authorCounts.get(row.work_id) ?? countDistinctContributors(authors)
    });
  }
  return summaries;
};

const fetchCitationBlocks = async ({ workId, includeCitations = true, includeReferences = true }) => {
  const dois = includeCitations ? await fetchWorkDois(workId) : [];
  const [incomingRows, outgoingRows, unresolvedRows] = await Promise.all([
    includeCitations ? fetchCitingRows({ workId, dois, limit: INLINE_CITATION_CAP }) : [],
    includeReferences ? fetchOutgoingResolvedRows(workId) : [],
    includeReferences ? fetchUnresolvedRows(workId) : []
  ]);

  const summaries = await summarizeCitationWorks(Array.from(new Set([
    ...incomingRows.map((row) => row.citing_work_id),
    ...outgoingRows.map((row) => row.cited_work_id)
  ].filter(Number.isFinite))));

  return {
    cited_by: incomingRows.map((row) => formatCitationEntry({
      ...summaries.get(row.citing_work_id),
      work_id: row.citing_work_id,
      citation_type: row.citation_type,
      citation_status: row.citation_status
    })),
    references: outgoingRows.map((row) => {
      const summary = summaries.get(row.cited_work_id) || {};
      return formatCitationEntry({
        ...summary,
        work_id: row.cited_work_id,
        doi: summary.doi || row.cited_doi,
        citation_type: row.citation_type,
        citation_status: 'RESOLVED'
      });
    }),
    unresolved_references: unresolvedRows.map(formatUnresolvedReference)
  };
};

module.exports = {
  citationTypeSql,
  normalizeDoiValue,
  buildDoiCandidates,
  fetchWorkDois,
  fetchCitingRows,
  countCitingWorks,
  fetchCitationBlocks
};
