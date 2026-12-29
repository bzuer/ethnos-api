const { sequelize } = require('../models');
const cacheService = require('./cache.service');
const { logger } = require('../middleware/errorHandler');
const { createPagination, normalizePagination } = require('../utils/pagination');
const {
  formatPublicationListItem,
  formatPublicationDetails
} = require('../dto/publication.dto');
const { normalizeType, toOptionalInteger } = require('../dto/helpers');
const { withTimeout, DEFAULT_MS, isStatementTimeout } = require('../utils/db');
const { hydrateAuthorsForWorks } = require('../utils/hydration');
const { fetchReviewRelations } = require('../utils/reviewRelations');
const { normalizeDoiValue, buildDoiCandidates, fetchCitationBlocks } = require('../utils/citations');
const { buildRequiredBooleanQuery } = require('../utils/fulltext');
const searchEngine = require('./searchEngine.service');
const homepageStats = require('./homepageStats.service');

const FALLBACK_PUBLICATIONS_TOTAL = 7507204;
const estimatedPublicationsTotal = () => homepageStats.getTotal('total_publications', FALLBACK_PUBLICATIONS_TOTAL);

const COUNT_BUDGET_MS = 2000;
const PAGE_STATEMENT_FLOOR_MS = 250;
const FULLTEXT_WORK_CAP = parseInt(process.env.MANTICORE_PUBLICATIONS_WORK_CAP || '5000', 10);

const toBoolFlag = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(normalized)) return 1;
  if (['0', 'false', 'no'].includes(normalized)) return 0;
  return null;
};

const toNonNegativeInt = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
};

const DEFAULT_ORDER = { sql: 'p.id DESC', nullsLastField: null };

const resolvePublicationsOrder = (sortBy, sortOrder) => {
  const dir = typeof sortOrder === 'string' && sortOrder.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
  const key = (typeof sortBy === 'string' ? sortBy : '').toLowerCase();
  switch (key) {
    case 'cited_by_count':
    case 'citation_count':
    case 'citations':
      return { sql: `p.citation_count ${dir}, p.id ${dir}`, nullsLastField: null };
    case 'references_count':
    case 'reference_count':
      return { sql: `p.reference_count ${dir}, p.id ${dir}`, nullsLastField: null };
    case 'publication_year':
    case 'year':
      return { sql: `p.year ${dir}, p.id ${dir}`, nullsLastField: dir === 'ASC' ? 'p.year' : null };
    case 'id':
    case 'publication_id':
      return { sql: `p.id ${dir}`, nullsLastField: null };
    default:
      return DEFAULT_ORDER;
  }
};

const PUBLICATION_BASE_COLUMNS = `
  p.id AS publication_id,
  p.work_id,
  p.venue_id,
  p.publisher_id,
  p.publication_date,
  p.year AS publication_year,
  p.volume,
  p.issue,
  p.pages,
  p.doi,
  p.open_access,
  p.peer_reviewed,
  p.source,
  p.license_url,
  p.license_version,
  p.scielo_pid,
  p.isbn,
  p.arxiv,
  p.wos_id,
  p.pmid,
  p.pmcid,
  p.handle,
  p.wikidata_id,
  p.openalex_id,
  p.openlibrary_id,
  p.google_book_id,
  p.source_indexed_at,
  p.created_at,
  p.updated_at,
  w.title,
  w.subtitle,
  w.abstract,
  p.type AS work_type,
  w.language,
  w.citation_count AS work_citation_count,
  w.reference_count AS work_reference_count,
  v.id AS venue_v_id,
  v.name AS venue_name,
  v.abbreviated_name AS venue_abbreviated_name,
  v.type AS venue_type,
  v.issn,
  v.eissn,
  v.scopus_id AS venue_scopus_id,
  v.wikidata_id AS venue_wikidata_id,
  v.openalex_id AS venue_openalex_id,
  publisher.id AS publisher_v_id,
  publisher.name AS publisher_name,
  publisher.type AS publisher_type,
  publisher.country_code AS publisher_country,
  publisher.ror_id AS publisher_ror_id,
  publisher.wikidata_id AS publisher_wikidata_id,
  publisher.openalex_id AS publisher_openalex_id,
  publisher.url AS publisher_url
`;

const FILES_SELECT = `
  f.id,
  f.publication_id,
  f.md5,
  f.file_format AS format,
  f.file_size AS size,
  f.pages,
  f.language,
  f.version,
  f.file_role AS role,
  f.libgen_id,
  f.scimag_id,
  f.openacess_id,
  f.best_oa_url,
  f.verification_status AS verification,
  f.download_count AS downloads
`;


