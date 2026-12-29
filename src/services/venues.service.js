const { sequelize } = require('../models');
const cacheService = require('./cache.service');
const { logger } = require('../middleware/errorHandler');
const { createPagination, normalizePagination } = require('../utils/pagination');
const { formatVenueListItem, formatVenueDetails } = require('../dto/venue.dto');
const {
  normalizeType,
  authorshipRoleOrderSql,
  sortContributors,
  countDistinctContributors
} = require('../dto/helpers');
const { withTimeout, isStatementTimeout, primaryPublicationOrder, likeContains } = require('../utils/db');
const { hydrateAuthorCountsByWork } = require('../utils/hydration');
const { excludeHiddenPersonSql, publicPersonValueSql } = require('../utils/personVisibility');
const homepageStats = require('./homepageStats.service');

const VENUE_WORK_AUTHOR_CAP = 100;
const BEST_AUTHOR_POSITION = "MIN(CASE WHEN a.role = 'AUTHOR' THEN a.position END)";
const VENUE_ACTIVE_CONDITION = 'v.works_count > 0';
const VENUE_LIST_TIEBREAK = 'v.total_score DESC, v.id ASC';
const VENUE_LIST_MIRRORED_TIEBREAK = 'v.total_score ASC, v.id DESC';
const VENUE_COUNT_BUDGET_MS = 2000;
const VENUE_PAGE_BUDGET_MS = 3500;
const VENUE_STATEMENT_FLOOR_MS = 250;
const ESTIMATE_PAGE_TTL_SECONDS = 600;
const FALLBACK_VENUES_TOTAL = 465000;
const estimatedVenuesTotal = () => homepageStats.getTotal('total_venues', FALLBACK_VENUES_TOTAL);
const listPageTtl = (meta, ttl) => (meta?.pagination_total_exact === false ? Math.min(ttl, ESTIMATE_PAGE_TTL_SECONDS) : ttl);

const VENUE_WORK_ORDERS = {
  year_desc: 'MAX(p.year) DESC, p.work_id DESC',
  year_asc: 'MAX(p.year) IS NULL, MAX(p.year) ASC, p.work_id DESC',
  citations_desc: 'MAX(p.citation_count) DESC, MAX(p.year) DESC, p.work_id DESC',
  citations_asc: 'MAX(p.citation_count) ASC, MAX(p.year) DESC, p.work_id DESC',
  references_desc: 'MAX(p.reference_count) DESC, MAX(p.year) DESC, p.work_id DESC',
  references_asc: 'MAX(p.reference_count) ASC, MAX(p.year) DESC, p.work_id DESC'
};

const resolveVenueWorkOrder = (sortKey, sortDir) => {
  const dir = sortDir === 'ASC' ? 'asc' : 'desc';
  switch (sortKey) {
    case 'cited_by_count':
    case 'citation_count':
    case 'citations':
      return VENUE_WORK_ORDERS[`citations_${dir}`];
    case 'references_count':
    case 'reference_count':
      return VENUE_WORK_ORDERS[`references_${dir}`];
    case 'publication_year':
    case 'year':
      return VENUE_WORK_ORDERS[`year_${dir}`];
    default:
      return VENUE_WORK_ORDERS.year_desc;
  }
};

const toInt = (value, fallback = 0) => {
  if (value === null || value === undefined) return fallback;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const toNullableInt = (value) => {
  if (value === null || value === undefined) return null;
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
};

const toNullableFloat = (value) => {
  if (value === null || value === undefined) return null;
  const parsed = parseFloat(value);
  return Number.isNaN(parsed) ? null : parsed;
};

const toNullableBoolean = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  return Number(value) === 1;
};

const BASE_SORT_FIELDS = {
  id: 'v.id',
  name: 'v.name',
  type: 'v.type',
  works_count: 'v.works_count',
  cited_by_count: 'v.cited_by_count',
  impact_factor: 'v.impact_factor',
  citescore: 'v.citescore',
  sjr: 'v.sjr',
  snip: 'v.snip',
  h_index: 'v.h_index',
  i10_index: 'v.i10_index',
  two_yr_mean_citedness: 'v.`2yr_mean_citedness`',
  overton: 'v.overton',
  female_share: 'v.female_share',
  score: 'v.total_score',
  ranking: 'v.total_score',
  coverage_start_year: 'v.coverage_start_year',
  coverage_end_year: 'v.coverage_end_year',
  oldest: 'v.coverage_start_year',
  newest: 'v.coverage_end_year',
  created_at: 'v.created_at',
  updated_at: 'v.updated_at'
};

const NULLABLE_SORT_KEYS = new Set([
  'impact_factor', 'citescore', 'sjr', 'snip', 'h_index', 'i10_index',
  'two_yr_mean_citedness', 'overton', 'female_share',
  'coverage_start_year', 'coverage_end_year', 'oldest', 'newest'
]);

const INDEXED_SORT_DIRECTIONS = {
  score: 'DESC',
  ranking: 'DESC',
  cited_by_count: 'DESC',
  coverage_end_year: 'DESC',
  newest: 'DESC',
  coverage_start_year: 'ASC',
  oldest: 'ASC'
};

const DESC_BY_DEFAULT = new Set(['score', 'ranking', 'impact_factor', 'citescore', 'sjr', 'snip', 'works_count', 'cited_by_count', 'h_index', 'i10_index', 'two_yr_mean_citedness', 'overton', 'female_share', 'coverage_end_year', 'newest', 'created_at', 'updated_at']);
const ASC_BY_DEFAULT = new Set(['coverage_start_year', 'oldest']);

const resolveVenueListOrder = (sortBy, sortOrder) => {
  const requested = typeof sortBy === 'string' && sortBy.trim() ? sortBy.trim().toLowerCase() : null;
  const by = requested && BASE_SORT_FIELDS[requested] ? requested : 'score';
  const field = BASE_SORT_FIELDS[by];
  const requestedOrder = typeof sortOrder === 'string' ? sortOrder.trim().toUpperCase() : '';
  const order = requestedOrder === 'ASC' || requestedOrder === 'DESC'
    ? requestedOrder
    : (ASC_BY_DEFAULT.has(by) ? 'ASC' : (DESC_BY_DEFAULT.has(by) ? 'DESC' : 'ASC'));

  const indexDirection = INDEXED_SORT_DIRECTIONS[by];
  const tiebreakSql = indexDirection && indexDirection !== order ? VENUE_LIST_MIRRORED_TIEBREAK : VENUE_LIST_TIEBREAK;

  if (by === 'id') return { by, order, orderSql: `v.id ${order}`, tiebreakSql, nullsLastField: null };
  if (by === 'score' || by === 'ranking') return { by, order, orderSql: tiebreakSql, tiebreakSql, nullsLastField: null };
  if (by === 'name') {
    return { by, order, orderSql: `(v.name IS NULL OR v.name = ''), v.name ${order}, ${tiebreakSql}`, tiebreakSql, nullsLastField: null };
  }
  return {
    by,
    order,
    orderSql: `${field} ${order}, ${tiebreakSql}`,
    tiebreakSql,
    nullsLastField: NULLABLE_SORT_KEYS.has(by) && order === 'ASC' ? field : null
  };
};

