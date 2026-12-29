const { sequelize } = require('../models');
const cacheService = require('./cache.service');
const { logger } = require('../middleware/errorHandler');
const { createPagination, normalizePagination } = require('../utils/pagination');
const {
  formatOrganizationListItem,
  formatOrganizationDetails,
  formatAffiliatedWork
} = require('../dto/organization.dto');
const { withTimeout, isStatementTimeout, latestPublicationJoin } = require('../utils/db');
const { buildRequiredBooleanQuery } = require('../utils/fulltext');
const { hydrateAuthorsForWorks, hydrateAuthorCountsByWork } = require('../utils/hydration');
const { contributorNames } = require('../dto/helpers');
const { excludeHiddenPersonSql } = require('../utils/personVisibility');
const homepageStats = require('./homepageStats.service');

const ORG_TYPES = new Set(['UNIVERSITY', 'INSTITUTE', 'PUBLISHER', 'FUNDER', 'COMPANY', 'OTHER']);
const ORG_STATUSES = new Set(['active', 'inactive', 'withdrawn']);
const TREND_YEARS = 15;
const TOP_AUTHORS_LIMIT = 10;
const RECENT_WORKS_LIMIT = 10;
const RELATIONSHIPS_LIMIT = 200;
const AFFILIATED_AUTHOR_NAMES_CAP = 20;
const GRANT_SEPARATOR = '\u001f';
const FALLBACK_WORKS_TOTAL = 7422574;
const FALLBACK_ORGANIZATIONS_TOTAL = 1078997;
const LIST_COUNT_BUDGET_MS = 2500;
const ESTIMATE_PAGE_TTL_SECONDS = 600;
const INDEX_ENTRIES_PER_ROW_READ = 500;
const INDEX_WALK_MAX_ENTRIES = 3000000;
const PAGE_BUDGET_MS = 3500;
const PAGE_DEGRADED_NOTE = 'The page exceeded its time budget; narrow the filters or request a shallower page.';

const estimatedOrganizationsTotal = () => homepageStats.getTotal('total_organizations', FALLBACK_ORGANIZATIONS_TOTAL);
const pageTtl = (meta, ttl) => (meta.pagination_total_exact === false ? Math.min(ttl, ESTIMATE_PAGE_TTL_SECONDS) : ttl);

const AFFILIATED_CORPUS = 'SELECT DISTINCT a.work_id FROM authorships a WHERE a.affiliation_id = :organizationId';
const FUNDED_CORPUS = 'SELECT DISTINCT f.work_id FROM funding f WHERE f.funder_id = :organizationId';

const LIST_SORT_COLUMNS = {
  works_count: 'o.publication_count',
  publication_count: 'o.publication_count',
  researchers_count: 'o.researcher_count',
  researcher_count: 'o.researcher_count',
  citations: 'o.total_citations',
  total_citations: 'o.total_citations',
  cited_by_count: 'o.total_citations',
  h_index: 'o.h_index',
  i10_index: 'o.i10_index',
  name: 'o.name',
  id: 'o.id',
  created_at: 'o.created_at',
  updated_at: 'o.updated_at'
};

const ASCENDING_DEFAULT_SORTS = new Set(['name', 'id']);

const qualifyConditions = (alias, conditions) => conditions.map((condition) => `${alias}.${condition}`).join(' AND ');

function toNonNegativeInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function toBooleanFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const str = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(str)) return true;
  if (['false', '0', 'no', 'off'].includes(str)) return false;
  return fallback;
}


class OrganizationsService {
  resolveListSort(filters = {}, term = '') {
    const rawKey = typeof filters.sort_by === 'string' ? filters.sort_by.trim().toLowerCase() : '';
    const rawOrder = typeof filters.sort_order === 'string' ? filters.sort_order.trim().toUpperCase() : '';

    if (term && (rawKey === 'relevance' || !rawKey)) {
      return { by: 'relevance', order: 'DESC', column: null };
    }

    const key = LIST_SORT_COLUMNS[rawKey] ? rawKey : 'works_count';
    const column = LIST_SORT_COLUMNS[key];
    const defaultOrder = ASCENDING_DEFAULT_SORTS.has(key) ? 'ASC' : 'DESC';
    const order = rawOrder === 'ASC' || rawOrder === 'DESC' ? rawOrder : defaultOrder;
    return { by: key, order, column };
  }