const hydrateSubjectsForWorks = async (workIds) => {
  const map = new Map();
  if (!Array.isArray(workIds) || workIds.length === 0) return map;
  const placeholders = workIds.map(() => '?').join(',');
  const rows = await sequelize.query(`
    SELECT
      ws.work_id,
      s.id AS subject_id,
      s.term,
      s.vocabulary,
      s.lang
    FROM work_subjects ws
    INNER JOIN subjects s ON s.id = ws.subject_id
    WHERE ws.work_id IN (${placeholders})
    ORDER BY ws.work_id, ws.relevance_score DESC, s.term ASC, s.id ASC
  `, { replacements: workIds, type: sequelize.QueryTypes.SELECT });
  for (const row of rows) {
    const bucket = map.get(row.work_id) || [];
    bucket.push({
      subject_id: toOptionalInteger(row.subject_id),
      term: row.term,
      vocabulary: normalizeType(row.vocabulary) || 'KEYWORD',
      lang: row.lang || null
    });
    map.set(row.work_id, bucket);
  }
  return map;
};

const hydrateFilesForPublications = async (publicationIds, cap = 200) => {
  const map = new Map();
  if (!Array.isArray(publicationIds) || publicationIds.length === 0) return map;
  const placeholders = publicationIds.map(() => '?').join(',');
  const rows = await sequelize.query(`
    SELECT
      ${FILES_SELECT}
    FROM files f
    WHERE f.publication_id IN (${placeholders})
    ORDER BY f.publication_id ASC,
             FIELD(f.file_role,'MAIN','SUPPLEMENT','COVER','PREVIEW'),
             f.id ASC
    LIMIT ${cap}
  `, { replacements: publicationIds, type: sequelize.QueryTypes.SELECT });
  for (const row of rows) {
    const pubId = parseInt(row.publication_id, 10);
    if (!Number.isFinite(pubId)) continue;
    const bucket = map.get(pubId) || [];
    bucket.push(row);
    map.set(pubId, bucket);
  }
  return map;
};

const hydrateFileFlags = async (publicationIds) => {
  const map = new Map();
  if (!Array.isArray(publicationIds) || publicationIds.length === 0) return map;
  const rows = await sequelize.query(`
    SELECT
      f.publication_id,
      MAX(f.scimag_id IS NOT NULL) AS has_scimag_file,
      MAX(f.libgen_id IS NOT NULL) AS has_libgen_file
    FROM files f
    WHERE f.publication_id IN (${publicationIds.map(() => '?').join(',')})
    GROUP BY f.publication_id
  `, { replacements: publicationIds, type: sequelize.QueryTypes.SELECT });
  for (const row of rows) {
    const pubId = parseInt(row.publication_id, 10);
    if (!Number.isFinite(pubId)) continue;
    map.set(pubId, {
      has_scimag_file: Number(row.has_scimag_file) ? 1 : 0,
      has_libgen_file: Number(row.has_libgen_file) ? 1 : 0
    });
  }
  return map;
};

const selectFilesIndexPage = async (limit, offset) => {
  const rows = await sequelize.query(withTimeout(`
    SELECT p.id
    FROM (
      SELECT DISTINCT f.publication_id AS pid
      FROM files f
      ORDER BY f.publication_id DESC
      LIMIT ? OFFSET ?
    ) ff
    JOIN publications p ON p.id = ff.pid
    ORDER BY p.id DESC
  `), { replacements: [limit, offset], type: sequelize.QueryTypes.SELECT });
  return rows.map(row => parseInt(row.id, 10)).filter(Number.isFinite);
};