const VENUE_QUARTILES = ['Q1', 'Q2', 'Q3', 'Q4'];
const VENUE_VALIDATION_STATUSES = ['PENDING', 'VALIDATED', 'NOT_FOUND', 'FAILED'];

const toBooleanFilter = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'no'].includes(normalized)) return false;
  return null;
};

const toNumericFilter = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const toIntegerFilter = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const toEnumFilter = (value, allowed) => {
  if (value === undefined || value === null || value === '') return null;
  const normalized = String(value).trim().toUpperCase();
  return allowed.includes(normalized) ? normalized : null;
};

const SUMMARY_FETCH_LENGTH = 1200;

const buildBaseSelect = (summaryExpr) => `
  v.id AS id,
  v.name,
  v.abbreviated_name,
  ${summaryExpr},
  CHAR_LENGTH(v.summary) AS summary_length,
  v.type,
  v.aggregation_type,
  v.open_access,
  v.country_code,
  v.lang,
  v.homepage_url,
  v.issn,
  v.eissn,
  v.isbn13,
  v.scopus_id,
  v.wikidata_id,
  v.openalex_id,
  v.scielo_id,
  v.mag_id,
  v.openlibrary_work,
  v.mohrsiebeck_category_id,
  v.coverage_start_year,
  v.coverage_end_year,
  v.first_publish_year,
  v.works_count,
  v.cited_by_count,
  v.impact_factor,
  v.citescore,
  v.sjr,
  v.sjr_best_quartile,
  v.snip,
  v.h_index,
  v.i10_index,
  v.\`2yr_mean_citedness\` AS two_yr_mean_citedness,
  v.overton,
  v.female_share,
  v.is_in_doaj,
  v.is_in_scielo,
  v.is_indexed_in_scopus,
  v.is_oa_diamond,
  v.validation_status,
  v.total_score,
  v.subject_score,
  v.oa_score,
  v.impact_score,
  v.llm_score,
  v.llm_relevance,
  v.llm_justification,
  v.last_validated_at,
  v.created_at,
  v.updated_at,
  pub.id AS publisher_org_id,
  pub.name AS publisher_org_name,
  pub.type AS publisher_org_type,
  pub.country_code AS publisher_org_country,
  pub.url AS publisher_org_url,
  pub.ror_id AS publisher_org_ror_id,
  pub.grid_id AS publisher_org_grid_id,
  pub.wikidata_id AS publisher_org_wikidata_id,
  pub.openalex_id AS publisher_org_openalex_id
`;

const BASE_SELECT_DETAIL = buildBaseSelect('v.summary AS summary');
const BASE_SELECT_LIST = buildBaseSelect(`LEFT(v.summary, ${SUMMARY_FETCH_LENGTH}) AS summary`);

const BASE_FROM = `
  FROM venues v
  LEFT JOIN organizations pub ON pub.id = v.publisher_id
`;

const buildScoreBreakdown = (row) => ({
  total: toNullableFloat(row.total_score),
  subject: toNullableFloat(row.subject_score),
  oa: toNullableFloat(row.oa_score),
  impact: toNullableFloat(row.impact_score),
  llm: toNullableFloat(row.llm_score),
  llm_relevance: row.llm_relevance ?? null,
  llm_justification: row.llm_justification ?? null
});

const mapVenueRow = (row) => {
  if (!row) return null;
  return {
    id: toInt(row.id, null),
    name: row.name || null,
    abbreviated_name: row.abbreviated_name || null,
    summary: row.summary || null,
    summary_length: toNullableInt(row.summary_length),
    type: row.type || null,
    aggregation_type: row.aggregation_type || null,
    open_access: toNullableBoolean(row.open_access),
    country_code: row.country_code || null,
    language: row.lang || null,
    homepage_url: row.homepage_url || null,
    issn: row.issn || null,
    eissn: row.eissn || null,
    isbn13: row.isbn13 || null,
    scopus_id: row.scopus_id || null,
    wikidata_id: row.wikidata_id || null,
    openalex_id: row.openalex_id || null,
    scielo_id: row.scielo_id || null,
    mag_id: row.mag_id || null,
    openlibrary_work: row.openlibrary_work || null,
    mohrsiebeck_category_id: toNullableInt(row.mohrsiebeck_category_id),
    coverage_start_year: toNullableInt(row.coverage_start_year),
    coverage_end_year: toNullableInt(row.coverage_end_year),
    first_publish_year: toNullableInt(row.first_publish_year),
    works_count: toInt(row.works_count, 0),
    cited_by_count: toInt(row.cited_by_count, 0),
    impact_factor: toNullableFloat(row.impact_factor),
    citescore: toNullableFloat(row.citescore),
    sjr: toNullableFloat(row.sjr),
    sjr_best_quartile: row.sjr_best_quartile || null,
    snip: toNullableFloat(row.snip),
    h_index: toNullableInt(row.h_index),
    i10_index: toNullableInt(row.i10_index),
    two_yr_mean_citedness: toNullableFloat(row.two_yr_mean_citedness),
    overton: toNullableInt(row.overton),
    female_share: toNullableFloat(row.female_share),
    is_in_doaj: toNullableBoolean(row.is_in_doaj),
    is_in_scielo: toNullableBoolean(row.is_in_scielo),
    is_indexed_in_scopus: toNullableBoolean(row.is_indexed_in_scopus),
    is_oa_diamond: toNullableBoolean(row.is_oa_diamond),
    validation_status: row.validation_status || null,
    global_ranking_score: toNullableFloat(row.total_score),
    score_breakdown: buildScoreBreakdown(row),
    llm_relevance: row.llm_relevance ?? null,
    llm_justification: row.llm_justification ?? null,
    summary_updated_at: row.updated_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    last_validated_at: row.last_validated_at || null,
    publisher: (row.publisher_org_id || row.publisher_org_name) ? {
      id: row.publisher_org_id ?? null,
      name: row.publisher_org_name || null,
      type: row.publisher_org_type || null,
      country_code: row.publisher_org_country || null,
      url: row.publisher_org_url || null,
      ror_id: row.publisher_org_ror_id || null,
      grid_id: row.publisher_org_grid_id || null,
      wikidata_id: row.publisher_org_wikidata_id || null,
      openalex_id: row.publisher_org_openalex_id || null
    } : null,
    subjects: [],
    top_publications: []
  };
};