  buildListFilters(filters = {}) {
    const where = ['o.publication_count > 0'];
    const replacements = {};

    const type = (filters.type || '').trim().toUpperCase();
    if (type && ORG_TYPES.has(type)) {
      where.push('o.type = :type');
      replacements.type = type;
    }

    const openalexType = (filters.openalex_type || '').trim().toLowerCase();
    if (openalexType) {
      where.push('o.openalex_type = :openalexType');
      replacements.openalexType = openalexType;
    }

    const country = (filters.country || '').trim().toUpperCase();
    if (country) {
      where.push('o.country_code = :country');
      replacements.country = country;
    }

    const status = (filters.status || '').trim().toLowerCase();
    if (status && ORG_STATUSES.has(status)) {
      where.push('o.status = :status');
      replacements.status = status;
    }

    if (toBooleanFlag(filters.has_ror, false)) {
      where.push('o.ror_id IS NOT NULL');
    }

    const worksMin = toNonNegativeInt(filters.works_min);
    if (worksMin !== null) {
      where.push('o.publication_count >= :worksMin');
      replacements.worksMin = worksMin;
    }
    const worksMax = toNonNegativeInt(filters.works_max);
    if (worksMax !== null) {
      where.push('o.publication_count <= :worksMax');
      replacements.worksMax = worksMax;
    }

    const researchersMin = toNonNegativeInt(filters.researchers_min);
    if (researchersMin !== null) {
      where.push('o.researcher_count >= :researchersMin');
      replacements.researchersMin = researchersMin;
    }

    const citedByMin = toNonNegativeInt(filters.cited_by_min);
    if (citedByMin !== null) {
      where.push('o.total_citations >= :citedByMin');
      replacements.citedByMin = citedByMin;
    }
    const citedByMax = toNonNegativeInt(filters.cited_by_max);
    if (citedByMax !== null) {
      where.push('o.total_citations <= :citedByMax');
      replacements.citedByMax = citedByMax;
    }

    const hIndexMin = toNonNegativeInt(filters.h_index_min);
    if (hIndexMin !== null) {
      where.push('o.h_index >= :hIndexMin');
      replacements.hIndexMin = hIndexMin;
    }

    const term = (filters.search || '').trim();
    if (term) {
      replacements.q = term;
      replacements.qupper = term.toUpperCase();
      const required = buildRequiredBooleanQuery(term, { prefix: true });
      const acronymMatch = 'JSON_CONTAINS(UPPER(o.acronyms), JSON_QUOTE(:qupper))';
      if (required) {
        replacements.qbool = required;
        where.push(`(MATCH(o.name) AGAINST(:qbool IN BOOLEAN MODE) OR ${acronymMatch})`);
      } else {
        where.push(acronymMatch);
      }
    }

    return { where, replacements, term };
  }

  async countWithBudget(sql, replacements) {
    try {
      const rows = await sequelize.query(withTimeout(sql, LIST_COUNT_BUDGET_MS), {
        replacements,
        type: sequelize.QueryTypes.SELECT
      });
      return { total: parseInt(rows?.[0]?.total || 0, 10), exact: true };
    } catch (error) {
      if (!isStatementTimeout(error)) throw error;
      logger.warn('Organizations count exceeded its budget; serving an estimate', { budget_ms: LIST_COUNT_BUDGET_MS });
      return { total: null, exact: false };
    }
  }

  async countOrganizations(whereClause, replacements) {
    const sql = `SELECT COUNT(*) AS total FROM organizations o ${whereClause}`;
    return cacheService.rememberCount('organization:count:v1', sql, replacements, async () => {
      const count = await this.countWithBudget(sql, replacements);
      return count.exact ? count : { total: estimatedOrganizationsTotal(), exact: false };
    });
  }