const selectPublicationPage = async ({ fromClause, where, params, order, limit, offset }) => {
  const startedAt = Date.now();
  const remainingMs = () => Math.max(PAGE_STATEMENT_FLOOR_MS, DEFAULT_MS - (Date.now() - startedAt));
  const whereSql = conditions => (conditions.length ? `WHERE ${conditions.join(' AND ')}` : '');
  const selectIds = async (conditions, orderSql, lim, off) => {
    const rows = await sequelize.query(withTimeout(`
      SELECT p.id
      ${fromClause}
      ${whereSql(conditions)}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
    `, remainingMs()), { replacements: [...params, lim, off], type: sequelize.QueryTypes.SELECT });
    return rows.map(row => parseInt(row.id, 10)).filter(Number.isFinite);
  };

  if (!order.nullsLastField) return selectIds(where, order.sql, limit, offset);

  const keyedConditions = [...where, `${order.nullsLastField} IS NOT NULL`];
  const keyed = await selectIds(keyedConditions, order.sql, limit, offset);
  if (keyed.length === limit) return keyed;

  let tailOffset = 0;
  if (keyed.length === 0) {
    const [row] = await sequelize.query(withTimeout(
      `SELECT COUNT(*) AS total ${fromClause} ${whereSql(keyedConditions)}`,
      remainingMs()
    ), { replacements: params, type: sequelize.QueryTypes.SELECT });
    tailOffset = Math.max(0, offset - (parseInt(row?.total, 10) || 0));
  }
  const tail = await selectIds([...where, `${order.nullsLastField} IS NULL`], 'p.id ASC', limit - keyed.length, tailOffset);
  return [...keyed, ...tail];
};