class VenuesService {
  async _selectVenuePage(where, replacements, order, limit, offset) {
    const startedAt = Date.now();
    const remainingMs = () => Math.max(VENUE_STATEMENT_FLOOR_MS, VENUE_PAGE_BUDGET_MS - (Date.now() - startedAt));
    const selectIds = async (conditions, orderSql, lim, off) => {
      const rows = await sequelize.query(withTimeout(`
        SELECT v.id
        FROM venues v
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${orderSql}
        LIMIT :lim OFFSET :off
      `, remainingMs()), {
        replacements: { ...replacements, lim, off },
        type: sequelize.QueryTypes.SELECT
      });
      return rows.map((row) => row.id);
    };

    if (!order.nullsLastField) {
      return selectIds(where, order.orderSql, limit, offset);
    }

    const keyedConditions = [...where, `${order.nullsLastField} IS NOT NULL`];
    const keyed = await selectIds(keyedConditions, order.orderSql, limit, offset);
    if (keyed.length === limit) return keyed;

    let tailOffset = 0;
    if (keyed.length === 0) {
      const [row] = await sequelize.query(withTimeout(
        `SELECT COUNT(*) AS total FROM venues v WHERE ${keyedConditions.join(' AND ')}`,
        remainingMs()
      ), {
        replacements,
        type: sequelize.QueryTypes.SELECT
      });
      tailOffset = Math.max(0, offset - toInt(row?.total, 0));
    }
    const tail = await selectIds(
      [...where, `${order.nullsLastField} IS NULL`],
      order.tiebreakSql,
      limit - keyed.length,
      tailOffset
    );
    return [...keyed, ...tail];
  }

  async _countVenues(where, replacements) {
    const sql = `SELECT COUNT(*) AS total FROM venues v WHERE ${where.join(' AND ')}`;
    return cacheService.rememberCount('venues:count:v1', sql, replacements, async () => {
      try {
        const [row] = await sequelize.query(withTimeout(sql, VENUE_COUNT_BUDGET_MS), {
          replacements,
          type: sequelize.QueryTypes.SELECT
        });
        return { total: toInt(row?.total, 0), exact: true };
      } catch (error) {
        if (!isStatementTimeout(error)) throw error;
        logger.warn('Venues count exceeded its budget; serving the corpus estimate', { budget_ms: VENUE_COUNT_BUDGET_MS });
        return { total: estimatedVenuesTotal(), exact: false };
      }
    });
  }

  async _loadVenueRows(venueIds = [], select = BASE_SELECT_DETAIL) {
    const uniqueIds = Array.from(new Set((venueIds || []).filter(Boolean)));
    if (uniqueIds.length === 0) return [];
    const sql = `
      SELECT ${select}
      ${BASE_FROM}
      WHERE v.id IN (:venueIds)
    `;
    return sequelize.query(withTimeout(sql), {
      replacements: { venueIds: uniqueIds },
      type: sequelize.QueryTypes.SELECT
    });
  }

  async _loadVenuesByIds(venueIds = []) {
    const rows = await this._loadVenueRows(venueIds);
    const map = new Map();
    for (const row of rows) {
      const mapped = mapVenueRow(row);
      if (mapped && mapped.id != null) {
        map.set(mapped.id, mapped);
      }
    }
    return map;
  }

  async _loadTopSubjects(venueIds = [], limit = 10) {
    const map = new Map();
    const uniqueIds = Array.from(new Set((venueIds || []).filter(Boolean)));
    if (uniqueIds.length === 0) return map;
    const rows = await sequelize.query(withTimeout(`
      SELECT
        vs.venue_id,
        s.id AS subject_id,
        s.term,
        s.vocabulary,
        s.lang,
        vs.score
      FROM venue_subjects vs
      INNER JOIN subjects s ON s.id = vs.subject_id
      WHERE vs.venue_id IN (:venueIds)
      ORDER BY vs.venue_id, vs.score DESC, s.term ASC
    `), {
      replacements: { venueIds: uniqueIds },
      type: sequelize.QueryTypes.SELECT
    });
    for (const row of rows) {
      const bucket = map.get(row.venue_id) || [];
      if (bucket.length >= limit) continue;
      bucket.push({
        subject_id: toNullableInt(row.subject_id),
        term: row.term || null,
        score: toNullableFloat(row.score),
        vocabulary: row.vocabulary || null,
        lang: row.lang || null
      });
      map.set(row.venue_id, bucket);
    }
    return map;
  }

