process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { invokeRouter } = require('../helpers/router-invoke');
const { stubMethod, stubResolved, pageMeta } = require('../helpers/stubs');

const venuesRouter = require('../../src/routes/venues');
const orgsRouter = require('../../src/routes/organizations');
const venuesService = require('../../src/services/venues.service');
const orgsService = require('../../src/services/organizations.service');
const cacheService = require('../../src/services/cache.service');
const homepageStats = require('../../src/services/homepageStats.service');
const { sequelize } = require('../../src/models');
const { pickParam } = require('../../src/utils/queryParams');
const { formatVenueListItem, formatVenueDetails } = require('../../src/dto/venue.dto');
const { formatAffiliatedWork, formatOrganizationDetails } = require('../../src/dto/organization.dto');

const { resolveVenueListOrder } = venuesService;

const statementTimeout = () => Object.assign(
  new Error('Query execution was interrupted (max_statement_time exceeded)'),
  { errno: 1969 }
);

const callRoute = async (router, path, routePath, query = {}, params = {}) => {
  const req = createMockReq({ method: 'GET', path, query, params });
  const res = withResponseFormatter(req, createMockRes());
  await invokeRouter({ router, method: 'get', path: routePath, req, res });
  return res;
};

const captureOptions = (service, methodName, answer) => {
  const calls = [];
  stubMethod(service, methodName, async (...args) => {
    calls.push(args);
    return answer;
  });
  return calls;
};

const trackCache = () => {
  const writes = [];
  stubResolved(cacheService, 'get', null);
  stubMethod(cacheService, 'set', async (key, value, ttl) => {
    writes.push({ key, value: JSON.parse(JSON.stringify(value)), ttl });
    return true;
  });
  return writes;
};

const emptyPage = { data: [], pagination: pageMeta(1, 20, 0), meta: {} };

describe('Query parameter picker', () => {
  test('an empty or blank parameter is absent and its alias is used', () => {
    expect(pickParam({ search: '', q: 'anthropology' }, 'search', 'q')).toBe('anthropology');
    expect(pickParam({ search: '   ', q: ' toronto ' }, 'search', 'q')).toBe('toronto');
    expect(pickParam({ search: 'kula', q: 'other' }, 'search', 'q')).toBe('kula');
    expect(pickParam({ limit: '' }, 'limit')).toBeUndefined();
    expect(pickParam({ limit: null }, 'limit')).toBeUndefined();
    expect(pickParam({ limit: 0 }, 'limit')).toBe(0);
    expect(pickParam({ flag: false }, 'flag')).toBe(false);
    expect(pickParam(undefined, 'q')).toBeUndefined();
  });
});

describe('Venue parameters', () => {
  test('GET /venues reads an alias when the primary parameter is empty and defaults an empty limit to 20', async () => {
    const calls = captureOptions(venuesService, 'getVenues', emptyPage);
    const res = await callRoute(venuesRouter, '/venues', '/', {
      search: '',
      q: 'anthropology',
      sortBy: '',
      sort_by: 'name',
      country: '',
      country_code: 'BR',
      language: '',
      lang: 'pt',
      sjr_best_quartile: '',
      quartile: 'Q1',
      limit: ''
    });
    expect(res.statusCode).toBe(200);
    const [options] = calls[0];
    expect(options).toMatchObject({
      search: 'anthropology',
      sortBy: 'name',
      country: 'BR',
      language: 'pt',
      sjr_best_quartile: 'Q1',
      limit: 20,
      offset: 0
    });
  });

  test('GET /venues/{id}/works reads the sort and citation aliases when the primary is empty', async () => {
    const calls = captureOptions(venuesService, 'getVenueWorks', emptyPage);
    const res = await callRoute(venuesRouter, '/venues/5/works', '/:id/works', {
      sort_by: '',
      sortBy: 'cited_by_count',
      sort_order: '',
      sortOrder: 'asc',
      cited_by_min: '',
      citation_count_min: '3',
      limit: ''
    }, { id: '5' });
    expect(res.statusCode).toBe(200);
    const [id, options] = calls[0];
    expect(id).toBe(5);
    expect(options).toMatchObject({ sort_by: 'cited_by_count', sort_order: 'asc', cited_by_min: '3', limit: 20 });
  });

  test('GET /venues/search trims q, rejects a blank one and validates page', async () => {
    const calls = captureOptions(venuesService, 'searchVenues', emptyPage);
    expect((await callRoute(venuesRouter, '/venues/search', '/search', { q: '  mana  ', page: '2' })).statusCode).toBe(200);
    expect(calls[0][0]).toBe('mana');
    expect(calls[0][1]).toMatchObject({ page: 2, limit: 20, offset: 20 });
    expect((await callRoute(venuesRouter, '/venues/search', '/search', { q: '   ' })).statusCode).toBe(400);
    expect((await callRoute(venuesRouter, '/venues/search', '/search', { q: 'mana', page: 'x' })).statusCode).toBe(400);
  });
});

