const { sequelize } = require('../models');
const { withTimeout, isStatementTimeout } = require('./db');

const COUNT_BUDGET_MS = 2000;
const FALLBACK_COUNT_BUDGET_MS = 1000;

const normalizeDoiValue = (value) => {
  if (!value) return null;
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/doi\.org\//, '')
    .replace(/^doi:/, '')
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

const buildIncomingTarget = ({ workId, dois = [], citationType = null }) => {
  const doiCandidates = buildDoiCandidates(dois);
  const conditions = [['wr.cited_work_id = ?', [workId]]];
  if (doiCandidates.length) {
    conditions.push([`wr.cited_doi IN (${doiCandidates.map(() => '?').join(',')})`, doiCandidates]);
  }
  const typeSql = citationType ? ' AND wr.citation_type = ?' : '';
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

const selectCitingWorkIds = async (target, limit, offset) => {
  const needed = offset + limit;
  let windowSize = Math.ceil(needed * 1.25) + 25;

  for (;;) {
    const rows = await sequelize.query(withTimeout(`
      SELECT wr.citing_work_id
      FROM (
        SELECT refs.id FROM (${target.idsSql}) refs ORDER BY refs.id DESC LIMIT ?
      ) recent
      INNER JOIN work_references wr ON wr.id = recent.id
      ORDER BY recent.id DESC
    `), { replacements: [...target.idsParams, windowSize], type: sequelize.QueryTypes.SELECT });

    const citingWorkIds = Array.from(new Set(rows.map((row) => row.citing_work_id)));
    if (citingWorkIds.length >= needed || rows.length < windowSize) {
      return citingWorkIds.slice(offset, needed);
    }
    windowSize *= 2;
  }
};

const fetchCitingRows = async ({ limit = 100, offset = 0, ...request }) => {
  const target = buildIncomingTarget(request);
  const citingWorkIds = await selectCitingWorkIds(target, limit, offset);
  if (!citingWorkIds.length) return [];

  const rows = await sequelize.query(withTimeout(`
    SELECT
      wr.citing_work_id,
      MIN(wr.citation_type) AS citation_type,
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

module.exports = { normalizeDoiValue, buildDoiCandidates, fetchCitingRows, countCitingWorks };