  async _loadVenueWorkRows(venueId, {
    conditions = [],
    replacements = {},
    orderSql = VENUE_WORK_ORDERS.year_desc,
    limit = 10,
    offset = 0,
    withAuthors = true
  } = {}) {
    if (!venueId) return [];
    const where = ['p.venue_id = :venueId', ...conditions].join(' AND ');
    const baseReplacements = { ...replacements, venueId };

    const pageRows = await sequelize.query(withTimeout(`
      SELECT p.work_id, COUNT(*) AS venue_publications_count
      FROM publications p
      WHERE ${where}
      GROUP BY p.work_id
      ORDER BY ${orderSql}
      LIMIT :lim OFFSET :off
    `), {
      replacements: { ...baseReplacements, lim: limit, off: offset },
      type: sequelize.QueryTypes.SELECT
    });

    const workIds = pageRows.map((row) => row.work_id).filter(Boolean);
    if (workIds.length === 0) return [];

    const [publicationRows, workRows, authorRows, authorCounts] = await Promise.all([
      sequelize.query(withTimeout(`
        SELECT
          p.id AS publication_id,
          p.work_id,
          p.type,
          p.year,
          p.volume,
          p.issue,
          p.pages,
          p.doi,
          p.open_access,
          p.peer_reviewed,
          p.publication_date
        FROM publications p
        WHERE ${where} AND p.work_id IN (:workIds)
        ORDER BY p.work_id, ${primaryPublicationOrder('p')}
      `), {
        replacements: { ...baseReplacements, workIds },
        type: sequelize.QueryTypes.SELECT
      }),
      sequelize.query(withTimeout(`
        SELECT w.id, w.title, w.subtitle, w.abstract, w.language, w.citation_count, w.reference_count
        FROM works w
        WHERE w.id IN (:workIds)
      `), {
        replacements: { workIds },
        type: sequelize.QueryTypes.SELECT
      }),
      withAuthors ? sequelize.query(withTimeout(`
        SELECT ranked.work_id, ${publicPersonValueSql('pr', 'ranked.person_id')} AS person_id,
          ranked.role, ranked.position, ranked.is_corresponding,
          COALESCE(
            pr.preferred_name,
            TRIM(CONCAT(COALESCE(pr.given_names, ''), ' ', COALESCE(pr.family_name, '')))
          ) AS name
        FROM (
          SELECT a.work_id, a.person_id, a.role, a.position, a.is_corresponding,
            ROW_NUMBER() OVER (
              PARTITION BY a.work_id
              ORDER BY ${authorshipRoleOrderSql('a')}, a.position, a.person_id
            ) AS author_rank
          FROM authorships a
          WHERE a.work_id IN (:workIds)
        ) ranked
        LEFT JOIN persons pr ON pr.id = ranked.person_id
        WHERE ranked.author_rank <= :authorCap
        ORDER BY ranked.work_id, ranked.author_rank
      `), {
        replacements: { workIds, authorCap: VENUE_WORK_AUTHOR_CAP },
        type: sequelize.QueryTypes.SELECT
      }) : Promise.resolve([]),
      withAuthors ? hydrateAuthorCountsByWork(workIds) : Promise.resolve(new Map())
    ]);

    const representativeByWork = new Map();
    for (const row of publicationRows) {
      if (!representativeByWork.has(row.work_id)) representativeByWork.set(row.work_id, row);
    }
    const workById = new Map(workRows.map((row) => [row.id, row]));
    const authorsByWork = new Map();
    for (const row of authorRows) {
      const bucket = authorsByWork.get(row.work_id) || [];
      bucket.push({
        person_id: row.person_id ?? null,
        name: (row.name || '').trim() || 'Unknown Author',
        role: normalizeType(row.role) || 'AUTHOR',
        position: toInt(row.position, 0),
        is_corresponding: toNullableBoolean(row.is_corresponding)
      });
      authorsByWork.set(row.work_id, bucket);
    }

    return pageRows
      .filter((row) => workById.has(row.work_id) && representativeByWork.has(row.work_id))
      .map((row) => {
        const work = workById.get(row.work_id);
        const publication = representativeByWork.get(row.work_id);
        const authors = sortContributors(authorsByWork.get(row.work_id) || []);
        return {
          work_id: toInt(row.work_id, null),
          publication_id: toNullableInt(publication.publication_id),
          venue_publications_count: toInt(row.venue_publications_count, 1),
          type: publication.type || null,
          year: toNullableInt(publication.year),
          volume: publication.volume ?? null,
          issue: publication.issue ?? null,
          pages: publication.pages ?? null,
          doi: publication.doi ?? null,
          open_access: toNullableBoolean(publication.open_access),
          peer_reviewed: toNullableBoolean(publication.peer_reviewed),
          publication_date: publication.publication_date ?? null,
          title: work.title ?? null,
          subtitle: work.subtitle ?? null,
          abstract: work.abstract ?? null,
          language: work.language ?? null,
          cited_by_count: toInt(work.citation_count, 0),
          references_count: toInt(work.reference_count, 0),
          author_count: authorCounts.has(row.work_id)
            ? authorCounts.get(row.work_id)
            : countDistinctContributors(authors),
          authors
        };
      });
  }

  async _loadPublicationStats(venueId) {
    if (!venueId) return null;
    const [row] = await sequelize.query(withTimeout(`
      SELECT
        COUNT(DISTINCT p.work_id) AS works_count,
        COUNT(*) AS publications_count,
        COUNT(DISTINCT CASE WHEN p.open_access = 1 THEN p.work_id END) AS oa_works_count,
        MIN(p.year) AS first_year,
        MAX(p.year) AS latest_year
      FROM publications p
      WHERE p.venue_id = :venueId
    `), {
      replacements: { venueId },
      type: sequelize.QueryTypes.SELECT
    });
    return {
      works_count: toInt(row?.works_count, 0),
      publications_count: toInt(row?.publications_count, 0),
      oa_works_count: toInt(row?.oa_works_count, 0),
      first_year: toNullableInt(row?.first_year),
      latest_year: toNullableInt(row?.latest_year)
    };
  }

  async _loadTopPublications(venueId, limit = 10) {
    if (!venueId) return [];
    const rows = await this._loadVenueWorkRows(venueId, {
      orderSql: VENUE_WORK_ORDERS.citations_desc,
      limit,
      withAuthors: false
    });
    return rows.map((row) => ({
      publication_id: row.publication_id,
      work_id: row.work_id,
      title: row.title,
      publication_year: row.year,
      doi: row.doi,
      open_access: row.open_access,
      citation_count: row.cited_by_count,
      venue_publications_count: row.venue_publications_count
    }));
  }

  async _loadYearlyStats(venueIds = []) {
    const uniqueIds = Array.from(new Set((venueIds || []).filter(Boolean)));
    if (uniqueIds.length === 0) return new Map();

    const sql = `
      SELECT
        per_work.venue_id,
        per_work.year,
        COUNT(*) AS works_count,
        SUM(per_work.publications_count) AS publications_count,
        SUM(per_work.is_open_access) AS oa_works_count,
        SUM(per_work.citation_count) AS cited_by_count
      FROM (
        SELECT
          p.venue_id,
          p.year,
          p.work_id,
          COUNT(*) AS publications_count,
          MAX(CASE WHEN p.open_access = 1 THEN 1 ELSE 0 END) AS is_open_access,
          MAX(p.citation_count) AS citation_count
        FROM publications p
        WHERE p.venue_id IN (:venueIds) AND p.year IS NOT NULL
        GROUP BY p.venue_id, p.year, p.work_id
      ) per_work
      GROUP BY per_work.venue_id, per_work.year
      ORDER BY per_work.venue_id, per_work.year DESC
    `;

    const rows = await sequelize.query(withTimeout(sql), {
      replacements: { venueIds: uniqueIds },
      type: sequelize.QueryTypes.SELECT
    });

    const map = new Map();
    for (const row of rows) {
      const list = map.get(row.venue_id) || [];
      list.push({
        year: toInt(row.year, null),
        works_count: toInt(row.works_count, 0),
        publications_count: toInt(row.publications_count, 0),
        oa_works_count: toInt(row.oa_works_count, 0),
        cited_by_count: toInt(row.cited_by_count, 0)
      });
      map.set(row.venue_id, list);
    }
    return map;
  }

  async _loadTopAuthors(venueId, limit = 10) {
    if (!venueId) return [];

    const sql = `
      SELECT
        ranked.person_id,
        ranked.works_count,
        ranked.best_position,
        ranked.is_corresponding,
        COALESCE(
          pr.preferred_name,
          TRIM(CONCAT(COALESCE(pr.given_names, ''), ' ', COALESCE(pr.family_name, '')))
        ) AS name
      FROM (
        SELECT
          a.person_id,
          COUNT(DISTINCT a.work_id) AS works_count,
          ${BEST_AUTHOR_POSITION} AS best_position,
          MAX(CASE WHEN a.is_corresponding = 1 THEN 1 ELSE 0 END) AS is_corresponding
        FROM publications p
        INNER JOIN authorships a ON a.work_id = p.work_id
        WHERE p.venue_id = :venueId
          AND ${excludeHiddenPersonSql('a.person_id')}
        GROUP BY a.person_id
        ORDER BY works_count DESC, ${BEST_AUTHOR_POSITION} IS NULL, best_position ASC, a.person_id ASC
        LIMIT :lim
      ) ranked
      LEFT JOIN persons pr ON pr.id = ranked.person_id
      ORDER BY ranked.works_count DESC, ranked.best_position IS NULL, ranked.best_position ASC, ranked.person_id ASC
    `;

    const rows = await sequelize.query(withTimeout(sql), {
      replacements: { venueId, lim: limit },
      type: sequelize.QueryTypes.SELECT
    });

    return rows.map((row) => ({
      person_id: row.person_id ?? null,
      name: (row.name || '').trim() || null,
      works_count: toInt(row.works_count, 0),
      best_position: toNullableInt(row.best_position),
      is_corresponding: toNullableBoolean(row.is_corresponding)
    }));
  }