describe('Venue listing', () => {
  const fakeVenueDb = ({ failCount = false, keyedRows = [{ id: 3 }], tailRows = [] } = {}) => {
    const statements = [];
    stubMethod(sequelize, 'query', async (sql, { replacements } = {}) => {
      statements.push({ sql, replacements });
      if (sql.includes('SELECT v.id') && sql.includes('LIMIT :lim OFFSET :off')) {
        return / IS NULL\s+ORDER BY/.test(sql) ? tailRows : keyedRows;
      }
      if (sql.includes('IS NOT NULL') && sql.includes('COUNT(*) AS total')) return [{ total: 0 }];
      if (sql.includes('COUNT(*) AS total FROM venues v')) {
        if (failCount) throw statementTimeout();
        return [{ total: 40 }];
      }
      if (sql.includes('WHERE v.id IN (:venueIds)')) {
        return replacements.venueIds.map((id) => ({ id, name: `Venue ${id}`, first_publish_year: 1923, total_score: 1 }));
      }
      return [];
    });
    return statements;
  };

  test('LIKE wildcards in the search term match themselves and the echoed term is trimmed', async () => {
    trackCache();
    const statements = fakeVenueDb();
    const result = await venuesService.getVenues({ search: ' 50%_off\\ ', limit: 20 });
    const page = statements.find(({ sql }) => sql.includes('SELECT v.id'));
    expect(page.replacements.term).toBe('%50\\%\\_off\\\\%');
    expect(result.meta.filters.search).toBe('50%_off\\');
  });

  test('a blank search adds no condition and is not echoed', async () => {
    trackCache();
    const statements = fakeVenueDb();
    const result = await venuesService.getVenues({ search: '   ', limit: 20 });
    expect(statements.some(({ sql }) => sql.includes('LIKE :term'))).toBe(false);
    expect(result.meta.filters).toBeUndefined();
  });

  test('an indexed key asked against its index direction mirrors the whole order', () => {
    expect(resolveVenueListOrder('cited_by_count', 'ASC').orderSql).toBe('v.cited_by_count ASC, v.total_score ASC, v.id DESC');
    expect(resolveVenueListOrder('score', 'ASC').orderSql).toBe('v.total_score ASC, v.id DESC');
    expect(resolveVenueListOrder('ranking', 'ASC').orderSql).toBe('v.total_score ASC, v.id DESC');
    const oldestDesc = resolveVenueListOrder('oldest', 'DESC');
    expect(oldestDesc.orderSql).toBe('v.coverage_start_year DESC, v.total_score ASC, v.id DESC');
    expect(oldestDesc.nullsLastField).toBeNull();
    const newestAsc = resolveVenueListOrder('newest', 'ASC');
    expect(newestAsc.orderSql).toBe('v.coverage_end_year ASC, v.total_score ASC, v.id DESC');
    expect(newestAsc.tiebreakSql).toBe('v.total_score ASC, v.id DESC');
    expect(newestAsc.nullsLastField).toBe('v.coverage_end_year');
    expect(resolveVenueListOrder('impact_factor', 'ASC').orderSql).toBe('v.impact_factor ASC, v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('works_count', 'ASC').orderSql).toBe('v.works_count ASC, v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('cited_by_count', 'DESC').orderSql).toBe('v.cited_by_count DESC, v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('oldest').orderSql).toBe('v.coverage_start_year ASC, v.total_score DESC, v.id ASC');
  });

  test('the undated tail of a mirrored ascending sort keeps the mirrored tiebreak', async () => {
    trackCache();
    const statements = fakeVenueDb({ keyedRows: [], tailRows: [{ id: 8 }] });
    const result = await venuesService.getVenues({ sortBy: 'newest', sortOrder: 'ASC', limit: 25, offset: 0 });
    const pages = statements.filter(({ sql }) => sql.includes('SELECT v.id') && sql.includes('LIMIT :lim'));
    expect(pages[0].sql).toContain('ORDER BY v.coverage_end_year ASC, v.total_score ASC, v.id DESC');
    expect(pages[1].sql).toContain('v.coverage_end_year IS NULL');
    expect(pages[1].sql).toContain('ORDER BY v.total_score ASC, v.id DESC');
    expect(result.data.map((venue) => venue.id)).toEqual([8]);
    expect(result.meta.sort).toEqual({ by: 'newest', order: 'ASC' });
  });

  test('a page whose total is an estimate is cached no longer than the estimate', async () => {
    const writes = trackCache();
    fakeVenueDb({ failCount: true });
    stubMethod(homepageStats, 'getTotal', (key, fallback) => (key === 'total_venues' ? 467581 : fallback));
    const result = await venuesService.getVenues({ limit: 20 });
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(writes.find(({ key }) => key.startsWith('venues:list:v13:')).ttl).toBe(600);
    await venuesService.searchVenues('mana', { limit: 20 });
    expect(writes.find(({ key }) => key.startsWith('venues:search:v11:')).ttl).toBe(600);
  });

  test('an exact page keeps its full lifetime', async () => {
    const writes = trackCache();
    fakeVenueDb();
    await venuesService.getVenues({ limit: 20 });
    expect(writes.find(({ key }) => key.startsWith('venues:list:v13:')).ttl).toBe(7200);
  });

  test('first_publish_year is read and exposed next to the coverage years', async () => {
    trackCache();
    const statements = fakeVenueDb();
    const result = await venuesService.getVenues({ limit: 20 });
    expect(statements.find(({ sql }) => sql.includes('WHERE v.id IN (:venueIds)')).sql).toContain('v.first_publish_year');
    expect(result.data[0].first_publish_year).toBe(1923);
    expect(formatVenueListItem({ id: 1 }).first_publish_year).toBeNull();
    expect(formatVenueDetails({ id: 1, first_publish_year: '1871' }, {}).first_publish_year).toBe(1871);
  });

  test('top authors rank by the best AUTHOR position, undefined positions last', async () => {
    const statements = [];
    stubMethod(sequelize, 'query', async (sql) => {
      statements.push(sql);
      return [{ person_id: 4, works_count: 2, best_position: null, is_corresponding: 0, name: 'Editor' }];
    });
    const authors = await venuesService._loadTopAuthors(5, 10);
    expect(statements[0]).toContain("MIN(CASE WHEN a.role = 'AUTHOR' THEN a.position END) AS best_position");
    expect(statements[0]).toContain("ORDER BY works_count DESC, MIN(CASE WHEN a.role = 'AUTHOR' THEN a.position END) IS NULL, best_position ASC");
    expect(statements[0]).toContain('ranked.best_position IS NULL, ranked.best_position ASC');
    expect(authors[0].best_position).toBeNull();
  });

  test('venue detail is cached under the bumped key', async () => {
    const writes = trackCache();
    stubMethod(sequelize, 'query', async (sql) => (sql.includes('WHERE v.id IN (:venueIds)') ? [{ id: 5, name: 'V' }] : []));
    await venuesService.getVenueById(5);
    expect(writes.map(({ key }) => key.split(':').slice(0, 3).join(':'))).toEqual(['venue:v13:5']);
  });
});

describe('Institution parameters', () => {
  test('GET /institutions reads an alias when the primary parameter is empty', async () => {
    const calls = captureOptions(orgsService, 'getOrganizations', emptyPage);
    const res = await callRoute(orgsRouter, '/institutions', '/', {
      search: '',
      q: 'toronto',
      country: '',
      country_code: 'CA',
      cited_by_min: '',
      citation_count_min: '10',
      sort_by: '',
      sortBy: 'name',
      limit: ''
    });
    expect(res.statusCode).toBe(200);
    expect(calls[0][0]).toMatchObject({ search: 'toronto', country: 'CA', cited_by_min: '10', sort_by: 'name' });
    expect(calls[0][0].limit).toBeUndefined();
  });

  test('institution ids are parsed before they reach the service', async () => {
    const detail = captureOptions(orgsService, 'getOrganizationById', { data: { id: 7 } });
    const works = captureOptions(orgsService, 'getOrganizationWorks', emptyPage);
    const funded = captureOptions(orgsService, 'getOrganizationFundedWorks', emptyPage);
    await callRoute(orgsRouter, '/institutions/007', '/:id', { include_works: '' }, { id: '007' });
    await callRoute(orgsRouter, '/institutions/+7/works', '/:id/works', { sort_by: '', sortBy: 'id' }, { id: '+7' });
    await callRoute(orgsRouter, '/institutions/7/funded-works', '/:id/funded-works', {}, { id: '7' });
    expect(detail[0][0]).toBe(7);
    expect(detail[0][1].include_works).toBeUndefined();
    expect(works[0][0]).toBe(7);
    expect(works[0][1].sort_by).toBe('id');
    expect(funded[0][0]).toBe(7);
  });
});

describe('Institution listing', () => {
  const fakeOrgDb = ({ countError = null, pageError = null } = {}) => {
    const statements = [];
    stubMethod(sequelize, 'query', async (sql, { replacements } = {}) => {
      statements.push({ sql, replacements });
      if (sql.includes('COUNT(*) AS total FROM organizations o')) {
        if (countError) throw countError;
        return [{ total: 2 }];
      }
      if (sql.includes('LIMIT :limit OFFSET :offset')) {
        if (pageError) throw pageError;
        return [{ id: 1, name: 'University of Toronto', publication_count: 10 }];
      }
      return [];
    });
    return statements;
  };

  test('meta.sort reports the order applied', () => {
    expect(orgsService.resolveListSort({ sort_by: 'relevance', sort_order: 'ASC' }, 'university'))
      .toMatchObject({ by: 'relevance', order: 'DESC' });
    expect(orgsService.resolveListSort({ sort_by: 'relevance' }, '')).toMatchObject({ by: 'works_count', order: 'DESC' });
    expect(orgsService.resolveListSort({ sort_by: 'relevance', sort_order: 'ASC' }, '')).toMatchObject({ by: 'works_count', order: 'ASC' });
    expect(orgsService.resolveListSort({}, 'toronto')).toMatchObject({ by: 'relevance', order: 'DESC' });
    expect(orgsService.resolveListSort({ sort_by: 'name' }, 'toronto')).toMatchObject({ by: 'name', order: 'ASC' });
  });

  test('a relevance sort without a term orders by works and reads no relevance', async () => {
    trackCache();
    const statements = fakeOrgDb();
    const result = await orgsService.getOrganizations({ sort_by: 'relevance' });
    const page = statements.find(({ sql }) => sql.includes('LIMIT :limit OFFSET :offset')).sql;
    expect(page).toContain('ORDER BY o.publication_count DESC, o.id ASC');
    expect(page).not.toContain('AS relevance');
    expect(result.meta.sort).toEqual({ by: 'works_count', order: 'DESC' });
  });

  test('a count over budget is an estimate, remembered as one, and its page is cached ten minutes at most', async () => {
    const writes = trackCache();
    fakeOrgDb({ countError: statementTimeout() });
    stubMethod(homepageStats, 'getTotal', (key, fallback) => (key === 'total_organizations' ? 1078997 : fallback));
    const result = await orgsService.getOrganizations({ search: 'university' });
    expect(result.pagination.total).toBe(1078997);
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(writes.find(({ key }) => key.startsWith('organization:count:v1:'))).toMatchObject({ ttl: 600, value: { total: 1078997, exact: false } });
    expect(writes.find(({ key }) => key.startsWith('organizations:v8:')).ttl).toBe(600);
  });

  test('a count that fails for another reason is an error, not an estimate', async () => {
    const writes = trackCache();
    fakeOrgDb({ countError: new Error('connect ECONNREFUSED') });
    let failure = null;
    await orgsService.getOrganizations({ search: 'university' }).catch((error) => { failure = error; });
    expect(failure && failure.message).toBe('connect ECONNREFUSED');
    expect(writes).toEqual([]);
  });

  test('a page over budget is a flagged empty page that is never cached', async () => {
    const writes = trackCache();
    const statements = fakeOrgDb({ pageError: statementTimeout() });
    const result = await orgsService.getOrganizations({ sort_by: 'name', offset: 700000 });
    expect(statements.find(({ sql }) => sql.includes('LIMIT :limit OFFSET :offset')).sql).toContain('max_statement_time=3.5');
    expect(result.data).toEqual([]);
    expect(result.meta).toMatchObject({ page_degraded: true, pagination_total_exact: false });
    expect(writes.filter(({ key }) => key.startsWith('organizations:'))).toEqual([]);
  });

  test('the elapsed time is measured per response and never cached', async () => {
    const writes = trackCache();
    fakeOrgDb();
    const result = await orgsService.getOrganizations({});
    expect(typeof result.performance.elapsed_ms).toBe('number');
    const stored = writes.find(({ key }) => key.startsWith('organizations:v8:'));
    expect(stored.ttl).toBe(14400);
    expect(stored.value.performance).toEqual({ engine: 'MariaDB', query_type: 'list' });
    stubResolved(cacheService, 'get', stored.value);
    const replay = await orgsService.getOrganizations({});
    expect(typeof replay.performance.elapsed_ms).toBe('number');
    expect(replay.performance.engine).toBe('MariaDB');
  });
});

describe('Institution detail and works', () => {
  test('each relationship list is cut and ordered on its own and the counts are the totals', async () => {
    const statements = [];
    stubMethod(sequelize, 'query', async (sql) => {
      statements.push(sql);
      if (sql.includes('AS parents_count')) return [{ parents_count: 31, children_count: 1709, related_count: 25 }];
      return [
        { bucket: 'parents', id: 1, name: 'A' },
        { bucket: 'children', id: 2, name: 'B' },
        { bucket: 'related', id: 3, name: 'C' }
      ];
    });
    const relationships = await orgsService.getRelationships(2801108);
    const lists = statements.find((sql) => sql.includes('UNION ALL'));
    expect(lists.split('ORDER BY o.name, o.id').length - 1).toBe(3);
    expect(lists.split('LIMIT :cap)').length - 1).toBe(3);
    const shaped = formatOrganizationDetails({ id: 2801108, relationships }).relationships;
    expect(shaped).toMatchObject({ parents_count: 31, children_count: 1709, related_count: 25 });
    expect(shaped.children).toHaveLength(1);
  });

  test('the detail is cached under the bumped key', async () => {
    const writes = trackCache();
    stubMethod(sequelize, 'query', async (sql) => (sql.includes('WHERE o.id = :id') ? [{ id: 7, name: 'Org' }] : []));
    await orgsService.getOrganizationById(7, { include_works: 'false' });
    expect(writes.map(({ key }) => key)).toEqual(['organization:v11:7:1101']);
  });

  test('an ascending year sort puts works without a year last', () => {
    expect(orgsService.buildWorksSort({ sort_by: 'publication_year', sort_order: 'ASC' }).clause)
      .toBe('MAX(p.year) IS NULL, MAX(p.year) ASC, corpus.work_id DESC');
    expect(orgsService.buildWorksSort({}).clause).toBe('MAX(p.year) DESC, corpus.work_id DESC');
  });

  test('author names are capped while the count stays exact', async () => {
    stubMethod(sequelize, 'query', async (sql) => {
      if (sql.includes('FROM authorships a') && sql.includes('INNER JOIN persons p')) {
        return Array.from({ length: 30 }, (_, index) => ({
          work_id: 9, person_id: index + 1, role: 'AUTHOR', position: index + 1, preferred_name: `Person ${index + 1}`
        }));
      }
      if (sql.includes('COUNT(DISTINCT person_id)')) return [{ work_id: 9, total: 2033 }];
      if (sql.includes('w.id IN (:workIds)')) return [{ id: 9, title: 'Nine', publication_id: null, open_access: null }];
      return [];
    });
    const [row] = await orgsService.hydrateCorpusRows([{ work_id: 9 }], orgsService.buildWorkFilters());
    const work = formatAffiliatedWork(row);
    expect(work.authors.total_count).toBe(2033);
    expect(work.authors.author_string.split('; ')).toHaveLength(20);
    expect(work.authors.authors_preview).toEqual(['Person 1', 'Person 2', 'Person 3']);
  });

  test('open access and peer review are unknown without a shown publication', () => {
    const missing = formatAffiliatedWork({ id: 1 });
    expect(missing.open_access).toBeNull();
    expect(missing.peer_reviewed).toBeNull();
    expect(missing.publication.open_access).toBeNull();
    const shown = formatAffiliatedWork({ id: 1, publication_id: 5, open_access: 0, peer_reviewed: 1 });
    expect(shown.open_access).toBe(false);
    expect(shown.peer_reviewed).toBe(true);
  });

  test('institution work listings are cached under the bumped keys', async () => {
    const writes = trackCache();
    stubMethod(sequelize, 'query', async (sql) => {
      if (sql.includes('FROM organizations')) return [{ 1: 1 }];
      if (sql.includes('COUNT(*) AS total FROM (SELECT DISTINCT')) return [{ total: 0 }];
      return [];
    });
    await orgsService.getOrganizationWorks(7, {});
    await orgsService.getOrganizationFundedWorks(7, {});
    expect(writes.map(({ key }) => key.split(':').slice(0, 4).join(':'))).toEqual([
      'organization:7:works:v6',
      'organization:7:funded:v6'
    ]);
  });
});
