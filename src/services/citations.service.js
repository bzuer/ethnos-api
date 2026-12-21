const { sequelize } = require('../models');
const cacheService = require('./cache.service');
const { logger } = require('../middleware/errorHandler');
const { createPagination } = require('../utils/pagination');
const { withTimeout, isStatementTimeout, latestPublicationJoin, primaryPublicationId } = require('../utils/db');
const { fetchCitingRows, countCitingWorks } = require('../utils/citations');
const { hydrateAuthorsForWorks } = require('../utils/hydration');
const { contributorNames } = require('../dto/helpers');
const { formatCitationWork, formatRelatedWork } = require('../dto/citations.dto');

const fetchWorkSummaryByIds = async (workIds) => {
  if (!workIds || workIds.length === 0) return {};
  const placeholders = workIds.map(() => '?').join(',');
  const rows = await sequelize.query(
    withTimeout(`SELECT
       w.id AS work_id,
       w.title,
       p.id AS publication_id,
       p.type AS work_type,
       p.year,
       p.doi,
       p.open_access,
       v.name AS venue_name,
       v.abbreviated_name AS venue_abbrev,
       (SELECT COUNT(DISTINCT a.person_id) FROM authorships a WHERE a.work_id = w.id) AS authors_count
     FROM works w
     ${latestPublicationJoin('p', 'LEFT')}
     LEFT JOIN venues v ON v.id = p.venue_id
     WHERE w.id IN (${placeholders})`),
    { replacements: workIds, type: sequelize.QueryTypes.SELECT }
  );
  return rows.reduce((acc, row) => {
    acc[row.work_id] = {
      publication_id: row.publication_id || null,
      title: row.title || null,
      year: row.year || null,
      work_type: row.work_type || null,
      venue_name: row.venue_name || null,
      venue_abbrev: row.venue_abbrev || null,
      doi: row.doi || null,
      open_access: row.open_access,
      authors_count: parseInt(row.authors_count, 10) || 0
    };
    return acc;
  }, {});
};

const CITATION_STATS_BUDGET_MS = 3500;
const CITATION_TYPES = ['POSITIVE', 'NEUTRAL', 'NEGATIVE', 'SELF'];

const RELATED_WORKS_DEFAULT = 10;
const RELATED_WORKS_MAX = 20;
const RELATED_WORKS_MIN = 3;
const RELATED_WORKS_RULES = [
  {
    basis: 'co_citation',
    budgetMs: 2000,
    sql: `
      SELECT pairs.work_id, pairs.shared_count
      FROM (
        SELECT r.cited_work_id AS work_id, COUNT(DISTINCT r.citing_work_id) AS shared_count
        FROM (
          SELECT DISTINCT wr.citing_work_id
          FROM work_references wr
          WHERE wr.cited_work_id = :workId AND wr.citing_work_id <> :workId
          ORDER BY wr.citing_work_id DESC
          LIMIT 500
        ) citing
        INNER JOIN work_references r ON r.citing_work_id = citing.citing_work_id
        WHERE r.cited_work_id IS NOT NULL
          AND r.cited_work_id NOT IN (:workId, r.citing_work_id)
        GROUP BY r.cited_work_id
        HAVING shared_count >= 2
        ORDER BY shared_count DESC, work_id DESC
        LIMIT 100
      ) pairs
      ORDER BY
        pairs.shared_count / SQRT((SELECT COUNT(*) FROM work_references t WHERE t.cited_work_id = pairs.work_id)) DESC,
        pairs.work_id DESC
      LIMIT ${RELATED_WORKS_MAX}
    `
  },
  {
    basis: 'shared_references',
    budgetMs: 1500,
    sql: `
      SELECT r.citing_work_id AS work_id, COUNT(DISTINCT r.cited_work_id) AS shared_count
      FROM (
        SELECT own.cited_work_id
        FROM (
          SELECT DISTINCT wr.cited_work_id
          FROM work_references wr
          WHERE wr.citing_work_id = :workId AND wr.cited_work_id <> :workId
        ) own
        WHERE (SELECT COUNT(*) FROM work_references t WHERE t.cited_work_id = own.cited_work_id) <= 500
      ) refs
      INNER JOIN work_references r ON r.cited_work_id = refs.cited_work_id
      WHERE r.citing_work_id NOT IN (:workId, r.cited_work_id)
      GROUP BY r.citing_work_id
      HAVING shared_count >= 2
      ORDER BY shared_count DESC, work_id DESC
      LIMIT ${RELATED_WORKS_MAX}
    `
  }
];