  async _loadRecentWorks(venueId, limit = 10) {
    const rows = await this._loadVenueWorkRows(venueId, {
      orderSql: VENUE_WORK_ORDERS.year_desc,
      limit
    });
    return rows.map((row) => ({ ...row, id: row.work_id }));
  }

  async searchVenues(query, options = {}) {
    const pagination = normalizePagination(options);
    const currentPage = Math.max(1, parseInt(pagination.page, 10) || 1);
    const currentLimit = Math.min(Math.max(1, parseInt(pagination.limit, 10) || 20), 100);
    const currentOffset = Math.max(0, parseInt(pagination.offset, 10) || 0);
    const type = options.type;

    const cacheKey = `venues:search:v11:${query}:${JSON.stringify({ currentPage, currentLimit, currentOffset, type })}`;
    const cached = await cacheService.get(cacheKey);
    if (cached) {
      logger.info(`Venues search "${query}" retrieved from cache`);
      return cached;
    }

    const result = await this._searchVenuesMariaDB(query, { page: currentPage, limit: currentLimit, offset: currentOffset, type });

    if (cacheService.isCacheableResult(result.meta)) {
      await cacheService.set(cacheKey, result, listPageTtl(result.meta, 3600));
    }
    return result;
  }

  async _searchVenuesMariaDB(query, { page, limit, offset, type }) {
    const result = await this._getVenuesMariaDB({ page, limit, offset, search: query, type });
    const meta = { source: 'venues', query };
    if (type) meta.filters = { type };
    for (const key of ['pagination_total_exact', 'page_degraded', 'note']) {
      if (result.meta?.[key] !== undefined) meta[key] = result.meta[key];
    }
    return {
      data: result.data,
      pagination: result.pagination,
      meta
    };
  }

  async getVenues(options = {}) {
    const pagination = normalizePagination(options);
    const minId = toNullableInt(options.min_id);
    const normalizedOptions = {
      ...options,
      ...pagination,
      min_id: Number.isInteger(minId) && minId > 0 ? minId : undefined
    };

    const cacheKey = `venues:list:v13:${JSON.stringify(normalizedOptions)}`;
    const cached = await cacheService.get(cacheKey);
    if (cached) {
      logger.info('Venues list retrieved from cache');
      return cached;
    }

    const result = await this._getVenuesMariaDB(normalizedOptions);
    if (cacheService.isCacheableResult(result.meta)) {
      await cacheService.set(cacheKey, result, listPageTtl(result.meta, 7200));
    }
    return result;
  }