class PublicationsService {
  async getPublicationById(id, options = {}) {
    const includeCitations = options.includeCitations !== false;
    const includeReferences = options.includeReferences !== false;
    const cacheKey = `publication:${id}:v9:c${includeCitations ? 1 : 0}:r${includeReferences ? 1 : 0}`;

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) return { data: cached };
    } catch (cacheError) {
      logger.warn('Publication cache read failed', { id, error: cacheError.message });
    }

    const [row] = await sequelize.query(`
      SELECT
        ${PUBLICATION_BASE_COLUMNS},
        p.reviewed_id
      FROM publications p
      INNER JOIN works w ON w.id = p.work_id
      LEFT JOIN venues v ON v.id = p.venue_id
      LEFT JOIN organizations publisher ON publisher.id = p.publisher_id
      WHERE p.id = ?
      LIMIT 1
    `, { replacements: [id], type: sequelize.QueryTypes.SELECT });

    if (!row) return null;

    const degradedBlocks = [];
    try {
      const filesMap = await hydrateFilesForPublications([id], 200);
      const liveFiles = filesMap.get(parseInt(id, 10)) || [];
      row.files_json = liveFiles;
      row.has_files = liveFiles.length > 0 ? 1 : 0;
      row.has_scimag_file = liveFiles.some(f => f.scimag_id !== null && f.scimag_id !== undefined) ? 1 : 0;
      row.has_libgen_file = liveFiles.some(f => f.libgen_id !== null && f.libgen_id !== undefined) ? 1 : 0;
    } catch (filesError) {
      degradedBlocks.push('files');
      logger.warn('Live files JOIN for publication failed; continuing without files', {
        publication_id: id,
        error: filesError.message
      });
      row.files_json = [];
      row.has_files = 0;
      row.has_scimag_file = 0;
      row.has_libgen_file = 0;
    }

    const [authorsMap, subjectsMap, reviewRelations] = await Promise.all([
      hydrateAuthorsForWorks([row.work_id]),
      hydrateSubjectsForWorks([row.work_id]),
      fetchReviewRelations({ workId: row.work_id, publicationId: row.publication_id })
    ]);
    if (reviewRelations.degraded) degradedBlocks.push('review_relations');
    row.authors_json = authorsMap.get(row.work_id) || [];
    row.subjects_json = subjectsMap.get(row.work_id) || [];

    const siblings = await sequelize.query(`
      SELECT
        p.id AS publication_id,
        p.work_id,
        p.venue_id,
        p.year AS publication_year,
        p.type,
        p.publication_date,
        p.volume,
        p.issue,
        p.pages,
        p.doi,
        p.open_access,
        p.peer_reviewed,
        v.name AS venue_name,
        v.abbreviated_name AS venue_abbreviated_name
      FROM publications p
      LEFT JOIN venues v ON v.id = p.venue_id
      WHERE p.work_id = ? AND p.id != ?
      ORDER BY p.year DESC, p.id DESC
      LIMIT 50
    `, { replacements: [row.work_id, id], type: sequelize.QueryTypes.SELECT });

    const siblingIds = siblings.map(s => parseInt(s.publication_id, 10)).filter(Number.isFinite);
    const siblingFileFlags = await hydrateFileFlags(siblingIds).catch((siblingFilesError) => {
      degradedBlocks.push('siblings');
      logger.warn('Sibling files fetch failed; continuing without them', { id, error: siblingFilesError.message });
      return new Map();
    });
    for (const sibling of siblings) {
      sibling.has_files = siblingFileFlags.has(parseInt(sibling.publication_id, 10)) ? 1 : 0;
    }

    const extras = { siblings, review_relations: reviewRelations };

    if (includeCitations || includeReferences) {
      try {
        const citationData = await this._fetchCitationsForWork(row.work_id, {
          includeCitations,
          includeReferences
        });
        extras.citations = includeCitations ? citationData.cited_by : null;
        extras.references = includeReferences
          ? { resolved: citationData.references, unresolved: citationData.unresolved_references }
          : null;
      } catch (citationError) {
        if (includeCitations) degradedBlocks.push('citations');
        if (includeReferences) degradedBlocks.push('references');
        extras.citations = includeCitations ? [] : null;
        extras.references = includeReferences ? { resolved: [], unresolved: [] } : null;
        logger.warn('Publication citations fetch failed', {
          id,
          work_id: row.work_id,
          error: citationError.message
        });
      }
    }

    const hydrated = {
      ...row,
      venue: row.venue_v_id
        ? {
            id: row.venue_v_id,
            name: row.venue_name,
            abbreviated_name: row.venue_abbreviated_name,
            type: row.venue_type,
            issn: row.issn,
            eissn: row.eissn,
            scopus_id: row.venue_scopus_id,
            wikidata_id: row.venue_wikidata_id,
            openalex_id: row.venue_openalex_id
          }
        : null,
      publisher: row.publisher_v_id
        ? {
            id: row.publisher_v_id,
            name: row.publisher_name,
            type: row.publisher_type,
            country: row.publisher_country,
            ror_id: row.publisher_ror_id,
            wikidata_id: row.publisher_wikidata_id,
            openalex_id: row.publisher_openalex_id,
            url: row.publisher_url
          }
        : null
    };

    const result = formatPublicationDetails(hydrated, extras);
    if (degradedBlocks.length) {
      return { data: result, meta: { degraded_blocks: degradedBlocks.sort() } };
    }

    try {
      await cacheService.set(cacheKey, result, 7200);
    } catch (cacheError) {
      logger.warn('Publication cache write failed', { id, error: cacheError.message });
    }

    return { data: result };
  }

  async getPublicationByDoi(doi, options = {}) {
    const normalized = normalizeDoiValue(doi);
    if (!normalized) return null;

    const candidates = buildDoiCandidates([normalized]);
    if (candidates.length === 0) return null;

    const placeholders = candidates.map(() => '?').join(',');
    const pubRows = await sequelize.query(
      `SELECT id
         FROM publications
        WHERE doi IN (${placeholders})
        ORDER BY id DESC
        LIMIT 1`,
      { replacements: candidates, type: sequelize.QueryTypes.SELECT }
    );

    if (!pubRows || pubRows.length === 0) return null;
    return this.getPublicationById(pubRows[0].id, options);
  }

  async getPublications(filters = {}) {
    const t0 = Date.now();
    const pagination = normalizePagination(filters);
    const { page, limit, offset } = pagination;

    const cacheKey = `publications:list:v8:p${page}:l${limit}:o${offset}:${JSON.stringify(filters)}`;

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) return cached;
    } catch (cacheError) {
      logger.warn('Publications list cache read failed', { error: cacheError.message });
    }

    const searchTerm = (filters.q || filters.search || '').trim();
    const venueFilter = filters.venue_name || filters.venue || null;
    const authorFilter = filters.author || null;
    const subjectFilter = filters.subject || null;

    const citedByMin = toNonNegativeInt(filters.cited_by_min ?? filters.citation_count_min);
    const citedByMax = toNonNegativeInt(filters.cited_by_max ?? filters.citation_count_max);
    const sortBy = filters.sort_by ?? filters.sortBy ?? null;
    const sortOrder = filters.sort_order ?? filters.sortOrder ?? null;
    const order = resolvePublicationsOrder(sortBy, sortOrder);

    const where = [];
    const params = [];

    const workType = filters.type || filters.work_type;
    if (workType) {
      where.push('p.type = ?');
      params.push(workType);
    }
    if (filters.language) {
      where.push('w.language = ?');
      params.push(filters.language);
    }
    if (filters.year_from) {
      where.push('p.year >= ?');
      params.push(parseInt(filters.year_from, 10));
    }
    if (filters.year_to) {
      where.push('p.year <= ?');
      params.push(parseInt(filters.year_to, 10));
    }

    const oaFlag = toBoolFlag(filters.open_access);
    if (oaFlag !== null) {
      where.push('p.open_access = ?');
      params.push(oaFlag);
    }
    const peerFlag = toBoolFlag(filters.peer_reviewed);
    if (peerFlag !== null) {
      where.push('p.peer_reviewed = ?');
      params.push(peerFlag);
    }
    const filesFlag = toBoolFlag(filters.has_files);

    if (filters.venue_id) {
      where.push('p.venue_id = ?');
      params.push(parseInt(filters.venue_id, 10));
    }
    if (filters.publisher_id) {
      where.push('p.publisher_id = ?');
      params.push(parseInt(filters.publisher_id, 10));
    }
    if (filters.work_id) {
      where.push('p.work_id = ?');
      params.push(parseInt(filters.work_id, 10));
    }
    if (filters.doi) {
      const normalized = normalizeDoiValue(filters.doi);
      if (normalized) {
        const candidates = buildDoiCandidates([normalized]);
        where.push(`p.doi IN (${candidates.map(() => '?').join(',')})`);
        params.push(...candidates);
      } else {
        where.push('1 = 0');
      }
    }

    if (citedByMin !== null) {
      where.push('p.citation_count >= ?');
      params.push(citedByMin);
    }
    if (citedByMax !== null) {
      where.push('p.citation_count <= ?');
      params.push(citedByMax);
    }

    let ftCapped = false;
    let queryRevision = null;
    let queryRevisionDegraded = false;
    if (searchTerm || authorFilter || subjectFilter) {
      const ft = await searchEngine.fetchWorkIdsForFilters({
        q: searchTerm,
        author: authorFilter,
        subject: subjectFilter,
        type: workType,
        language: filters.language,
        year_from: filters.year_from,
        year_to: filters.year_to,
        open_access: oaFlag,
        peer_reviewed: peerFlag,
        cited_by_min: citedByMin,
        cited_by_max: citedByMax,
        autocorrect: filters.autocorrect
      }, FULLTEXT_WORK_CAP);
      ftCapped = ft.capped;
      queryRevision = ft.revision;
      queryRevisionDegraded = Boolean(ft.revisionDegraded);
      if (ft.ids.length === 0) {
        where.push('1 = 0');
      } else {
        where.push(`p.work_id IN (${ft.ids.map(() => '?').join(',')})`);
        params.push(...ft.ids);
      }
    }

    if (venueFilter) {
      const venueQuery = buildRequiredBooleanQuery(venueFilter);
      if (venueQuery) {
        where.push('p.venue_id IN (SELECT v_ft.id FROM venues v_ft WHERE MATCH(v_ft.name, v_ft.abbreviated_name) AGAINST (? IN BOOLEAN MODE))');
        params.push(venueQuery);
      } else {
        where.push('1 = 0');
      }
    }

    const useFilesFastPath = filesFlag === 1 && where.length === 0 && order.sql === DEFAULT_ORDER.sql;
    if (filesFlag !== null && !useFilesFastPath) {
      where.push(`(SELECT 1 FROM files f WHERE f.publication_id = p.id LIMIT 1) IS ${filesFlag === 1 ? 'NOT NULL' : 'NULL'}`);
    }

    const joinsWorks = where.some(condition => /\bw\./.test(condition));
    const fromClause = `FROM publications p ${joinsWorks ? 'INNER JOIN works w ON w.id = p.work_id' : ''}`;

    let countPromise;
    if (useFilesFastPath) {
      countPromise = sequelize.query(withTimeout('SELECT COUNT(DISTINCT f.publication_id) AS total FROM files f', COUNT_BUDGET_MS), {
        type: sequelize.QueryTypes.SELECT
      })
        .then(([countRow]) => ({ total: parseInt(countRow?.total, 10) || 0, exact: true }))
        .catch((countError) => {
          if (!isStatementTimeout(countError)) throw countError;
          return { total: estimatedPublicationsTotal(), exact: false };
        });
    } else if (where.length === 0) {
      countPromise = Promise.resolve({ total: estimatedPublicationsTotal(), exact: false });
    } else {
      const countSql = `SELECT COUNT(*) AS total ${fromClause} WHERE ${where.join(' AND ')}`;
      countPromise = cacheService.rememberCount('publications:count:v1', countSql, params, () => sequelize.query(withTimeout(countSql, COUNT_BUDGET_MS), {
        replacements: params,
        type: sequelize.QueryTypes.SELECT
      })
        .then(([countRow]) => ({ total: parseInt(countRow?.total, 10) || 0, exact: true }))
        .catch((countError) => {
          if (!isStatementTimeout(countError)) throw countError;
          logger.warn('Publications list count exceeded its budget; serving the corpus estimate', { budget_ms: COUNT_BUDGET_MS });
          return { total: estimatedPublicationsTotal(), exact: false };
        }));
    }

    const idPromise = (useFilesFastPath
      ? selectFilesIndexPage(limit, offset)
      : selectPublicationPage({ fromClause, where, params, order, limit, offset }))
      .then(ids => ({ ids, degraded: false }))
      .catch((pageError) => {
        if (!isStatementTimeout(pageError)) throw pageError;
        logger.warn('Publications list page query exceeded budget; serving empty page', {
          error: pageError.message, sort: order.sql
        });
        return { ids: [], degraded: true };
      });

    const [countOutcome, idOutcome] = await Promise.all([countPromise, idPromise]);
    const totalItems = countOutcome.total;
    const pageDegraded = idOutcome.degraded;
    const totalIsExact = countOutcome.exact && !ftCapped && !pageDegraded;

    const pageIds = idOutcome.ids;
    const loaded = pageIds.length === 0 ? [] : await sequelize.query(withTimeout(`
      SELECT
        ${PUBLICATION_BASE_COLUMNS}
      FROM publications p
      INNER JOIN works w ON w.id = p.work_id
      LEFT JOIN venues v ON v.id = p.venue_id
      LEFT JOIN organizations publisher ON publisher.id = p.publisher_id
      WHERE p.id IN (${pageIds.map(() => '?').join(',')})
    `), {
      replacements: pageIds,
      type: sequelize.QueryTypes.SELECT
    });
    const rowsById = new Map(loaded.map(row => [parseInt(row.publication_id, 10), row]));
    const rows = pageIds.map(id => rowsById.get(id)).filter(Boolean);

    const workIds = Array.from(new Set(rows.map(r => r.work_id).filter(Number.isFinite)));
    const pubIds = rows.map(r => parseInt(r.publication_id, 10)).filter(Number.isFinite);

    const degradedBlocks = [];
    const [authorsMap, fileFlags] = await Promise.all([
      hydrateAuthorsForWorks(workIds),
      hydrateFileFlags(pubIds).catch((filesError) => {
        degradedBlocks.push('files');
        logger.warn('Publications list file lookup failed; serving the page uncached', { error: filesError.message });
        return new Map();
      })
    ]);

    const data = rows.map(row => {
      const flags = fileFlags.get(parseInt(row.publication_id, 10));
      row.authors_json = authorsMap.get(row.work_id) || [];
      row.has_files = flags ? 1 : 0;
      row.has_scimag_file = flags?.has_scimag_file ?? 0;
      row.has_libgen_file = flags?.has_libgen_file ?? 0;
      return formatPublicationListItem(row);
    });

    const result = {
      data,
      pagination: createPagination(page, limit, totalItems),
      meta: {
        engine: (searchTerm || authorFilter || subjectFilter) ? 'Manticore' : 'MariaDB',
        pagination_total_exact: totalIsExact,
        ...(pageDegraded ? { page_degraded: true, note: 'This sort exceeded the statement budget; try a narrower filter or a different sort.' } : {}),
        ...(ftCapped ? { fulltext_truncated: true, fulltext_work_cap: FULLTEXT_WORK_CAP } : {}),
        ...(queryRevision ? { query_revision: queryRevision } : {}),
        ...(queryRevisionDegraded ? { query_revision_degraded: true } : {}),
        ...(useFilesFastPath ? { has_files_source: 'files_index' } : {}),
        ...(degradedBlocks.length ? { degraded_blocks: degradedBlocks } : {}),
        elapsed_ms: Date.now() - t0
      }
    };

    if (cacheService.isCacheableResult(result.meta) && degradedBlocks.length === 0) {
      try {
        await cacheService.set(cacheKey, result, 1800);
      } catch (cacheError) {
        logger.warn('Publications list cache write failed', { error: cacheError.message });
      }
    }

    return result;
  }

  _fetchCitationsForWork(workId, { includeCitations = true, includeReferences = true } = {}) {
    return fetchCitationBlocks({ workId, includeCitations, includeReferences });
  }
}

module.exports = new PublicationsService();