class CitationsService {
  async getWorkCitations(workId, filters = {}) {
    const { page = 1, limit = 20, type = 'all' } = filters;
    const offset = Number.isFinite(parseInt(filters.offset, 10)) ? Math.max(0, parseInt(filters.offset, 10)) : (page - 1) * limit;
    
    const cacheKey = `citations:v3:${workId}:${JSON.stringify(filters)}`;
    
    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Citations for work ${workId} retrieved from cache`);
        return cached;
      }

      const workIdInt = parseInt(workId);
      const [workExists] = await sequelize.query(
        'SELECT id FROM works WHERE id = ? LIMIT 1',
        { replacements: [workIdInt], type: sequelize.QueryTypes.SELECT }
      );
      if (!workExists) return null;
      const doiRows = await sequelize.query(
        `SELECT doi
         FROM publications
         WHERE work_id = :workId
           AND doi IS NOT NULL
           AND TRIM(doi) <> ''`,
        { replacements: { workId: workIdInt }, type: sequelize.QueryTypes.SELECT }
      );
      const requestedType = String(type).toUpperCase();
      const target = {
        workId: workIdInt,
        dois: doiRows.map(row => row.doi),
        citationType: CITATION_TYPES.includes(requestedType) ? requestedType : null
      };

      const [citingRows, count] = await Promise.all([
        fetchCitingRows({ ...target, limit: parseInt(limit, 10), offset }),
        cacheService.rememberCount('citations:count:v1', 'citing-works', target, () => countCitingWorks(target))
      ]);
      const total = count.total;

      const ids = citingRows.map(r => r.citing_work_id);
      const summaryMap = await fetchWorkSummaryByIds(ids);
      const citingWorks = citingRows.map(row => {
        const sw = summaryMap[row.citing_work_id] || {};
        return {
          citing_work_id: row.citing_work_id,
          title: sw.title || null,
          type: sw.work_type || null,
          year: sw.year || null,
          venue_name: sw.venue_name || sw.venue_abbrev || null,
          venue_abbreviated_name: sw.venue_abbrev || null,
          doi: sw.doi || null,
          authors_count: sw.authors_count || 0,
          citation: { type: row.citation_type || null, status: row.citation_status || null, context: null }
        };
      }).map(formatCitationWork);

      const result = {
        work_id: parseInt(workId),
        citing_works: citingWorks,
        pagination: createPagination(parseInt(page), parseInt(limit), total),
        filters: {
          type: type
        },
        meta: { pagination_total_exact: count.exact }
      };

      await cacheService.set(cacheKey, result, 300);
      logger.info(`Citations for work ${workId} cached: ${total} citing works`);
      
      return result;
    } catch (error) {
      logger.error(`Error fetching citations for work ${workId}:`, error);
      throw error;
    }
  }

  async getWorkReferences(workId, filters = {}) {
    const { page = 1, limit = 20 } = filters;
    const offset = Number.isFinite(parseInt(filters.offset, 10)) ? Math.max(0, parseInt(filters.offset, 10)) : (page - 1) * limit;
    
    const cacheKey = `references:v2:${workId}:${JSON.stringify(filters)}`;
    
    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`References for work ${workId} retrieved from cache`);
        return cached;
      }

      const [workExists] = await sequelize.query(
        'SELECT id FROM works WHERE id = ? LIMIT 1',
        { replacements: [parseInt(workId)], type: sequelize.QueryTypes.SELECT }
      );
      if (!workExists) return null;

      const referencesRows = await sequelize.query(withTimeout(`
        SELECT
          wr.id,
          wr.cited_work_id,
          wr.cited_doi,
          wr.status,
          wr.citation_type,
          wr.created_at,
          wr.resolved_at
        FROM work_references wr
        WHERE wr.citing_work_id = :workId
        ORDER BY wr.id DESC
        LIMIT :limit OFFSET :offset
      `), { replacements: { workId: parseInt(workId), limit: parseInt(limit), offset: parseInt(offset) }, type: sequelize.QueryTypes.SELECT });

      const [refCount] = await sequelize.query(withTimeout(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN wr.status = 'RESOLVED' AND wr.cited_work_id IS NOT NULL THEN 1 ELSE 0 END) AS resolved_total,
          SUM(CASE WHEN wr.status IN ('PENDING', 'FAILED') THEN 1 ELSE 0 END) AS unresolved_total
        FROM work_references wr
        WHERE wr.citing_work_id = :workId
      `), { replacements: { workId: parseInt(workId) }, type: sequelize.QueryTypes.SELECT });
      const total = parseInt(refCount?.total || 0);
      const resolvedTotal = parseInt(refCount?.resolved_total || 0);
      const unresolvedTotal = parseInt(refCount?.unresolved_total || 0);

      const resolvedByWorkId = new Map();
      referencesRows.forEach((row) => {
        if (!row.cited_work_id || row.status !== 'RESOLVED') {
          return;
        }
        if (!resolvedByWorkId.has(row.cited_work_id)) {
          resolvedByWorkId.set(row.cited_work_id, row);
        }
      });

      const resolvedRows = Array.from(resolvedByWorkId.values());
      const refIds = resolvedRows.map(r => r.cited_work_id);
      const refSummaryMap = await fetchWorkSummaryByIds(refIds);
      const referencedWorks = resolvedRows.map(row => {
        const sw = refSummaryMap[row.cited_work_id] || {};
        return {
          cited_work_id: row.cited_work_id,
          title: sw.title || null,
          type: sw.work_type || null,
          year: sw.year || null,
          venue_name: sw.venue_name || sw.venue_abbrev || null,
          venue_abbreviated_name: sw.venue_abbrev || null,
          doi: sw.doi || row.cited_doi || null,
          authors_count: sw.authors_count || 0,
          citation: { type: row.citation_type || null, context: null }
        };
      }).map(formatCitationWork);

      const unresolvedReferences = referencesRows
        .filter(row => row.status === 'PENDING' || row.status === 'FAILED')
        .map(row => ({
          cited_doi: row.cited_doi || null,
          status: row.status || 'PENDING',
          citation_type: row.citation_type || 'NEUTRAL',
          created_at: row.created_at || null,
          resolved_at: row.resolved_at || null
        }));

      const result = {
        work_id: parseInt(workId),
        referenced_works: referencedWorks,
        unresolved_references: unresolvedReferences,
        unsolved: unresolvedReferences,
        counts: { total, resolved: resolvedTotal, unresolved: unresolvedTotal },
        pagination: createPagination(parseInt(page), parseInt(limit), parseInt(total))
      };

      await cacheService.set(cacheKey, result, 300);
      logger.info(`References for work ${workId} cached: ${total} referenced works`);
      
      return result;
    } catch (error) {
      logger.error(`Error fetching references for work ${workId}:`, error);
      throw error;
    }
  }

  async getWorkMetrics(workId) {
    const cacheKey = `metrics:work:v4:${workId}`;
    
    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Metrics for work ${workId} retrieved from cache`);
        return cached;
      }

      const workExists = await sequelize.query(
        'SELECT id, title FROM works WHERE id = :workId LIMIT 1',
        { replacements: { workId: parseInt(workId) }, type: sequelize.QueryTypes.SELECT }
      );

      if (!workExists || workExists.length === 0) {
        return null;
      }

      const id = parseInt(workId, 10);
      const [[work], incoming] = await Promise.all([
        sequelize.query(withTimeout(`
          SELECT
            (SELECT p.type FROM publications p WHERE p.id = (${primaryPublicationId(':id')})) AS type,
            (SELECT MIN(p.year) FROM publications p WHERE p.work_id = :id) AS year,
            (SELECT COUNT(*) FROM work_references wr WHERE wr.citing_work_id = :id) AS references_made
        `), { replacements: { id }, type: sequelize.QueryTypes.SELECT }),
        this._loadIncomingCitationStats(id)
      ]);

      const currentYear = new Date().getFullYear();
      const { total, degraded } = incoming;
      const citationsByYear = degraded
        ? null
        : incoming.by_year.filter(({ year }) => !work.year || year >= work.year);
      const firstYear = citationsByYear?.[0]?.year ?? null;
      const latestYear = citationsByYear?.at(-1)?.year ?? null;
      const citationsPerYear = degraded || !work.year
        ? null
        : parseFloat((incoming.unique_citing_works / Math.max(1, currentYear - work.year)).toFixed(2));
      const velocity = latestYear >= currentYear
        ? 'current'
        : latestYear >= currentYear - 2 ? 'recent' : 'historical';

      const result = {
        work_id: id,
        title: workExists[0].title,
        type: work.type,
        publication_year: work.year,
        citation_metrics: {
          total_citations_received: total,
          total_references_made: parseInt(work.references_made, 10) || 0,
          unique_citing_works: incoming.unique_citing_works,
          citations_per_year: citationsPerYear,
          citation_types: incoming.citation_types
        },
        temporal_metrics: {
          first_citation_year: firstYear,
          latest_citation_year: latestYear,
          citation_span_years: firstYear && latestYear ? latestYear - firstYear + 1 : null,
          citations_by_year: citationsByYear
        },
        impact_indicators: {
          citation_velocity: degraded ? null : velocity
        }
      };

      if (degraded) {
        return { data: result, meta: { degraded_blocks: ['citation_types', 'temporal_metrics', 'unique_citing_works'] } };
      }

      await cacheService.set(cacheKey, { data: result }, 600);
      logger.info(`Metrics for work ${workId} cached`);

      return { data: result };
    } catch (error) {
      logger.error(`Error fetching metrics for work ${workId}`, { error: error.message });
      throw error;
    }
  }

  async _loadIncomingCitationStats(workId) {
    try {
      const rows = await sequelize.query(withTimeout(`
        SELECT
          incoming.citing_year AS year,
          COUNT(*) AS total,
          COUNT(DISTINCT incoming.citing_work_id) AS unique_citing_works,
          COALESCE(SUM(incoming.citation_type = 'POSITIVE'), 0) AS positive,
          COALESCE(SUM(incoming.citation_type = 'NEUTRAL'), 0) AS neutral,
          COALESCE(SUM(incoming.citation_type = 'NEGATIVE'), 0) AS negative,
          COALESCE(SUM(incoming.citation_type = 'SELF'), 0) AS self
        FROM (
          SELECT wr.citing_work_id, wr.citation_type, MIN(p.year) AS citing_year
          FROM work_references wr
          LEFT JOIN publications p
            ON p.work_id = wr.citing_work_id AND p.year BETWEEN 1000 AND YEAR(CURDATE()) + 1
          WHERE wr.cited_work_id = :workId
            AND wr.status = 'RESOLVED'
          GROUP BY wr.id
        ) incoming
        GROUP BY incoming.citing_year
        ORDER BY incoming.citing_year
      `, CITATION_STATS_BUDGET_MS), { replacements: { workId }, type: sequelize.QueryTypes.SELECT });
      const toCount = (value) => parseInt(value, 10) || 0;
      const sum = (column) => rows.reduce((acc, row) => acc + toCount(row[column]), 0);
      return {
        total: sum('total'),
        unique_citing_works: sum('unique_citing_works'),
        citation_types: {
          positive: sum('positive'),
          neutral: sum('neutral'),
          negative: sum('negative'),
          self: sum('self')
        },
        by_year: rows
          .filter((row) => row.year !== null)
          .map((row) => ({ year: toCount(row.year), count: toCount(row.unique_citing_works) })),
        degraded: false
      };
    } catch (error) {
      if (!isStatementTimeout(error)) throw error;
      logger.warn('Citation statistics exceeded the budget; serving the indexed total only', { work_id: workId });
      const [row] = await sequelize.query(withTimeout(
        'SELECT COUNT(*) AS total FROM work_references WHERE cited_work_id = :workId',
        1000
      ), { replacements: { workId }, type: sequelize.QueryTypes.SELECT });
      return {
        total: parseInt(row?.total, 10) || 0,
        unique_citing_works: null,
        citation_types: null,
        by_year: null,
        degraded: true
      };
    }
  }

  async getRelatedWorks(workId, limit = RELATED_WORKS_DEFAULT) {
    const id = parseInt(workId, 10);
    const cacheKey = `work:${id}:related:v2`;
    const serve = (ranking) => ({
      data: { ...ranking, related_works: ranking.related_works.slice(0, limit) }
    });

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Related works for work ${id} retrieved from cache`);
        return serve(cached);
      }

      const [workExists] = await sequelize.query(
        'SELECT id FROM works WHERE id = ? LIMIT 1',
        { replacements: [id], type: sequelize.QueryTypes.SELECT }
      );
      if (!workExists) return null;

      const { basis, rows } = await this._rankRelatedWorks(id);
      const relatedIds = rows.map((row) => row.work_id);
      const [summaryMap, authorsMap] = await Promise.all([
        fetchWorkSummaryByIds(relatedIds),
        hydrateAuthorsForWorks(relatedIds, 3)
      ]);
      const ranking = {
        work_id: id,
        basis,
        related_works: rows
          .filter((row) => summaryMap[row.work_id]?.publication_id)
          .map((row) => formatRelatedWork({
            ...summaryMap[row.work_id],
            ...row,
            authors: contributorNames(authorsMap.get(row.work_id)).join('; ')
          }))
      };

      await cacheService.set(cacheKey, ranking, 'relationships');
      logger.info(`Related works for work ${id} cached: ${ranking.related_works.length} works`);

      return serve(ranking);
    } catch (error) {
      if (isStatementTimeout(error)) {
        logger.warn('Related works exceeded the budget', { work_id: id });
        return {
          data: { work_id: id, basis: null, related_works: null },
          meta: { degraded_blocks: ['related_works'] }
        };
      }
      logger.error(`Error fetching related works for work ${id}`, { error: error.message });
      throw error;
    }
  }

  async _rankRelatedWorks(workId) {
    for (const { basis, budgetMs, sql } of RELATED_WORKS_RULES) {
      const rows = await sequelize.query(
        withTimeout(sql, budgetMs),
        { replacements: { workId }, type: sequelize.QueryTypes.SELECT }
      );
      if (rows.length >= RELATED_WORKS_MIN) return { basis, rows };
    }
    return { basis: null, rows: [] };
  }

  async getCitationNetwork(workId, depth = 1) {
    const cacheKey = `network:${workId}:depth${depth}`;
    
    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Citation network for work ${workId} retrieved from cache`);
        return cached;
      }

      const centralId = parseInt(workId);
      const [workExists] = await sequelize.query(
        'SELECT id FROM works WHERE id = ? LIMIT 1',
        { replacements: [centralId], type: sequelize.QueryTypes.SELECT }
      );
      if (!workExists) return null;
      const maxDepth = Math.max(1, Math.min(parseInt(depth) || 1, 3));
      const EDGE_CAP = 100;
      const NODE_CAP = 120;
      const PER_LEVEL_CAP = 200;

      const edgeList = [];
      const seenEdges = new Set();
      const visitedNodes = new Set([centralId]);
      let frontier = [centralId];

      for (let d = 1; d <= maxDepth && edgeList.length < EDGE_CAP && frontier.length; d++) {
        const ph = frontier.map(() => '?').join(',');
        const [outRows, inRows] = await Promise.all([
          sequelize.query(
            withTimeout(`SELECT wr.citing_work_id AS source_work_id, wr.cited_work_id AS target_work_id, wr.citation_type
              FROM work_references wr
              WHERE wr.status = 'RESOLVED' AND wr.cited_work_id IS NOT NULL AND wr.citing_work_id IN (${ph})
              ORDER BY wr.id DESC LIMIT ?`),
            { replacements: [...frontier, PER_LEVEL_CAP], type: sequelize.QueryTypes.SELECT }
          ),
          sequelize.query(
            withTimeout(`SELECT wr.citing_work_id AS source_work_id, wr.cited_work_id AS target_work_id, wr.citation_type
              FROM work_references wr
              WHERE wr.status = 'RESOLVED' AND wr.cited_work_id IS NOT NULL AND wr.cited_work_id IN (${ph})
              ORDER BY wr.id DESC LIMIT ?`),
            { replacements: [...frontier, PER_LEVEL_CAP], type: sequelize.QueryTypes.SELECT }
          )
        ]);

        const nextFrontier = [];
        for (const row of [...outRows, ...inRows]) {
          if (edgeList.length >= EDGE_CAP) break;
          const src = row.source_work_id;
          const tgt = row.target_work_id;
          if (src == null || tgt == null) continue;
          const key = `${src}->${tgt}`;
          if (seenEdges.has(key)) continue;
          seenEdges.add(key);
          edgeList.push({ source_work_id: src, target_work_id: tgt, depth: d, citation_type: row.citation_type });
          for (const nid of [src, tgt]) {
            if (!visitedNodes.has(nid) && visitedNodes.size < NODE_CAP) {
              visitedNodes.add(nid);
              nextFrontier.push(nid);
            }
          }
        }
        frontier = nextFrontier;
      }

      const nodeInfo = {};
      if (visitedNodes.size) {
        const ids = Array.from(visitedNodes);
        const ph = ids.map(() => '?').join(',');
        const infoRows = await sequelize.query(
          withTimeout(`SELECT w.id, w.title, (SELECT MIN(p.year) FROM publications p WHERE p.work_id = w.id) AS year
            FROM works w WHERE w.id IN (${ph})`),
          { replacements: ids, type: sequelize.QueryTypes.SELECT }
        );
        infoRows.forEach((r) => { nodeInfo[r.id] = { title: r.title || null, year: r.year || null }; });
      }

      const networkData = edgeList.map((e) => ({
        source_work_id: e.source_work_id,
        target_work_id: e.target_work_id,
        depth: e.depth,
        citation_type: e.citation_type,
        source_title: nodeInfo[e.source_work_id] ? nodeInfo[e.source_work_id].title : null,
        target_title: nodeInfo[e.target_work_id] ? nodeInfo[e.target_work_id].title : null,
        source_year: nodeInfo[e.source_work_id] ? nodeInfo[e.source_work_id].year : null,
        target_year: nodeInfo[e.target_work_id] ? nodeInfo[e.target_work_id].year : null
      }));

      const result = {
        central_work_id: parseInt(workId),
        network_depth: parseInt(depth),
        nodes: {},
        edges: [],
        network_stats: {
          total_nodes: 0,
          total_edges: networkData.length,
          max_depth: Math.max(...networkData.map(d => d.depth), 0)
        }
      };

      const nodeSet = new Set();
      
      networkData.forEach(edge => {
        nodeSet.add(edge.source_work_id);
        nodeSet.add(edge.target_work_id);
        
        result.edges.push({
          source: edge.source_work_id,
          target: edge.target_work_id,
          depth: edge.depth,
          citation_type: edge.citation_type,
          source_year: edge.source_year,
          target_year: edge.target_year
        });
        
        if (!result.nodes[edge.source_work_id]) {
          result.nodes[edge.source_work_id] = {
            id: edge.source_work_id,
            title: edge.source_title,
            year: edge.source_year,
            is_central: edge.source_work_id === parseInt(workId)
          };
        }
        
        if (!result.nodes[edge.target_work_id]) {
          result.nodes[edge.target_work_id] = {
            id: edge.target_work_id,
            title: edge.target_title,
            year: edge.target_year,
            is_central: edge.target_work_id === parseInt(workId)
          };
        }
      });

      result.network_stats.total_nodes = nodeSet.size;

      await cacheService.set(cacheKey, result, 900);
      logger.info(`Citation network for work ${workId} cached: ${result.network_stats.total_nodes} nodes, ${result.network_stats.total_edges} edges`);
      
      return result;
    } catch (error) {
      logger.error(`Error fetching citation network for work ${workId}`, { error: error.message });
      throw error;
    }
  }
}

module.exports = new CitationsService();