  async getOrganizations(filters = {}) {
    const t0 = Date.now();
    const pagination = normalizePagination(filters);
    const { page, limit, offset } = pagination;
    const withElapsed = (result) => ({ ...result, performance: { ...result.performance, elapsed_ms: Date.now() - t0 } });

    const cacheKey = `organizations:v8:${JSON.stringify({ ...filters, page, limit, offset })}`;

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info('Organizations list retrieved from cache');
        return withElapsed(cached);
      }

      const { where, replacements, term } = this.buildListFilters(filters);
      const sort = this.resolveListSort(filters, term);
      const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

      let orderClause;
      let relevanceSelect = '';
      if (sort.by === 'relevance') {
        relevanceSelect = `,
            COALESCE(JSON_CONTAINS(UPPER(o.acronyms), JSON_QUOTE(:qupper)), 0) AS acronym_exact,
            (o.name = :q) AS name_exact,
            MATCH(o.name) AGAINST(:q IN NATURAL LANGUAGE MODE) AS relevance`;
        orderClause = 'acronym_exact DESC, name_exact DESC, o.publication_count DESC, relevance DESC, o.id ASC';
      } else {
        const tieBreak = sort.column === 'o.id' ? '' : ', o.id ASC';
        orderClause = `${sort.column} ${sort.order}${tieBreak}`;
      }

      const listReplacements = { ...replacements, limit: parseInt(limit, 10), offset: parseInt(offset, 10) };

      let pageDegraded = false;
      const [rows, count] = await Promise.all([
        sequelize.query(withTimeout(`
          SELECT
            o.id, o.name, o.type, o.openalex_type, o.status,
            o.country_code, o.city, o.url, o.ror_id, o.grid_id, o.wikidata_id, o.openalex_id,
            o.acronyms,
            o.publication_count, o.researcher_count, o.total_citations,
            o.h_index, o.i10_index, o.\`2yr_mean_citedness\`,
            o.created_at, o.updated_at
            ${relevanceSelect}
          FROM organizations o
          ${whereClause}
          ORDER BY ${orderClause}
          LIMIT :limit OFFSET :offset
        `, PAGE_BUDGET_MS), {
          replacements: listReplacements,
          type: sequelize.QueryTypes.SELECT
        }).catch((pageError) => {
          if (!isStatementTimeout(pageError)) throw pageError;
          logger.warn('Organizations page exceeded its budget; serving an empty page', { sort: sort.by, offset, limit });
          pageDegraded = true;
          return [];
        }),
        this.countOrganizations(whereClause, replacements)
      ]);

      const result = {
        data: rows.map(formatOrganizationListItem),
        pagination: createPagination(page, limit, count.total, offset),
        performance: {
          engine: term ? 'MariaDB-FULLTEXT' : 'MariaDB',
          query_type: term ? 'search' : 'list'
        },
        meta: {
          source: 'organizations',
          sort: { by: sort.by, order: sort.order },
          pagination_total_exact: count.exact && !pageDegraded,
          ...(pageDegraded ? { page_degraded: true, note: PAGE_DEGRADED_NOTE } : {})
        }
      };