  async _getVenuesMariaDB(options) {
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(options.limit, 10) || 20), 100);
    const offset = Math.max(0, parseInt(options.offset, 10) || 0);
    const {
      type,
      search,
      sortBy,
      sortOrder,
      min_id,
      coverage_from,
      coverage_to,
      coverage_start_from,
      coverage_start_to,
      coverage_end_from,
      coverage_end_to,
      active_in_year
    } = options;

    const searchTerm = typeof search === 'string' ? search.trim() : '';
    const country = typeof options.country === 'string' && options.country.trim()
      ? options.country.trim().toUpperCase()
      : null;
    const language = typeof options.language === 'string' && options.language.trim()
      ? options.language.trim().toLowerCase()
      : null;
    const aggregationType = typeof options.aggregation_type === 'string' && options.aggregation_type.trim()
      ? options.aggregation_type.trim()
      : null;
    const publisherId = toIntegerFilter(options.publisher_id);
    const quartile = toEnumFilter(options.sjr_best_quartile, VENUE_QUARTILES);
    const validationStatus = toEnumFilter(options.validation_status, VENUE_VALIDATION_STATUSES);
    const openAccess = toBooleanFilter(options.open_access);
    const inDoaj = toBooleanFilter(options.is_in_doaj);
    const inScielo = toBooleanFilter(options.is_in_scielo);
    const inScopus = toBooleanFilter(options.is_indexed_in_scopus);
    const oaDiamond = toBooleanFilter(options.is_oa_diamond);
    const hasIssn = toBooleanFilter(options.has_issn);
    const hasIsbn13 = toBooleanFilter(options.has_isbn13);
    const hasSummary = toBooleanFilter(options.has_summary);
    const worksMin = toIntegerFilter(options.works_min);
    const worksMax = toIntegerFilter(options.works_max);
    const citedByMin = toIntegerFilter(options.cited_by_min);
    const citedByMax = toIntegerFilter(options.cited_by_max);
    const impactFactorMin = toNumericFilter(options.impact_factor_min);
    const impactFactorMax = toNumericFilter(options.impact_factor_max);
    const hIndexMin = toIntegerFilter(options.h_index_min);
    const scoreMin = toNumericFilter(options.score_min);

    const toYear = (value) => {
      if (value === undefined || value === null || value === '') return null;
      const parsed = parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 0) return null;
      return parsed;
    };

    const coverageFrom = toYear(coverage_from);
    const coverageTo = toYear(coverage_to);
    const coverageStartFrom = toYear(coverage_start_from);
    const coverageStartTo = toYear(coverage_start_to);
    const coverageEndFrom = toYear(coverage_end_from);
    const coverageEndTo = toYear(coverage_end_to);
    const activeInYear = toYear(active_in_year);

    const where = [VENUE_ACTIVE_CONDITION];
    const replacements = {};

    if (Number.isInteger(min_id) && min_id > 0) {
      where.push('v.id >= :minId');
      replacements.minId = min_id;
    }

    if (type) {
      where.push('v.type = :type');
      replacements.type = type;
    }

    if (searchTerm) {
      where.push(`(v.name LIKE :term OR v.abbreviated_name LIKE :term OR v.issn LIKE :term OR v.eissn LIKE :term
        OR v.publisher_id IN (
          SELECT o.id FROM organizations o
          WHERE o.id IN (SELECT vp.publisher_id FROM venues vp) AND o.name LIKE :term
        ))`);
      replacements.term = likeContains(searchTerm);
    }

    if (coverageFrom !== null) {
      where.push('v.coverage_start_year >= :coverageFrom');
      replacements.coverageFrom = coverageFrom;
    }
    if (coverageTo !== null) {
      where.push('v.coverage_end_year <= :coverageTo');
      replacements.coverageTo = coverageTo;
    }
    if (coverageStartFrom !== null) {
      where.push('v.coverage_start_year >= :coverageStartFrom');
      replacements.coverageStartFrom = coverageStartFrom;
    }
    if (coverageStartTo !== null) {
      where.push('v.coverage_start_year <= :coverageStartTo');
      replacements.coverageStartTo = coverageStartTo;
    }
    if (coverageEndFrom !== null) {
      where.push('v.coverage_end_year >= :coverageEndFrom');
      replacements.coverageEndFrom = coverageEndFrom;
    }
    if (coverageEndTo !== null) {
      where.push('v.coverage_end_year <= :coverageEndTo');
      replacements.coverageEndTo = coverageEndTo;
    }
    if (activeInYear !== null) {
      where.push('v.coverage_start_year <= :activeInYear AND v.coverage_end_year >= :activeInYear');
      replacements.activeInYear = activeInYear;
    }

    if (country) {
      where.push('v.country_code = :country');
      replacements.country = country;
    }
    if (language) {
      where.push('v.lang = :language');
      replacements.language = language;
    }
    if (aggregationType) {
      where.push('v.aggregation_type = :aggregationType');
      replacements.aggregationType = aggregationType;
    }
    if (publisherId !== null) {
      where.push('v.publisher_id = :publisherId');
      replacements.publisherId = publisherId;
    }
    if (quartile) {
      where.push('v.sjr_best_quartile = :quartile');
      replacements.quartile = quartile;
    }
    if (validationStatus) {
      where.push('v.validation_status = :validationStatus');
      replacements.validationStatus = validationStatus;
    }
    if (openAccess !== null) {
      where.push('v.open_access = :openAccess');
      replacements.openAccess = openAccess ? 1 : 0;
    }
    if (inDoaj !== null) {
      where.push('v.is_in_doaj = :inDoaj');
      replacements.inDoaj = inDoaj ? 1 : 0;
    }
    if (inScielo !== null) {
      where.push('v.is_in_scielo = :inScielo');
      replacements.inScielo = inScielo ? 1 : 0;
    }
    if (inScopus !== null) {
      where.push('v.is_indexed_in_scopus = :inScopus');
      replacements.inScopus = inScopus ? 1 : 0;
    }
    if (oaDiamond !== null) {
      where.push(oaDiamond ? 'v.is_oa_diamond = 1' : '(v.is_oa_diamond = 0 OR v.is_oa_diamond IS NULL)');
    }
    if (hasIssn !== null) {
      where.push(hasIssn ? '(v.issn IS NOT NULL OR v.eissn IS NOT NULL)' : '(v.issn IS NULL AND v.eissn IS NULL)');
    }
    if (hasIsbn13 !== null) {
      where.push(hasIsbn13 ? 'v.isbn13 IS NOT NULL' : 'v.isbn13 IS NULL');
    }
    if (hasSummary !== null) {
      where.push(hasSummary ? "(v.summary IS NOT NULL AND v.summary <> '')" : "(v.summary IS NULL OR v.summary = '')");
    }
    if (worksMin !== null) {
      where.push('v.works_count >= :worksMin');
      replacements.worksMin = worksMin;
    }
    if (worksMax !== null) {
      where.push('v.works_count <= :worksMax');
      replacements.worksMax = worksMax;
    }
    if (citedByMin !== null) {
      where.push('v.cited_by_count >= :citedByMin');
      replacements.citedByMin = citedByMin;
    }
    if (citedByMax !== null) {
      where.push('v.cited_by_count <= :citedByMax');
      replacements.citedByMax = citedByMax;
    }
    if (impactFactorMin !== null) {
      where.push('v.impact_factor >= :impactFactorMin');
      replacements.impactFactorMin = impactFactorMin;
    }
    if (impactFactorMax !== null) {
      where.push('v.impact_factor <= :impactFactorMax');
      replacements.impactFactorMax = impactFactorMax;
    }
    if (hIndexMin !== null) {
      where.push('v.h_index >= :hIndexMin');
      replacements.hIndexMin = hIndexMin;
    }
    if (scoreMin !== null) {
      where.push('v.total_score >= :scoreMin');
      replacements.scoreMin = scoreMin;
    }

    const order = resolveVenueListOrder(sortBy, sortOrder);
    const [pageOutcome, count] = await Promise.all([
      this._selectVenuePage(where, replacements, order, limit, offset).then(
        (ids) => ({ ids, degraded: false }),
        (error) => {
          if (!isStatementTimeout(error)) throw error;
          logger.warn('Venues page exceeded its budget; serving a degraded empty page', { sort: order.by, offset, limit });
          return { ids: [], degraded: true };
        }
      ),
      this._countVenues(where, replacements)
    ]);

    const venueIds = pageOutcome.ids.filter(Boolean);
    const [rows, subjectsMap] = await Promise.all([
      this._loadVenueRows(venueIds, BASE_SELECT_LIST),
      this._loadTopSubjects(venueIds, 5)
    ]);
    const rowsById = new Map(rows.map((row) => [row.id, row]));

    const venues = venueIds
      .map((id) => mapVenueRow(rowsById.get(id)))
      .filter(Boolean)
      .map((venue) => {
        venue.subjects = subjectsMap.get(venue.id) || [];
        return formatVenueListItem(venue);
      });

    const total = count.total;
    const meta = {
      source: 'venues',
      sort: {
        by: order.by,
        order: order.order
      },
      pagination_total_exact: count.exact && !pageOutcome.degraded
    };
    if (pageOutcome.degraded) {
      meta.page_degraded = true;
      meta.note = 'This page exceeded its time budget and was not served; narrow the filters, use the default sort or request a shallower page';
    }

    const filters = {};
    if (type) filters.type = type;
    if (searchTerm) filters.search = searchTerm;
    if (Number.isInteger(min_id) && min_id > 0) filters.min_id = min_id;
    if (country) filters.country = country;
    if (language) filters.language = language;
    if (aggregationType) filters.aggregation_type = aggregationType;
    if (publisherId !== null) filters.publisher_id = publisherId;
    if (quartile) filters.sjr_best_quartile = quartile;
    if (validationStatus) filters.validation_status = validationStatus;
    if (openAccess !== null) filters.open_access = openAccess;
    if (inDoaj !== null) filters.is_in_doaj = inDoaj;
    if (inScielo !== null) filters.is_in_scielo = inScielo;
    if (inScopus !== null) filters.is_indexed_in_scopus = inScopus;
    if (oaDiamond !== null) filters.is_oa_diamond = oaDiamond;
    if (hasIssn !== null) filters.has_issn = hasIssn;
    if (hasIsbn13 !== null) filters.has_isbn13 = hasIsbn13;
    if (hasSummary !== null) filters.has_summary = hasSummary;
    if (worksMin !== null) filters.works_min = worksMin;
    if (worksMax !== null) filters.works_max = worksMax;
    if (citedByMin !== null) filters.cited_by_min = citedByMin;
    if (citedByMax !== null) filters.cited_by_max = citedByMax;
    if (impactFactorMin !== null) filters.impact_factor_min = impactFactorMin;
    if (impactFactorMax !== null) filters.impact_factor_max = impactFactorMax;
    if (hIndexMin !== null) filters.h_index_min = hIndexMin;
    if (scoreMin !== null) filters.score_min = scoreMin;
    if (coverageFrom !== null) filters.coverage_from = coverageFrom;
    if (coverageTo !== null) filters.coverage_to = coverageTo;
    if (coverageStartFrom !== null) filters.coverage_start_from = coverageStartFrom;
    if (coverageStartTo !== null) filters.coverage_start_to = coverageStartTo;
    if (coverageEndFrom !== null) filters.coverage_end_from = coverageEndFrom;
    if (coverageEndTo !== null) filters.coverage_end_to = coverageEndTo;
    if (activeInYear !== null) filters.active_in_year = activeInYear;
    if (Object.keys(filters).length) meta.filters = filters;

    return {
      data: venues,
      pagination: createPagination(page, limit, total, offset),
      meta
    };
  }

  async getVenueById(id, options = {}) {
    const venueId = parseInt(id, 10);
    if (!Number.isInteger(venueId) || venueId <= 0) {
      return null;
    }

    const includeSubjects = options.includeSubjects !== false;
    const includeYearly = options.includeYearly !== false;
    const includeTopAuthors = options.includeTopAuthors !== false;
    const includeRecentWorks = options.includeRecentWorks !== false;

    const cacheKey = `venue:v13:${venueId}:${JSON.stringify({
      includeSubjects,
      includeYearly,
      includeTopAuthors,
      includeRecentWorks
    })}`;

    const cached = await cacheService.get(cacheKey);
    if (cached) {
      logger.info(`Venue ${venueId} retrieved from cache`);
      return cached;
    }

    const venueMap = await this._loadVenuesByIds([venueId]);
    const venue = venueMap.get(venueId);
    if (!venue) return null;

    const degradedBlocks = [];
    const guarded = (block, promise, fallback) => promise.catch((err) => {
      logger.warn(`Venue ${venueId} block ${block} failed: ${err.message}`);
      degradedBlocks.push(block);
      return fallback;
    });

    const [subjectsMap, yearlyMap, publicationStats, topAuthors, recentWorks, topPublications] = await Promise.all([
      includeSubjects
        ? guarded('subjects', this._loadTopSubjects([venueId], 10), new Map())
        : Promise.resolve(new Map()),
      guarded('yearly_stats', this._loadYearlyStats([venueId]), new Map()),
      guarded('publication_summary', this._loadPublicationStats(venueId), null),
      includeTopAuthors
        ? guarded('top_authors', this._loadTopAuthors(venueId, 10), [])
        : Promise.resolve([]),
      includeRecentWorks
        ? guarded('recent_works', this._loadRecentWorks(venueId), [])
        : Promise.resolve([]),
      guarded('top_publications', this._loadTopPublications(venueId, 10), [])
    ]);

    venue.subjects = subjectsMap.get(venueId) || [];
    venue.yearly_stats = yearlyMap.get(venueId) || [];
    venue.publication_stats = publicationStats;
    venue.top_authors = topAuthors;
    venue.top_publications = topPublications;

    const formatted = formatVenueDetails(venue, {
      includeSubjects,
      includeYearlyStats: includeYearly,
      includeTopAuthors,
      recentWorks: includeRecentWorks ? recentWorks : null
    });

    const response = { data: formatted };
    if (degradedBlocks.length) {
      response.meta = { degraded_blocks: degradedBlocks.sort() };
      return response;
    }
    await cacheService.set(cacheKey, response, 7200);
    logger.info(`Retrieved venue ${venueId} with enriched metrics`, {
      includeSubjects,
      includeYearly,
      includeTopAuthors
    });
    return response;
  }

  async getVenueWorks(venueId, options = {}) {
    const pagination = normalizePagination(options);
    const { page, limit, offset } = pagination;
    const { year = null } = options;

    const toNonNegativeInt = (value) => {
      if (value === undefined || value === null || value === '') return null;
      const parsed = parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 0) return null;
      return parsed;
    };

    const citedByMin = toNonNegativeInt(options.cited_by_min);
    const citedByMax = toNonNegativeInt(options.cited_by_max);
    const yearFrom = toNonNegativeInt(options.year_from);
    const yearTo = toNonNegativeInt(options.year_to);

    const sortKey = typeof options.sort_by === 'string' ? options.sort_by.trim().toLowerCase() : '';
    const sortDir = typeof options.sort_order === 'string' && options.sort_order.trim().toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    const orderSql = resolveVenueWorkOrder(sortKey, sortDir);

    const cacheKey = `venue:${venueId}:works:v6:${JSON.stringify({ page, limit, offset, year, citedByMin, citedByMax, yearFrom, yearTo, sortKey, sortDir })}`;

    const cached = await cacheService.get(cacheKey);
    if (cached) {
      logger.info(`Venue ${venueId} works retrieved from cache`);
      return cached;
    }

    const numericVenueId = parseInt(venueId, 10);
    const [venueExists] = await sequelize.query(
      'SELECT id FROM venues WHERE id = :venueId LIMIT 1',
      { replacements: { venueId: numericVenueId }, type: sequelize.QueryTypes.SELECT }
    );
    if (!venueExists) return null;

    const conditions = [];
    const replacements = {};
    if (year) {
      conditions.push('p.year = :year');
      replacements.year = parseInt(year, 10);
    }
    if (yearFrom !== null) {
      conditions.push('p.year >= :yearFrom');
      replacements.yearFrom = yearFrom;
    }
    if (yearTo !== null) {
      conditions.push('p.year <= :yearTo');
      replacements.yearTo = yearTo;
    }
    if (citedByMin !== null) {
      conditions.push('p.citation_count >= :citedByMin');
      replacements.citedByMin = citedByMin;
    }
    if (citedByMax !== null) {
      conditions.push('p.citation_count <= :citedByMax');
      replacements.citedByMax = citedByMax;
    }

    const countSql = `
      SELECT COUNT(DISTINCT p.work_id) AS total
      FROM publications p
      WHERE ${['p.venue_id = :venueId', ...conditions].join(' AND ')}
    `;

    const [rows, countRows] = await Promise.all([
      this._loadVenueWorkRows(numericVenueId, {
        conditions,
        replacements,
        orderSql,
        limit: parseInt(limit, 10),
        offset: parseInt(offset, 10)
      }),
      sequelize.query(withTimeout(countSql), {
        replacements: { ...replacements, venueId: numericVenueId },
        type: sequelize.QueryTypes.SELECT
      })
    ]);

    const data = rows.map((row) => ({
      id: row.work_id,
      publication_id: row.publication_id,
      venue_publications_count: row.venue_publications_count,
      title: row.title,
      subtitle: row.subtitle,
      abstract: row.abstract || null,
      type: row.type,
      language: row.language,
      year: row.year,
      volume: row.volume,
      issue: row.issue,
      pages: row.pages,
      doi: row.doi,
      open_access: row.open_access,
      peer_reviewed: row.peer_reviewed,
      publication_date: row.publication_date,
      cited_by_count: row.cited_by_count,
      references_count: row.references_count,
      author_count: row.author_count,
      authors: row.authors
    }));

    const total = toInt(countRows?.[0]?.total, 0);
    const result = {
      data,
      pagination: createPagination(page, limit, total, offset),
      meta: { match_mode: 'any_publication' }
    };

    await cacheService.set(cacheKey, result, 3600);
    logger.info(`Retrieved ${data.length} works for venue ${venueId}`);
    return result;
  }

  async getVenueStatistics() {
    const cacheKey = 'venues:statistics:v7';
    const cached = await cacheService.get(cacheKey);
    if (cached) {
      logger.info('Venue statistics retrieved from cache');
      return cached;
    }

    const [row] = await sequelize.query(withTimeout(`
      SELECT
        COUNT(*) AS total_venues,
        SUM(CASE WHEN works_count > 0 THEN 1 ELSE 0 END) AS with_works,
        SUM(CASE WHEN type = 'JOURNAL' THEN 1 ELSE 0 END) AS journals,
        SUM(CASE WHEN type = 'CONFERENCE' THEN 1 ELSE 0 END) AS conferences,
        SUM(CASE WHEN type = 'REPOSITORY' THEN 1 ELSE 0 END) AS repositories,
        SUM(CASE WHEN type = 'BOOK_SERIES' THEN 1 ELSE 0 END) AS book_series,
        SUM(CASE WHEN type = 'SOURCE_BOOK' THEN 1 ELSE 0 END) AS source_books,
        SUM(CASE WHEN type = 'OTHER' THEN 1 ELSE 0 END) AS other,
        SUM(CASE WHEN impact_factor IS NOT NULL THEN 1 ELSE 0 END) AS with_impact_factor,
        SUM(CASE WHEN summary IS NOT NULL AND summary <> '' THEN 1 ELSE 0 END) AS with_summary,
        AVG(impact_factor) AS avg_impact_factor,
        MAX(impact_factor) AS max_impact_factor,
        MIN(impact_factor) AS min_impact_factor,
        SUM(CASE WHEN is_in_doaj = 1 THEN 1 ELSE 0 END) AS in_doaj,
        SUM(CASE WHEN is_in_scielo = 1 THEN 1 ELSE 0 END) AS in_scielo,
        SUM(CASE WHEN is_indexed_in_scopus = 1 THEN 1 ELSE 0 END) AS in_scopus,
        SUM(CASE WHEN open_access = 1 THEN 1 ELSE 0 END) AS open_access,
        SUM(CASE WHEN is_oa_diamond = 1 THEN 1 ELSE 0 END) AS oa_diamond,
        SUM(CASE WHEN sjr_best_quartile = 'Q1' THEN 1 ELSE 0 END) AS q1,
        SUM(CASE WHEN sjr_best_quartile = 'Q2' THEN 1 ELSE 0 END) AS q2,
        SUM(CASE WHEN sjr_best_quartile = 'Q3' THEN 1 ELSE 0 END) AS q3,
        SUM(CASE WHEN sjr_best_quartile = 'Q4' THEN 1 ELSE 0 END) AS q4,
        SUM(CASE WHEN issn IS NOT NULL OR eissn IS NOT NULL THEN 1 ELSE 0 END) AS with_issn,
        SUM(CASE WHEN isbn13 IS NOT NULL THEN 1 ELSE 0 END) AS with_isbn13,
        SUM(CASE WHEN openlibrary_work IS NOT NULL THEN 1 ELSE 0 END) AS with_openlibrary_work,
        SUM(CASE WHEN openalex_id IS NOT NULL THEN 1 ELSE 0 END) AS with_openalex_id,
        SUM(CASE WHEN scopus_id IS NOT NULL THEN 1 ELSE 0 END) AS with_scopus_id,
        SUM(CASE WHEN wikidata_id IS NOT NULL THEN 1 ELSE 0 END) AS with_wikidata_id,
        SUM(CASE WHEN publisher_id IS NOT NULL THEN 1 ELSE 0 END) AS with_publisher,
        AVG(total_score) AS avg_ranking_score
      FROM venues
    `), {
      type: sequelize.QueryTypes.SELECT
    });

    const stats = {
      total_venues: toInt(row?.total_venues, 0),
      with_works: toInt(row?.with_works, 0),
      journals: toInt(row?.journals, 0),
      conferences: toInt(row?.conferences, 0),
      repositories: toInt(row?.repositories, 0),
      book_series: toInt(row?.book_series, 0),
      source_books: toInt(row?.source_books, 0),
      other: toInt(row?.other, 0),
      with_impact_factor: toInt(row?.with_impact_factor, 0),
      with_summary: toInt(row?.with_summary, 0),
      avg_impact_factor: toNullableFloat(row?.avg_impact_factor),
      max_impact_factor: toNullableFloat(row?.max_impact_factor),
      min_impact_factor: toNullableFloat(row?.min_impact_factor),
      indexed_in_doaj: toInt(row?.in_doaj, 0),
      indexed_in_scielo: toInt(row?.in_scielo, 0),
      indexed_in_scopus: toInt(row?.in_scopus, 0),
      open_access: toInt(row?.open_access, 0),
      oa_diamond: toInt(row?.oa_diamond, 0),
      sjr_quartiles: {
        Q1: toInt(row?.q1, 0),
        Q2: toInt(row?.q2, 0),
        Q3: toInt(row?.q3, 0),
        Q4: toInt(row?.q4, 0)
      },
      identifier_coverage: {
        issn: toInt(row?.with_issn, 0),
        isbn13: toInt(row?.with_isbn13, 0),
        openlibrary_work: toInt(row?.with_openlibrary_work, 0),
        openalex_id: toInt(row?.with_openalex_id, 0),
        scopus_id: toInt(row?.with_scopus_id, 0),
        wikidata_id: toInt(row?.with_wikidata_id, 0)
      },
      with_publisher: toInt(row?.with_publisher, 0),
      avg_global_ranking_score: toNullableFloat(row?.avg_ranking_score)
    };

    await cacheService.set(cacheKey, stats, 86400);
    return stats;
  }
}

module.exports = new VenuesService();
module.exports.resolveVenueListOrder = resolveVenueListOrder;