      if (cacheService.isCacheableResult(result.meta)) {
        await cacheService.set(cacheKey, result, pageTtl(result.meta, term ? 1800 : 14400));
        logger.info(`Organizations list cached (${term ? 'search' : 'browse'})`);
      }
      return withElapsed(result);
    } catch (error) {
      logger.error('Error fetching organizations:', error);
      throw error;
    }
  }

  async getOrganizationById(id, options = {}) {
    const includeProduction = toBooleanFlag(options.include_production, true);
    const includeAuthors = toBooleanFlag(options.include_authors, true);
    const includeWorks = toBooleanFlag(options.include_works, true);
    const includeRelationships = toBooleanFlag(options.include_relationships, true);

    const cacheKey = `organization:v11:${id}:${[
      includeProduction ? 1 : 0,
      includeAuthors ? 1 : 0,
      includeWorks ? 1 : 0,
      includeRelationships ? 1 : 0
    ].join('')}`;

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Organization ${id} retrieved from cache`);
        return cached;
      }

      const orgRows = await sequelize.query(`
        SELECT
          o.id, o.name, o.type, o.openalex_type, o.status,
          o.country_code, o.city, o.url, o.ror_id, o.grid_id, o.wikidata_id, o.openalex_id,
          o.acronyms, o.alternative_names,
          o.publication_count, o.researcher_count, o.total_citations,
          o.h_index, o.i10_index, o.\`2yr_mean_citedness\`,
          o.created_at, o.updated_at
        FROM organizations o
        WHERE o.id = :id
      `, {
        replacements: { id },
        type: sequelize.QueryTypes.SELECT
      });

      if (!orgRows || orgRows.length === 0) {
        return null;
      }
      const organization = orgRows[0];

      const degradedBlocks = [];
      const guarded = (block, promise, fallback) => promise.catch((blockError) => {
        logger.warn(`Organization ${id} block ${block} failed: ${blockError.message}`);
        degradedBlocks.push(block);
        return fallback;
      });

      const [yearlyWorks, productionByType, topAuthors, recentWorks, fundingRow, relationships] = await Promise.all([
        guarded('publication_years', this.loadYearlyWorks(id), []),
        includeProduction ? guarded('production_by_type', this.loadProductionByType(id), []) : [],
        includeAuthors ? guarded('top_authors', this.loadTopAuthors(id), []) : [],
        includeWorks ? guarded('recent_works', this.loadRecentWorks(id), []) : [],
        guarded('funding_role', this.loadFundingRole(id), {}),
        includeRelationships ? guarded('relationships', this.getRelationships(id), {}) : {}
      ]);

      const shaped = formatOrganizationDetails({
        ...organization,
        corpus: {
          first_publication_year: yearlyWorks.at(-1)?.year,
          latest_publication_year: yearlyWorks[0]?.year
        },
        funded_works_count: fundingRow.funded_works_count,
        grants_count: fundingRow.grants_count,
        production_summary: { by_work_type: productionByType, publication_trend: includeProduction ? yearlyWorks.slice(0, TREND_YEARS) : [] },
        top_authors: topAuthors,
        recent_works: recentWorks,
        relationships
      });

      if (degradedBlocks.length) {
        return { data: shaped, meta: { degraded_blocks: degradedBlocks.sort() } };
      }

      const response = { data: shaped };
      await cacheService.set(cacheKey, response, 600);
      logger.info(`Organization ${id} cached for 10 minutes`);
      return response;
    } catch (error) {
      logger.error('Error fetching organization by ID:', error);
      throw error;
    }
  }

  async loadYearlyWorks(id) {
    return sequelize.query(withTimeout(`
      SELECT pub.year, COUNT(DISTINCT a.work_id) AS works_count
      FROM authorships a
      JOIN publications pub ON pub.work_id = a.work_id
      WHERE a.affiliation_id = :id AND pub.year IS NOT NULL
      GROUP BY pub.year
      ORDER BY pub.year DESC
    `), { replacements: { id }, type: sequelize.QueryTypes.SELECT });
  }

  async loadProductionByType(id) {
    return sequelize.query(withTimeout(`
      SELECT pub.type AS type, COUNT(DISTINCT a.work_id) AS works_count
      FROM authorships a
      JOIN publications pub ON pub.work_id = a.work_id
      WHERE a.affiliation_id = :id
      GROUP BY pub.type
      ORDER BY works_count DESC
    `), { replacements: { id }, type: sequelize.QueryTypes.SELECT });
  }

  async loadTopAuthors(id) {
    return sequelize.query(withTimeout(`
      SELECT
        ranked.person_id,
        p.preferred_name,
        ranked.works_count,
        (
          SELECT MAX(pub.year)
          FROM authorships a2
          JOIN publications pub ON pub.work_id = a2.work_id
          WHERE a2.person_id = ranked.person_id AND a2.affiliation_id = :id
        ) AS latest_publication_year
      FROM (
        SELECT a.person_id, COUNT(DISTINCT a.work_id) AS works_count
        FROM authorships a
        WHERE a.affiliation_id = :id
          AND ${excludeHiddenPersonSql('a.person_id')}
        GROUP BY a.person_id
        ORDER BY works_count DESC, a.person_id ASC
        LIMIT ${TOP_AUTHORS_LIMIT}
      ) ranked
      JOIN persons p ON p.id = ranked.person_id
      ORDER BY ranked.works_count DESC, ranked.person_id ASC
    `), { replacements: { id }, type: sequelize.QueryTypes.SELECT });
  }

  async loadRecentWorks(id) {
    const filters = this.buildWorkFilters();
    const pageRows = await this.selectCorpusPage({
      corpusSql: AFFILIATED_CORPUS,
      organizationId: id,
      sort: this.buildWorksSort(),
      filters,
      limit: RECENT_WORKS_LIMIT,
      offset: 0,
      corpusSize: Infinity
    });
    return this.hydrateCorpusRows(pageRows, filters);
  }

  async loadFundingRole(id) {
    const [row] = await sequelize.query(withTimeout(`
      SELECT COUNT(DISTINCT work_id) AS funded_works_count, COUNT(DISTINCT grant_number) AS grants_count
      FROM funding WHERE funder_id = :id
    `), { replacements: { id }, type: sequelize.QueryTypes.SELECT });
    return row || {};
  }

  async getRelationships(id) {
    const replacements = { id, cap: RELATIONSHIPS_LIMIT };
    const [rows, [counts]] = await Promise.all([
      sequelize.query(withTimeout(`
        (SELECT 'parents' AS bucket, o.id, o.name, o.type, o.country_code
          FROM organization_relationships r
          JOIN organizations o ON o.id = r.parent_id
          WHERE r.child_id = :id AND r.relationship_type = 'PARENT_CHILD'
          ORDER BY o.name, o.id
          LIMIT :cap)
        UNION ALL
        (SELECT 'children' AS bucket, o.id, o.name, o.type, o.country_code
          FROM organization_relationships r
          JOIN organizations o ON o.id = r.child_id
          WHERE r.parent_id = :id AND r.relationship_type = 'PARENT_CHILD'
          ORDER BY o.name, o.id
          LIMIT :cap)
        UNION ALL
        (SELECT 'related' AS bucket, o.id, o.name, o.type, o.country_code
          FROM (
            SELECT r.child_id AS organization_id
              FROM organization_relationships r
              WHERE r.parent_id = :id AND r.relationship_type = 'RELATED'
            UNION ALL
            SELECT r.parent_id
              FROM organization_relationships r
              WHERE r.child_id = :id AND r.relationship_type = 'RELATED'
          ) rel
          JOIN organizations o ON o.id = rel.organization_id
          ORDER BY o.name, o.id
          LIMIT :cap)
      `), { replacements, type: sequelize.QueryTypes.SELECT }),
      sequelize.query(withTimeout(`
        SELECT
          (SELECT COUNT(*) FROM organization_relationships r
            WHERE r.child_id = :id AND r.relationship_type = 'PARENT_CHILD') AS parents_count,
          (SELECT COUNT(*) FROM organization_relationships r
            WHERE r.parent_id = :id AND r.relationship_type = 'PARENT_CHILD') AS children_count,
          (SELECT COUNT(*) FROM organization_relationships r
            WHERE (r.parent_id = :id OR r.child_id = :id) AND r.relationship_type = 'RELATED') AS related_count
      `), { replacements, type: sequelize.QueryTypes.SELECT })
    ]);

    const buckets = {
      parents: [],
      children: [],
      related: [],
      parents_count: parseInt(counts?.parents_count, 10) || 0,
      children_count: parseInt(counts?.children_count, 10) || 0,
      related_count: parseInt(counts?.related_count, 10) || 0
    };
    for (const row of rows) {
      if (Array.isArray(buckets[row.bucket])) buckets[row.bucket].push(row);
    }
    return buckets;
  }

  buildWorksSort(options = {}) {
    const sortKey = typeof options.sort_by === 'string' ? options.sort_by.trim().toLowerCase() : '';
    const sortDir = typeof options.sort_order === 'string' && options.sort_order.trim().toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    switch (sortKey) {
      case 'cited_by_count':
      case 'citation_count':
      case 'citations':
        return {
          clause: `w.citation_count ${sortDir}, w.id ${sortDir === 'ASC' ? 'DESC' : 'ASC'}`,
          worksColumn: 'w.citation_count',
          by: 'cited_by_count',
          order: sortDir
        };
      case 'references_count':
      case 'reference_count':
        return {
          clause: `w.reference_count ${sortDir}, w.id ${sortDir}`,
          worksColumn: 'w.reference_count',
          by: 'references_count',
          order: sortDir
        };
      case 'publication_year':
      case 'year':
        return {
          clause: sortDir === 'ASC'
            ? 'MAX(p.year) IS NULL, MAX(p.year) ASC, corpus.work_id DESC'
            : 'MAX(p.year) DESC, corpus.work_id DESC',
          by: 'publication_year',
          order: sortDir
        };
      case 'id':
        return { clause: `corpus.work_id ${sortDir}`, by: 'id', order: sortDir };
      default:
        return {
          clause: 'MAX(p.year) DESC, corpus.work_id DESC',
          by: 'publication_year',
          order: 'DESC'
        };
    }
  }

  buildWorkFilters(options = {}) {
    const where = [];
    const publicationMatch = [];
    const replacements = {};

    const type = (options.type || '').trim();
    if (type) {
      publicationMatch.push('type = :type');
      replacements.type = type.toUpperCase();
    }
    const language = (options.language || '').trim();
    if (language) {
      where.push('w.language = :language');
      replacements.language = language;
    }
    const yearFrom = toNonNegativeInt(options.year_from);
    if (yearFrom !== null) {
      publicationMatch.push('year >= :yearFrom');
      replacements.yearFrom = yearFrom;
    }
    const yearTo = toNonNegativeInt(options.year_to);
    if (yearTo !== null) {
      publicationMatch.push('year <= :yearTo');
      replacements.yearTo = yearTo;
    }
    const citedByMin = toNonNegativeInt(options.cited_by_min);
    if (citedByMin !== null) {
      where.push('w.citation_count >= :citedByMin');
      replacements.citedByMin = citedByMin;
    }
    const citedByMax = toNonNegativeInt(options.cited_by_max);
    if (citedByMax !== null) {
      where.push('w.citation_count <= :citedByMax');
      replacements.citedByMax = citedByMax;
    }
    const openAccess = toBooleanFlag(options.open_access, null);
    if (openAccess !== null) {
      publicationMatch.push('open_access = :openAccess');
      replacements.openAccess = openAccess ? 1 : 0;
    }
    const peerReviewed = toBooleanFlag(options.peer_reviewed, null);
    if (peerReviewed !== null) {
      publicationMatch.push('peer_reviewed = :peerReviewed');
      replacements.peerReviewed = peerReviewed ? 1 : 0;
    }

    return { where, publicationMatch, replacements };
  }

  async countCorpusWorks(corpusSql, organizationId) {
    const [row] = await sequelize.query(
      withTimeout(`SELECT COUNT(*) AS total FROM (${corpusSql}) corpus`),
      { replacements: { organizationId }, type: sequelize.QueryTypes.SELECT }
    );
    return parseInt(row?.total, 10) || 0;
  }

  prefersIndexWalk({ sort, filters, limit, offset, corpusSize }) {
    if (!sort.worksColumn || filters.publicationMatch.length) return false;
    if (!filters.where.every((condition) => condition.startsWith(`${sort.worksColumn} `))) return false;
    const worksTotal = homepageStats.getTotal('total_works', FALLBACK_WORKS_TOTAL);
    const expectedEntries = ((offset + limit) / corpusSize) * worksTotal;
    return expectedEntries <= Math.min(INDEX_WALK_MAX_ENTRIES, corpusSize * INDEX_ENTRIES_PER_ROW_READ);
  }

  buildIndexWalkSql({ corpusSql, sort, filters }) {
    return `
      SELECT STRAIGHT_JOIN w.id AS work_id
      FROM works w
      INNER JOIN (${corpusSql}) corpus ON corpus.work_id = w.id
      ${filters.where.length ? `WHERE ${filters.where.join(' AND ')}` : ''}
      ORDER BY ${sort.clause}
      LIMIT :limit OFFSET :offset
    `;
  }

  buildCorpusSortSql({ corpusSql, sort, filters }) {
    const { where, publicationMatch } = filters;
    const publicationJoin = publicationMatch.length || sort.by === 'publication_year'
      ? `${publicationMatch.length ? 'INNER' : 'LEFT'} JOIN publications p
        ON ${qualifyConditions('p', ['work_id = corpus.work_id', ...publicationMatch])}`
      : '';
    return `
      SELECT corpus.work_id
      FROM (${corpusSql}) corpus
      ${sort.worksColumn || where.length ? 'INNER JOIN works w ON w.id = corpus.work_id' : ''}
      ${publicationJoin}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY corpus.work_id
      ORDER BY ${sort.clause}
      LIMIT :limit OFFSET :offset
    `;
  }

  async selectCorpusPage(request) {
    const { organizationId, filters, limit, offset, corpusSize } = request;
    if (offset >= corpusSize) return [];
    const sql = this.prefersIndexWalk(request)
      ? this.buildIndexWalkSql(request)
      : this.buildCorpusSortSql(request);
    return sequelize.query(withTimeout(sql, PAGE_BUDGET_MS), {
      replacements: { ...filters.replacements, organizationId, limit, offset },
      type: sequelize.QueryTypes.SELECT
    });
  }

  async countCorpusMatches({ corpusSql, organizationId, filters, corpusSize }) {
    const { where, publicationMatch, replacements } = filters;
    if (!where.length && !publicationMatch.length) return { total: corpusSize, exact: true };

    const sql = `
      SELECT COUNT(DISTINCT corpus.work_id) AS total
      FROM (${corpusSql}) corpus
      ${where.length ? 'INNER JOIN works w ON w.id = corpus.work_id' : ''}
      ${publicationMatch.length
    ? `INNER JOIN publications p ON ${qualifyConditions('p', ['work_id = corpus.work_id', ...publicationMatch])}`
    : ''}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    `;
    const params = { ...replacements, organizationId };
    return cacheService.rememberCount('organization:count:v1', sql, params, async () => {
      const count = await this.countWithBudget(sql, params);
      return count.exact ? count : { total: corpusSize, exact: false };
    });
  }

  async hydrateCorpusRows(pageRows, filters) {
    if (!pageRows.length) return [];
    const workIds = pageRows.map((row) => row.work_id);
    const [rows, authorsByWork, authorCounts] = await Promise.all([
      sequelize.query(withTimeout(`
        SELECT
          w.id, w.title, w.subtitle, pub.type AS work_type, w.language,
          w.citation_count, w.reference_count,
          pub.id AS publication_id, pub.year, pub.doi, pub.volume, pub.issue, pub.pages,
          pub.open_access, pub.peer_reviewed,
          v.id AS venue_id, v.name AS venue_name, v.abbreviated_name AS venue_abbreviated_name, v.type AS venue_type
        FROM works w
        ${latestPublicationJoin('pub', 'LEFT', qualifyConditions('p2', filters.publicationMatch))}
        LEFT JOIN venues v ON v.id = pub.venue_id
        WHERE w.id IN (:workIds)
      `), {
        replacements: { ...filters.replacements, workIds },
        type: sequelize.QueryTypes.SELECT
      }),
      hydrateAuthorsForWorks(workIds, AFFILIATED_AUTHOR_NAMES_CAP),
      hydrateAuthorCountsByWork(workIds)
    ]);
    const rowsByWork = new Map(rows.map((row) => [row.id, row]));
    return workIds.filter((id) => rowsByWork.has(id)).map((id) => ({
      ...rowsByWork.get(id),
      author_names: contributorNames(authorsByWork.get(id) || []),
      author_count: authorCounts.get(id) || 0
    }));
  }

  async loadGrantNumbers(funderId, workIds) {
    if (!workIds.length) return new Map();
    const rows = await sequelize.query(withTimeout(`
      SELECT
        f.work_id,
        MIN(f.grant_number) AS grant_number,
        GROUP_CONCAT(DISTINCT f.grant_number ORDER BY f.grant_number SEPARATOR '${GRANT_SEPARATOR}') AS grant_numbers
      FROM funding f
      WHERE f.funder_id = :funderId AND f.work_id IN (:workIds)
      GROUP BY f.work_id
    `), { replacements: { funderId, workIds }, type: sequelize.QueryTypes.SELECT });
    return new Map(rows.map(({ work_id: workId, ...grants }) => [workId, grants]));
  }

  async listCorpusWorks({ organizationId, options, corpusSql, cacheScope, label, matchMode, queryType, decorate }) {
    const { page, limit, offset } = normalizePagination(options);
    const sort = this.buildWorksSort(options);
    const filters = this.buildWorkFilters(options);
    const cacheKey = `organization:${organizationId}:${cacheScope}:${JSON.stringify({ page, limit, offset, filters: options })}`;

    try {
      const cached = await cacheService.get(cacheKey);
      if (cached) {
        logger.info(`Organization ${organizationId} ${label} retrieved from cache`);
        return cached;
      }

      const [organization] = await sequelize.query(
        'SELECT 1 FROM organizations WHERE id = :organizationId LIMIT 1',
        { replacements: { organizationId }, type: sequelize.QueryTypes.SELECT }
      );
      if (!organization) return null;

      const corpusSize = await this.countCorpusWorks(corpusSql, organizationId);
      const request = { corpusSql, organizationId, sort, filters, limit, offset, corpusSize };
      let pageDegraded = false;
      const [pageRows, count] = await Promise.all([
        this.selectCorpusPage(request).catch((pageError) => {
          if (!isStatementTimeout(pageError)) throw pageError;
          logger.warn(`Organization ${organizationId} ${label} page exceeded its budget; serving an empty page`);
          pageDegraded = true;
          return [];
        }),
        this.countCorpusMatches(request)
      ]);
      const rows = await this.hydrateCorpusRows(pageRows, filters);
      const data = (decorate ? await decorate(rows) : rows).map(formatAffiliatedWork);

      const result = {
        data,
        pagination: createPagination(page, limit, count.total, offset),
        performance: { engine: 'MariaDB', query_type: queryType },
        meta: {
          match_mode: matchMode,
          sort: { by: sort.by, order: sort.order },
          pagination_total_exact: count.exact && !pageDegraded,
          ...(pageDegraded ? { page_degraded: true, note: PAGE_DEGRADED_NOTE } : {})
        }
      };
      if (!cacheService.isCacheableResult(result.meta)) return result;

      await cacheService.set(cacheKey, result, 600);
      logger.info(`Organization ${organizationId} ${label} cached for 10 minutes`);
      return result;
    } catch (error) {
      logger.error(`Error fetching ${label} for organization ${organizationId}:`, error);
      throw error;
    }
  }

  async getOrganizationWorks(organizationId, options = {}) {
    return this.listCorpusWorks({
      organizationId,
      options,
      corpusSql: AFFILIATED_CORPUS,
      cacheScope: 'works:v6',
      label: 'works',
      matchMode: 'affiliation',
      queryType: 'organization_works'
    });
  }

  async getOrganizationFundedWorks(organizationId, options = {}) {
    return this.listCorpusWorks({
      organizationId,
      options,
      corpusSql: FUNDED_CORPUS,
      cacheScope: 'funded:v6',
      label: 'funded works',
      matchMode: 'funder',
      queryType: 'organization_funded_works',
      decorate: async (rows) => {
        const grants = await this.loadGrantNumbers(organizationId, rows.map((row) => row.id));
        return rows.map((row) => ({ ...row, ...grants.get(row.id) }));
      }
    });
  }
}

module.exports = new OrganizationsService();
