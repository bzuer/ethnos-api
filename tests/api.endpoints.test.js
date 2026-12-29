

process.env.NODE_ENV = 'test';
process.env.TEST_FAST = '1';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';
process.env.INTERNAL_ACCESS_KEY = process.env.INTERNAL_ACCESS_KEY || 'test-internal-key';
process.env.SECURITY_ACCESS_KEY = process.env.SECURITY_ACCESS_KEY || 'test-security-key';

const assert = require('node:assert/strict');
const { createMockReq, createMockRes, withResponseFormatter } = require('./helpers/mock-express');
const { invokeRouter } = require('./helpers/router-invoke');

const healthRouter = require('../src/routes/health');
const worksRouter = require('../src/routes/works');
const publicationsRouter = require('../src/routes/publications');
const personsRouter = require('../src/routes/persons');
const orgsRouter = require('../src/routes/organizations');
const venuesRouter = require('../src/routes/venues');
const searchRouter = require('../src/routes/search');
const citationsRouter = require('../src/routes/citations');
const collaborationsRouter = require('../src/routes/collaborations');
const coursesRouter = require('../src/routes/courses');
const instructorsRouter = require('../src/routes/instructors');
const bibliographyRouter = require('../src/routes/bibliography');
const securityRouter = require('../src/routes/security');
const dashboardRouter = require('../src/routes/dashboard');

const worksService = require('../src/services/works.service');
const publicationsService = require('../src/services/publications.service');
const personsService = require('../src/services/persons.service');
const orgsService = require('../src/services/organizations.service');
const venuesService = require('../src/services/venues.service');
const searchService = require('../src/services/search.service');
const citationsService = require('../src/services/citations.service');
const collaborationsService = require('../src/services/collaborations.service');
const coursesService = require('../src/services/courses.service');
const instructorsService = require('../src/services/instructors.service');
const bibliographyService = require('../src/services/bibliography.service');
const restoreStack = [];

const pageMeta = (page = 1, limit = 10, total = 2) => ({
  page,
  limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / limit)),
  hasNext: page * limit < total,
  hasPrev: page > 1,
});

const restoreStubs = () => {
  while (restoreStack.length > 0) {
    const restore = restoreStack.pop();
    restore();
  }
};

const stubMethod = (target, methodName, replacement) => {
  const original = target[methodName];
  target[methodName] = replacement;
  restoreStack.push(() => {
    target[methodName] = original;
  });
};

const stubResolved = (target, methodName, value) => {
  stubMethod(target, methodName, async () => value);
};

afterEach(() => {
  restoreStubs();
});

describe('Health', () => {
  test('GET /health/liveness returns alive', async () => {
    const req = createMockReq({ method: 'GET', path: '/health/liveness' });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: healthRouter, method: 'get', path: '/liveness', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toHaveProperty('alive', true);
  });

});

describe('Works', () => {
  test('GET /works returns paginated list with match_mode meta', async () => {
    stubResolved(worksService, 'getWorks', {
      data: [
        { id: 1, title: 'Sample Work', type: 'ARTICLE', authors_preview: [], venue: { name: 'Test' }, publication_year: 2020, data_source: 'TEST' },
        { id: 2, title: 'Another Work', type: 'BOOK', authors_preview: [], venue: { name: 'Test' }, publication_year: 2019, data_source: 'TEST' },
      ],
      pagination: pageMeta(1, 10, 2),
      performance: { engine: 'mock', query_type: 'list', match_mode: 'any_publication', elapsed_ms: 1 },
    });

    const req = createMockReq({ method: 'GET', path: '/works', query: { limit: 10 } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: worksRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('success');
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body).toHaveProperty('pagination');
    expect(res.body.meta).toHaveProperty('match_mode', 'any_publication');
  });

  test('GET /works/:id returns work object', async () => {
    stubResolved(worksService, 'getWorkById', { data: { id: 123, title: 'Work 123' }, meta: { degraded_blocks: ['citations'] } });
    const req = createMockReq({ method: 'GET', path: '/works/123', params: { id: '123' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: worksRouter, method: 'get', path: '/:id', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toHaveProperty('id', 123);
    expect(res.body.meta.degraded_blocks).toEqual(['citations']);
  });
});

describe('Publications', () => {
  test('GET /publications returns paginated list', async () => {
    stubResolved(publicationsService, 'getPublications', {
      data: [
        { id: 11, work_id: 7, doi: '10.1234/foo', title: 'Sample publication', type: 'ARTICLE', publication_year: 2024 },
        { id: 12, work_id: 8, doi: '10.1234/bar', title: 'Another publication', type: 'BOOK', publication_year: 2023 }
      ],
      pagination: pageMeta(1, 10, 2),
      meta: { engine: 'mock', elapsed_ms: 1 }
    });

    const req = createMockReq({ method: 'GET', path: '/publications', query: { limit: 10 } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: publicationsRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('success');
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0]).toHaveProperty('id', 11);
    expect(res.body.data[0]).toHaveProperty('work_id', 7);
    expect(res.body).toHaveProperty('pagination');
  });

  test('GET /publications honours the venue filter without a query term', async () => {
    let captured = null;
    stubMethod(publicationsService, 'getPublications', async (filters) => {
      captured = filters;
      return {
        data: [],
        pagination: pageMeta(1, 10, 0),
        meta: { engine: 'MariaDB', elapsed_ms: 0 }
      };
    });

    const req = createMockReq({
      method: 'GET',
      path: '/publications',
      query: { venue: 'mana', year_from: '1990' }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: publicationsRouter, method: 'get', path: '/', req, res });

    expect(res.statusCode).toBe(200);
    expect(captured).not.toBeNull();
    expect(captured.venue).toBe('mana');
    expect(captured.year_from).toBe('1990');
    expect(captured.q).toBeUndefined();
  });

  test('GET /publications/:id returns the publication payload with siblings', async () => {
    stubResolved(publicationsService, 'getPublicationById', { data: {
      id: 42,
      identifiers: { doi: '10.5678/x' },
      publication_year: 2022,
      work: { id: 7, title: 'Parent work', authors: [], subjects: [] },
      siblings: [
        { id: 41, doi: '10.5678/x-prev', publication_year: 2018, _links: { self: '/publications/41' } }
      ],
      files: []
    } });

    const req = createMockReq({
      method: 'GET',
      path: '/publications/42',
      params: { id: '42' }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: publicationsRouter, method: 'get', path: '/:id', req, res });

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toHaveProperty('id', 42);
    expect(res.body.data).toHaveProperty('work');
    expect(res.body.data.work).toHaveProperty('id', 7);
    expect(Array.isArray(res.body.data.siblings)).toBe(true);
    expect(res.body.data.siblings).toHaveLength(1);
  });

  test('GET /publications/:id returns 404 when the publication does not exist', async () => {
    stubResolved(publicationsService, 'getPublicationById', null);

    const req = createMockReq({
      method: 'GET',
      path: '/publications/999999',
      params: { id: '999999' }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: publicationsRouter, method: 'get', path: '/:id', req, res });

    expect(res.statusCode).toBe(404);
    expect(res.body.status).toBe('error');
  });

  test('GET /publications/:id rejects non-integer id', async () => {
    const req = createMockReq({
      method: 'GET',
      path: '/publications/not-a-number',
      params: { id: 'not-a-number' }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: publicationsRouter, method: 'get', path: '/:id', req, res });

    expect(res.statusCode).toBe(400);
    expect(res.body.status).toBe('error');
  });

  test('DOI resolver delegates to publicationsController.getPublicationByDoi', async () => {
    const publicationsController = require('../src/controllers/publications.controller');
    let captured = null;
    stubMethod(publicationsService, 'getPublicationByDoi', async (doi, options) => {
      captured = { doi, options };
      return { data: { id: 4242, identifiers: { doi }, work: { id: 7, title: 'Parent' } } };
    });

    const req = createMockReq({
      method: 'GET',
      path: '/10.4324/9781003371694',
      params: { doi: '10.4324/9781003371694' },
      query: {}
    });
    const res = withResponseFormatter(req, createMockRes());
    await publicationsController.getPublicationByDoi(req, res, () => {});

    expect(captured).not.toBeNull();
    expect(captured.doi).toBe('10.4324/9781003371694');
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toHaveProperty('id', 4242);
    expect(res.body.data.identifiers).toHaveProperty('doi', '10.4324/9781003371694');
  });

  test('DOI resolver returns 404 when the publication is not found', async () => {
    const publicationsController = require('../src/controllers/publications.controller');
    stubResolved(publicationsService, 'getPublicationByDoi', null);

    const req = createMockReq({
      method: 'GET',
      path: '/10.0000/missing',
      params: { doi: '10.0000/missing' },
      query: {}
    });
    const res = withResponseFormatter(req, createMockRes());
    await publicationsController.getPublicationByDoi(req, res, () => {});

    expect(res.statusCode).toBe(404);
    expect(res.body.status).toBe('error');
  });
});

describe('Persons', () => {
  test('GET /persons returns paginated list', async () => {
    stubResolved(personsService, 'getPersons', {
      data: [{ id: 1, preferred_name: 'Test', metrics: { works_count: 0 } }],
      pagination: pageMeta(1, 10, 1),
      performance: { engine: 'mock', elapsed_ms: 1 },
    });
    const req = createMockReq({ method: 'GET', path: '/persons', query: { limit: 10 } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: personsRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('GET /persons/:id returns person', async () => {
    stubResolved(personsService, 'getPersonById', { id: 7, preferred_name: 'Jane Doe' });
    const req = createMockReq({ method: 'GET', path: '/persons/7', params: { id: '7' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: personsRouter, method: 'get', path: '/:id', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toHaveProperty('id', 7);
  });
});

describe('Organizations', () => {
  test('GET /institutions returns list with sort meta', async () => {
    stubResolved(orgsService, 'getOrganizations', {
      data: [{ id: 1, name: 'Test University', identifiers: { ror_id: 'RORX' }, metrics: { works_count: 0 } }],
      pagination: pageMeta(1, 20, 1),
      performance: { engine: 'mock' },
      meta: { sort: { by: 'works_count', order: 'DESC' }, source: 'organizations' },
    });
    const req = createMockReq({ method: 'GET', path: '/institutions', query: { sort_by: 'works_count' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.meta.sort).toMatchObject({ by: 'works_count', order: 'DESC' });
  });

  test('GET /institutions rejects an invalid sort_by', async () => {
    const req = createMockReq({ method: 'GET', path: '/institutions', query: { sort_by: 'bogus' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(400);
  });

  test('GET /institutions/:id returns details', async () => {
    stubResolved(orgsService, 'getOrganizationById', { data: { id: 1, name: 'Test University', metrics: { works_count: 10 } } });
    const req = createMockReq({ method: 'GET', path: '/institutions/1', params: { id: '1' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/:id', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toHaveProperty('id', 1);
  });

  test('GET /institutions/:id 404 when absent', async () => {
    stubResolved(orgsService, 'getOrganizationById', null);
    const req = createMockReq({ method: 'GET', path: '/institutions/9', params: { id: '9' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/:id', req, res });
    expect(res.statusCode).toBe(404);
  });

  test('GET /institutions/:id/works returns affiliated works', async () => {
    stubResolved(orgsService, 'getOrganizationWorks', {
      data: [{ id: 7, title: 'A Work', cited_by_count: 3 }],
      pagination: pageMeta(1, 20, 1),
      meta: { match_mode: 'affiliation', sort: { by: 'publication_year', order: 'DESC' } },
    });
    const req = createMockReq({ method: 'GET', path: '/institutions/1/works', params: { id: '1' }, query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/:id/works', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.meta.match_mode).toBe('affiliation');
  });

  test('GET /institutions/:id/funded-works returns funded works', async () => {
    stubResolved(orgsService, 'getOrganizationFundedWorks', {
      data: [{ id: 8, title: 'Funded Work', grant_number: 'G-1' }],
      pagination: pageMeta(1, 20, 1),
      meta: { match_mode: 'funder', sort: { by: 'publication_year', order: 'DESC' } },
    });
    const req = createMockReq({ method: 'GET', path: '/institutions/1/funded-works', params: { id: '1' }, query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: orgsRouter, method: 'get', path: '/:id/funded-works', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.meta.match_mode).toBe('funder');
  });
});

describe('Venues', () => {
  test('GET /venues returns list', async () => {
    stubResolved(venuesService, 'getVenues', {
      data: [{ id: 1, name: 'Journal of Tests', type: 'JOURNAL', works_count: 0 }],
      pagination: { total: 1, limit: 20, offset: 0, pages: 1 },
      meta: { engine: 'mock' },
    });
    const req = createMockReq({ method: 'GET', path: '/venues', query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: venuesRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('GET /venues accepts q as an alias of search and a lower-case type', async () => {
    let captured = null;
    stubMethod(venuesService, 'getVenues', async (options) => {
      captured = options;
      return { data: [], pagination: pageMeta(1, 20, 0), meta: { source: 'venues' } };
    });
    const req = createMockReq({ method: 'GET', path: '/venues', query: { q: 'anthropology', type: 'journal' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: venuesRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(captured.search).toBe('anthropology');
    expect(captured.type).toBe('JOURNAL');
  });

  test('GET /venues/:id/works forwards the service meta', async () => {
    stubResolved(venuesService, 'getVenueWorks', {
      data: [{ id: 10, publication_id: 101, venue_publications_count: 2 }],
      pagination: pageMeta(1, 20, 1),
      meta: { match_mode: 'any_publication' }
    });
    const req = createMockReq({ method: 'GET', path: '/venues/5/works', params: { id: '5' }, query: { year: '1999' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: venuesRouter, method: 'get', path: '/:id/works', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.meta.match_mode).toBe('any_publication');
    expect(res.body.meta.filters).toEqual({ year: 1999 });
  });
});

describe('Venue per-work reads', () => {
  const { sequelize } = require('../src/models');
  const cacheService = require('../src/services/cache.service');
  const { formatVenueDetails, buildPublicationSummary } = require('../src/dto/venue.dto');

  const fakeVenueDb = () => {
    const statements = [];
    stubResolved(cacheService, 'get', null);
    stubResolved(cacheService, 'set', true);
    stubMethod(sequelize, 'query', async (sql) => {
      statements.push(sql);
      if (sql.includes('SELECT id FROM venues')) return [{ id: 5 }];
      if (sql.includes('COUNT(DISTINCT p.work_id) AS total')) return [{ total: 2 }];
      if (sql.includes('GROUP BY p.work_id')) {
        return [{ work_id: 10, venue_publications_count: 2 }, { work_id: 11, venue_publications_count: 1 }];
      }
      if (sql.includes('p.work_id IN')) {
        return [
          { publication_id: 101, work_id: 10, type: 'ARTICLE', year: 1999 },
          { publication_id: 100, work_id: 10, type: 'ARTICLE', year: 1999 },
          { publication_id: 200, work_id: 11, type: 'BOOK', year: 2001 }
        ];
      }
      if (sql.includes('FROM works w')) {
        return [
          { id: 10, title: 'Twice ingested', citation_count: 7, reference_count: 3 },
          { id: 11, title: 'Once', citation_count: 1, reference_count: 0 }
        ];
      }
      if (sql.includes('ROW_NUMBER()')) {
        return [{ work_id: 10, person_id: 1, role: 'AUTHOR', position: 1, name: 'Ana' }];
      }
      if (sql.includes('COUNT(DISTINCT person_id)')) return [{ work_id: 10, total: 4 }, { work_id: 11, total: 0 }];
      return [];
    });
    return statements;
  };

  test('/venues/{id}/works lists each work once, counts distinct works and shows its latest publication', async () => {
    const statements = fakeVenueDb();
    const result = await venuesService.getVenueWorks(5, { page: 1, limit: 20, offset: 0 });
    expect(result.pagination.total).toBe(2);
    expect(result.meta.match_mode).toBe('any_publication');
    expect(result.data.map((row) => row.id)).toEqual([10, 11]);
    expect(result.data[0].publication_id).toBe(101);
    expect(result.data[0].venue_publications_count).toBe(2);
    expect(result.data[0].author_count).toBe(4);
    expect(result.data[0].cited_by_count).toBe(7);
    const pageSql = statements.find((sql) => sql.includes('GROUP BY p.work_id'));
    expect(pageSql).toContain('MAX(p.year) DESC, p.work_id DESC');
    expect(statements.some((sql) => /COUNT\(\*\) AS total\s+FROM publications/.test(sql))).toBe(false);
  });

  test('publication_summary counts distinct works whatever the include flags', () => {
    const summary = buildPublicationSummary(
      { works_count: 1349, publications_count: 1505, oa_works_count: 96, first_year: 1972, latest_year: 2026 },
      [{ year: 2026, works_count: 31, oa_works_count: 5 }]
    );
    expect(summary.total_works_count).toBe(1349);
    expect(summary.total_publications_count).toBe(1505);
    expect(summary.open_access_percentage).toBe(7.1);
    expect(summary.first_publication_year).toBe(1972);
    expect(summary.publication_trend).toEqual([{ year: 2026, works_count: 31, oa_works_count: 5 }]);
    const unknown = buildPublicationSummary(null, []);
    expect(unknown.total_works_count).toBe(null);
    expect(unknown.open_access_percentage).toBe(null);
    const empty = buildPublicationSummary({ works_count: 0, publications_count: 0, oa_works_count: 0 }, []);
    expect(empty.total_works_count).toBe(0);
    expect(empty.open_access_percentage).toBe(null);
  });

  test('venue detail keeps top_publications and its summary without yearly stats', () => {
    const detail = formatVenueDetails(
      { id: 5, name: 'V', publication_stats: { works_count: 3, publications_count: 4, oa_works_count: 3 }, yearly_stats: [] },
      { includeYearlyStats: false }
    );
    expect(detail.top_publications).toEqual([]);
    expect(detail.publication_summary.total_works_count).toBe(3);
    expect(detail.publication_summary.open_access_percentage).toBe(100);
    expect('yearly_stats' in detail).toBe(false);
  });
});

describe('Venue listing access paths', () => {
  const { sequelize } = require('../src/models');
  const cacheService = require('../src/services/cache.service');
  const homepageStats = require('../src/services/homepageStats.service');
  const { resolveVenueListOrder } = venuesService;

  const statementTimeout = () => Object.assign(
    new Error('Query execution was interrupted (max_statement_time exceeded)'),
    { errno: 1969 }
  );

  const fakeVenueList = ({ failPage = false, failCount = false, keyedRows = [{ id: 3 }, { id: 2 }], nonNullTotal = 0, tailRows = [] } = {}) => {
    const writes = [];
    const statements = [];
    stubMethod(cacheService, 'get', async () => null);
    stubMethod(cacheService, 'set', async (key) => { writes.push(key); return true; });
    stubMethod(sequelize, 'query', async (sql, { replacements } = {}) => {
      statements.push({ sql, replacements });
      if (sql.includes('SELECT v.id') && sql.includes('LIMIT :lim OFFSET :off')) {
        if (failPage) throw statementTimeout();
        return / IS NULL\s+ORDER BY/.test(sql) ? tailRows : keyedRows;
      }
      if (sql.includes('IS NOT NULL') && sql.includes('COUNT(*) AS total')) return [{ total: nonNullTotal }];
      if (sql.includes('COUNT(*) AS total FROM venues v')) {
        if (failCount) throw statementTimeout();
        return [{ total: 465320 }];
      }
      if (sql.includes('WHERE v.id IN (:venueIds)')) {
        return replacements.venueIds.map((id) => ({ id, name: `Venue ${id}`, type: 'JOURNAL', total_score: 1 }));
      }
      return [];
    });
    return { writes, statements };
  };

  const pageStatements = (statements) => statements
    .filter(({ sql }) => sql.includes('SELECT v.id') && sql.includes('LIMIT :lim OFFSET :off'))
    .map(({ sql }) => sql);

  test('the default order is the one idx_venues_total_score serves, and every order ends with the id', () => {
    expect(resolveVenueListOrder().orderSql).toBe('v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('ranking').orderSql).toBe('v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('cited_by_count').orderSql).toBe('v.cited_by_count DESC, v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('newest').orderSql).toBe('v.coverage_end_year DESC, v.total_score DESC, v.id ASC');
    expect(resolveVenueListOrder('newest').nullsLastField).toBe(null);
    const oldest = resolveVenueListOrder('oldest');
    expect(oldest.order).toBe('ASC');
    expect(oldest.orderSql).toBe('v.coverage_start_year ASC, v.total_score DESC, v.id ASC');
    expect(oldest.nullsLastField).toBe('v.coverage_start_year');
    expect(resolveVenueListOrder('id').orderSql).toBe('v.id ASC');
    expect(resolveVenueListOrder('bogus').by).toBe('score');
    for (const key of ['score', 'cited_by_count', 'works_count', 'newest', 'oldest', 'name', 'impact_factor']) {
      const { orderSql } = resolveVenueListOrder(key);
      expect(orderSql).not.toContain('COALESCE');
      expect(orderSql).not.toContain('v.name ASC, v.id');
      expect(orderSql.endsWith('v.id ASC')).toBe(true);
    }
  });

  test('GET /venues pages the index order and counts once under its own budget', async () => {
    const { writes, statements } = fakeVenueList();
    const result = await venuesService.getVenues({ limit: 20 });
    const [page] = pageStatements(statements);
    expect(page).toContain('ORDER BY v.total_score DESC, v.id ASC');
    expect(page).toContain('max_statement_time=3.5');
    const count = statements.find(({ sql }) => sql.includes('COUNT(*) AS total FROM venues v'));
    expect(count.sql).toContain('max_statement_time=2 ');
    expect('lim' in count.replacements).toBe(false);
    expect(result.data.map((venue) => venue.id)).toEqual([3, 2]);
    expect(result.pagination.total).toBe(465320);
    expect(result.meta.pagination_total_exact).toBe(true);
    expect(writes.some((key) => key.startsWith('venues:count:v1:'))).toBe(true);
    expect(writes.some((key) => key.startsWith('venues:list:v12:'))).toBe(true);
  });

  test('a count over budget serves the corpus estimate, flagged', async () => {
    fakeVenueList({ failCount: true });
    stubMethod(homepageStats, 'getTotal', (key, fallback) => (key === 'total_venues' ? 467581 : fallback));
    const result = await venuesService.getVenues({ limit: 20 });
    expect(result.data.length).toBe(2);
    expect(result.pagination.total).toBe(467581);
    expect(result.meta.pagination_total_exact).toBe(false);
  });

  test('a page over budget is a flagged empty page that is never cached', async () => {
    const { writes } = fakeVenueList({ failPage: true });
    const result = await venuesService.getVenues({ limit: 20, sortBy: 'cited_by_count' });
    expect(result.data).toEqual([]);
    expect(result.meta.page_degraded).toBe(true);
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(writes.filter((key) => key.startsWith('venues:list:'))).toEqual([]);
    const search = await venuesService.searchVenues('anthropology', { limit: 20 });
    expect(search.meta.page_degraded).toBe(true);
    expect(writes.filter((key) => key.startsWith('venues:search:'))).toEqual([]);
  });

  test('an ascending nullable sort lists the keyed venues first and the rest after them', async () => {
    const { statements } = fakeVenueList({ keyedRows: [], nonNullTotal: 464551, tailRows: [{ id: 7 }, { id: 8 }] });
    const result = await venuesService.getVenues({ sortBy: 'oldest', limit: 25, offset: 465300 });
    const pages = pageStatements(statements);
    expect(pages[0]).toContain('v.coverage_start_year IS NOT NULL');
    expect(pages[0]).toContain('ORDER BY v.coverage_start_year ASC, v.total_score DESC, v.id ASC');
    expect(pages[1]).toContain('v.coverage_start_year IS NULL');
    expect(pages[1]).toContain('ORDER BY v.total_score DESC, v.id ASC');
    const tailStatement = statements.filter(({ sql }) => sql.includes('SELECT v.id')).pop();
    expect(tailStatement.replacements.off).toBe(749);
    expect(tailStatement.replacements.lim).toBe(25);
    expect(result.data.map((venue) => venue.id)).toEqual([7, 8]);
    expect(result.meta.sort).toEqual({ by: 'oldest', order: 'ASC' });
  });
});

describe('Homepage stats snapshot', () => {
  const homepageStats = require('../src/services/homepageStats.service');
  const { HomepageStatsService, retryDelay, STATS_TABLES } = homepageStats;
  const cacheService = require('../src/services/cache.service');

  test('a failed count keeps the last good value and marks the snapshot incomplete', async () => {
    const writes = [];
    stubMethod(cacheService, 'set', async (key, value) => { writes.push(key); return true; });
    const service = new HomepageStatsService();
    service.countTable = async (table) => table.length;
    const first = await service.refresh();
    expect(first.complete).toBe(true);
    expect(writes).toEqual(['homepage:stats:v1']);
    service.countTable = async (table) => {
      if (table === 'works') throw new Error('Query execution was interrupted (max_statement_time exceeded)');
      return table.length + 1;
    };
    const second = await service.refresh();
    expect(second.complete).toBe(false);
    expect(service.getSnapshot().totals.total_works).toBe('works'.length);
    expect(service.getSnapshot().totals.total_venues).toBe('venues'.length + 1);
    expect(writes.length).toBe(1);
  });

  test('a total failure keeps the previous snapshot and a cold one stays null', async () => {
    stubResolved(cacheService, 'set', true);
    const service = new HomepageStatsService();
    service.countTable = async () => { throw new Error('connect ECONNREFUSED'); };
    const cold = await service.refresh();
    expect(cold.complete).toBe(false);
    expect(service.getSnapshot()).toBe(null);
    service.countTable = async () => 1;
    await service.refresh();
    const kept = service.getSnapshot();
    service.countTable = async () => { throw new Error('connect ECONNREFUSED'); };
    await service.refresh();
    expect(service.getSnapshot()).toBe(kept);
  });

  test('retries back off exponentially up to ten minutes and a cached snapshot is restored at boot', async () => {
    expect(retryDelay(1)).toBe(30000);
    expect(retryDelay(2)).toBe(60000);
    expect(retryDelay(5)).toBe(480000);
    expect(retryDelay(6)).toBe(600000);
    const totals = Object.fromEntries(STATS_TABLES.map(([key]) => [key, 1]));
    stubResolved(cacheService, 'get', { totals, collected_at: '2026-12-17T00:00:00.000Z', complete: true });
    const service = new HomepageStatsService();
    await service._restore();
    expect(service.getSnapshot().collected_at).toBe('2026-12-17T00:00:00.000Z');
  });
});

describe('Bounded listings and degraded answers', () => {
  const { sequelize } = require('../src/models');
  const cacheService = require('../src/services/cache.service');
  const homepageStats = require('../src/services/homepageStats.service');
  const { fetchCitingRows, countCitingWorks } = require('../src/utils/citations');

  const statementTimeout = () => Object.assign(
    new Error('Query execution was interrupted (max_statement_time exceeded)'),
    { errno: 1969 }
  );

  const trackCache = () => {
    const writes = [];
    stubMethod(cacheService, 'get', async () => null);
    stubMethod(cacheService, 'set', async (key) => { writes.push(key); return true; });
    return writes;
  };

  const fakeCorpus = ({ corpusSize, failPage = false, failFilteredCount = false }) => {
    const statements = [];
    stubMethod(sequelize, 'query', async (sql, { replacements } = {}) => {
      statements.push({ sql, replacements });
      if (sql.includes('FROM organizations')) return [{ 1: 1 }];
      if (sql.includes('COUNT(*) AS total FROM (SELECT DISTINCT')) return [{ total: corpusSize }];
      if (sql.includes('COUNT(DISTINCT corpus.work_id)')) {
        if (failFilteredCount) throw statementTimeout();
        return [{ total: 40 }];
      }
      if (sql.includes('LIMIT :limit OFFSET :offset')) {
        if (failPage) throw statementTimeout();
        return [{ work_id: 9, publication_id: 90 }, { work_id: 4, publication_id: 40 }];
      }
      if (sql.includes('w.id IN (:workIds)')) return [{ id: 4, title: 'Four' }, { id: 9, title: 'Nine' }];
      return [];
    });
    return statements;
  };

  const pageStatement = (statements) => statements.find(({ sql }) => sql.includes('LIMIT :limit OFFSET :offset')).sql;

  test('institution works select the page from indexes before loading any row', async () => {
    trackCache();
    const statements = fakeCorpus({ corpusSize: 18487 });
    const result = await orgsService.getOrganizationWorks(1, { limit: 25 });
    const page = pageStatement(statements);
    expect(page).not.toContain('JOIN works');
    expect(page).not.toContain('venues');
    expect(result.data.map((work) => work.id)).toEqual([9, 4]);
    expect(result.pagination.total).toBe(18487);
    expect(result.meta.pagination_total_exact).toBe(true);
    expect('grant_number' in result.data[0]).toBe(false);
  });

  test('a citation sort walks the works index only when that reads less than the corpus', async () => {
    const pageSql = async (corpusSize, options) => {
      trackCache();
      const statements = fakeCorpus({ corpusSize });
      await orgsService.getOrganizationWorks(1, { sort_by: 'cited_by_count', ...options });
      const sql = pageStatement(statements);
      restoreStubs();
      return sql;
    };
    expect(await pageSql(18487, { cited_by_min: 1 })).toContain('STRAIGHT_JOIN');
    expect(await pageSql(50, {})).not.toContain('STRAIGHT_JOIN');
    expect(await pageSql(18487, { offset: 15000 })).not.toContain('STRAIGHT_JOIN');
    expect(await pageSql(18487, { type: 'BOOK' })).not.toContain('STRAIGHT_JOIN');
    expect(await pageSql(18487, { language: 'pt' })).not.toContain('STRAIGHT_JOIN');
  });

  test('a page over budget is a flagged empty page that is never cached', async () => {
    const writes = trackCache();
    fakeCorpus({ corpusSize: 18487, failPage: true });
    const result = await orgsService.getOrganizationWorks(1, { type: 'ARTICLE' });
    expect(result.data).toEqual([]);
    expect(result.meta.page_degraded).toBe(true);
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(writes.filter((key) => key.startsWith('organization:1:'))).toEqual([]);
  });

  test('a filtered count over budget falls back to the size of the corpus', async () => {
    trackCache();
    fakeCorpus({ corpusSize: 18487, failFilteredCount: true });
    const result = await orgsService.getOrganizationWorks(1, { cited_by_min: 1 });
    expect(result.pagination.total).toBe(18487);
    expect(result.meta.pagination_total_exact).toBe(false);
  });

  test('citing works widen the window past repeated references and keep their order', async () => {
    const references = [8, 8, 8, 7, 7, 6, 5, 4];
    const windows = [];
    stubMethod(sequelize, 'query', async (sql, { replacements }) => {
      if (sql.includes('LIMIT ?')) {
        const size = replacements.at(-1);
        windows.push(size);
        const repeated = Array.from({ length: 60 }, () => 9);
        return [...repeated, ...references].slice(0, size).map((id) => ({ citing_work_id: id }));
      }
      return replacements.slice(0, -1).reverse()
        .map((id) => ({ citing_work_id: id, citation_type: 'NEUTRAL', citation_status: 'RESOLVED' }));
    });
    const rows = await fetchCitingRows({ workId: 1, limit: 3, offset: 1 });
    expect(rows.map((row) => row.citing_work_id)).toEqual([8, 7, 6]);
    expect(windows).toEqual([30, 60, 120]);
  });

  test('a citing-works count over budget reports the indexed total as inexact', async () => {
    stubMethod(sequelize, 'query', async (sql) => {
      if (sql.includes(') citing')) throw statementTimeout();
      return [{ total: 30000 }];
    });
    expect(await countCitingWorks({ workId: 1, dois: ['10.1/x'] })).toEqual({ total: 30000, exact: false });
  });

  test('work metrics over budget keep the total, flag the missing blocks and skip the cache', async () => {
    const writes = trackCache();
    stubMethod(sequelize, 'query', async (sql) => {
      if (sql.includes('incoming')) throw statementTimeout();
      if (sql.includes('FROM works WHERE')) return [{ id: 1, title: 'Cited' }];
      if (sql.includes('AS references_made')) return [{ type: 'BOOK', year: 1990, references_made: 2 }];
      return [{ total: 30000 }];
    });
    const result = await citationsService.getWorkMetrics(1);
    expect(result.data.citation_metrics.total_citations_received).toBe(30000);
    expect(result.data.citation_metrics.unique_citing_works).toBeNull();
    expect(result.data.citation_metrics.citations_per_year).toBeNull();
    expect(result.data.temporal_metrics.citations_by_year).toBeNull();
    expect(result.meta.degraded_blocks).toContain('temporal_metrics');
    expect(writes).toEqual([]);
  });

  const fakeCitingYears = (publicationYear, years) => stubMethod(sequelize, 'query', async (sql) => {
    if (sql.includes('incoming')) {
      return years.map(([year, citingWorks, edges = citingWorks]) => ({
        year, total: edges, unique_citing_works: citingWorks, positive: '0', neutral: String(edges), negative: '0', self: '0'
      }));
    }
    if (sql.includes('FROM works WHERE')) return [{ id: 1, title: 'Cited' }];
    return [{ type: 'BOOK', year: publicationYear, references_made: 2 }];
  });

  test('citations by year leave out undated citing works and those older than the work', async () => {
    trackCache();
    const currentYear = new Date().getFullYear();
    const publicationYear = currentYear - 10;
    fakeCitingYears(publicationYear, [[null, 3], [1970, 1], [publicationYear, 2, 4], [currentYear + 1, 14]]);
    const { data } = await citationsService.getWorkMetrics(1);
    expect(data.temporal_metrics).toEqual({
      first_citation_year: publicationYear,
      latest_citation_year: currentYear + 1,
      citation_span_years: 12,
      citations_by_year: [{ year: publicationYear, count: 2 }, { year: currentYear + 1, count: 14 }]
    });
    expect(data.citation_metrics.total_citations_received).toBe(22);
    expect(data.citation_metrics.unique_citing_works).toBe(20);
    expect(data.citation_metrics.citation_types.neutral).toBe(22);
    expect(data.citation_metrics.citations_per_year).toBe(2);
    expect(data.impact_indicators).toEqual({ citation_velocity: 'current' });
  });

  test('a work without a year keeps its citation series and has no yearly rate', async () => {
    trackCache();
    fakeCitingYears(null, [[1970, 1], [1980, 2]]);
    const { data } = await citationsService.getWorkMetrics(1);
    expect(data.temporal_metrics.citations_by_year).toEqual([{ year: 1970, count: 1 }, { year: 1980, count: 2 }]);
    expect(data.citation_metrics.citations_per_year).toBeNull();
    restoreStubs();

    trackCache();
    fakeCitingYears(2020, []);
    const uncited = (await citationsService.getWorkMetrics(1)).data;
    expect(uncited.temporal_metrics.citations_by_year).toEqual([]);
    expect(uncited.temporal_metrics.first_citation_year).toBeNull();
    expect(uncited.citation_metrics.citations_per_year).toBe(0);
  });

  const fakeRelated = ({ coCitation = [], sharedReferences = [], fail = null, unpublished = [] }) => {
    const ranked = [];
    stubMethod(sequelize, 'query', async (sql, { replacements }) => {
      const basis = sql.includes('SQRT(') ? 'co_citation' : sql.includes(') refs') ? 'shared_references' : null;
      if (basis) {
        ranked.push(basis);
        if (fail === basis) throw statementTimeout();
        return (basis === 'co_citation' ? coCitation : sharedReferences).map((id) => ({ work_id: id, shared_count: 2 }));
      }
      if (sql.includes('SELECT id FROM works')) return [{ id: 1 }];
      if (sql.includes('INNER JOIN persons')) return [{ work_id: replacements[0], person_id: 1, role: 'AUTHOR', position: 1, preferred_name: 'Ana' }];
      return replacements.map((id) => ({
        work_id: id, publication_id: unpublished.includes(id) ? null : id * 10, title: `Work ${id}`, work_type: 'ARTICLE',
        year: 2001, doi: null, open_access: 1, venue_name: null, venue_abbrev: 'Abbr.', authors_count: '1'
      }));
    });
    return ranked;
  };

  test('related works use the first rule that finds three works and cache one ranking for every limit', async () => {
    const stored = new Map();
    stubMethod(cacheService, 'get', async (key) => stored.get(key) || null);
    stubMethod(cacheService, 'set', async (key, value) => { stored.set(key, value); return true; });
    const ranked = fakeRelated({ coCitation: [9, 4, 7] });
    const first = await citationsService.getRelatedWorks('1', 1);
    expect(first.data.basis).toBe('co_citation');
    expect(first.data.related_works).toEqual([{
      work_id: 9, title: 'Work 9', type: 'ARTICLE', publication_year: 2001, venue_name: 'Abbr.', venue_abbreviated_name: 'Abbr.',
      doi: null, authors: 'Ana', authors_count: 1, open_access: true, shared_count: 2
    }]);
    const all = await citationsService.getRelatedWorks('1');
    expect(all.data.related_works.map((work) => work.work_id)).toEqual([9, 4, 7]);
    expect(ranked).toEqual(['co_citation']);
    expect(Array.from(stored.keys())).toEqual(['work:1:related:v2']);
  });

  test('related works fall back to shared references and never mix the rules', async () => {
    trackCache();
    const ranked = fakeRelated({ coCitation: [9, 4], sharedReferences: [8, 6, 5, 3], unpublished: [6] });
    const { data } = await citationsService.getRelatedWorks(1);
    expect(ranked).toEqual(['co_citation', 'shared_references']);
    expect(data.basis).toBe('shared_references');
    expect(data.related_works.map((work) => work.work_id)).toEqual([8, 5, 3]);
    restoreStubs();

    trackCache();
    fakeRelated({ coCitation: [9, 4], sharedReferences: [8] });
    expect(await citationsService.getRelatedWorks(1)).toEqual({ data: { work_id: 1, basis: null, related_works: [] } });
  });

  test('related works over budget are null, flagged and never cached', async () => {
    for (const fail of ['co_citation', 'shared_references']) {
      const writes = trackCache();
      fakeRelated({ fail });
      const result = await citationsService.getRelatedWorks(1);
      expect(result.data).toEqual({ work_id: 1, basis: null, related_works: null });
      expect(result.meta.degraded_blocks).toEqual(['related_works']);
      expect(writes).toEqual([]);
      restoreStubs();
    }
  });

  test('a work whose citations failed is served flagged and not cached', async () => {
    const writes = trackCache();
    stubMethod(worksService, '_getCompleteWorkData', async (id, { degradedBlocks }) => {
      degradedBlocks.push('citations');
      return { id };
    });
    expect(await worksService.getWorkById(5)).toEqual({ data: { id: 5 }, meta: { degraded_blocks: ['citations'] } });
    expect(writes).toEqual([]);
    restoreStubs();

    const healthyWrites = trackCache();
    stubMethod(worksService, '_getCompleteWorkData', async (id) => ({ id }));
    expect(await worksService.getWorkById(5)).toEqual({ data: { id: 5 } });
    expect(healthyWrites).toHaveLength(1);
  });

  test('corpus estimates follow the hourly totals', () => {
    const service = new homepageStats.HomepageStatsService();
    expect(service.getTotal('total_works', 5)).toBe(5);
    service.snapshot = { totals: { total_works: 7 } };
    expect(service.getTotal('total_works', 5)).toBe(7);
  });
});

describe('Publication shown for a work', () => {
  const { sequelize } = require('../src/models');
  const { pool } = require('../src/config/database');
  const cacheService = require('../src/services/cache.service');
  const subjectsService = require('../src/services/subjects.service');
  const { primaryPublicationId, latestPublicationJoin } = require('../src/utils/db');

  const RULE = 'ORDER BY p2.doi IS NULL, p2.year DESC, p2.id DESC LIMIT 1';

  const captureSql = (target, methodName, answer) => {
    const statements = [];
    stubResolved(cacheService, 'get', null);
    stubResolved(cacheService, 'set', true);
    stubMethod(target, methodName, async (sql, options) => {
      statements.push({ sql, params: options?.replacements ?? options });
      return answer(sql);
    });
    return statements;
  };

  test('the registered publication comes first, then the latest year, then the highest id', () => {
    expect(primaryPublicationId('cb.work_id'))
      .toBe(`SELECT p2.id FROM publications p2 WHERE p2.work_id = cb.work_id ${RULE}`);
    expect(latestPublicationJoin('p', 'INNER', 'p2.type = ? AND p2.year >= ?'))
      .toBe(`INNER JOIN publications p ON p.id = (SELECT p2.id FROM publications p2 WHERE p2.work_id = w.id AND p2.type = ? AND p2.year >= ? ${RULE})`);
  });

  const fakeWork = (publicationRows) => captureSql(sequelize, 'query', (sql) => {
    if (sql.includes('LIMIT 51')) return publicationRows;
    if (sql.includes('COUNT(*) AS total FROM publications')) return [{ total: publicationRows.length + 9 }];
    if (sql.includes('FROM works w') && sql.includes('w.metrics_last_updated')) return [{ id: 7, title: 'Seven' }];
    if (sql.includes('FROM files f')) return [{ publication_id: 30, id: 1, format: 'PDF', role: 'MAIN' }];
    return [];
  });

  test('the work page takes the first row of the shared rule, whatever has files, and lists newest first', async () => {
    const statements = fakeWork([
      { publication_id: 10, publication_year: 2010, doi: '10.1/registered', work_type: 'BOOK' },
      { publication_id: 30, publication_year: 2020, doi: null, work_type: 'ARTICLE' },
      { publication_id: 20, publication_year: 2020, doi: null, work_type: 'ARTICLE' }
    ]);
    const { data } = await worksService.getWorkById(7, { includeCitations: false, includeReferences: false });
    expect(statements.find(({ sql }) => sql.includes('LIMIT 51')).sql).toContain('ORDER BY p.doi IS NULL, p.year DESC, p.id DESC');
    expect(data.primary_publication_id).toBe(10);
    expect(data.doi).toBe('10.1/registered');
    expect(data.type).toBe('BOOK');
    expect(data.publications.map((entry) => entry.id)).toEqual([30, 20, 10]);
    expect(data.publications.filter((entry) => entry.is_primary).map((entry) => entry.id)).toEqual([10]);
  });

  test('the primary publication stays on the page of a work with more than 50 publications', async () => {
    fakeWork([
      { publication_id: 1, publication_year: 1950, doi: '10.1/oldest' },
      ...Array.from({ length: 50 }, (_, index) => ({ publication_id: 100 - index, publication_year: 2020, doi: null }))
    ]);
    const { data } = await worksService.getWorkById(7, { includeCitations: false, includeReferences: false });
    expect(data.publications).toHaveLength(50);
    expect(data.publications_has_more).toBe(true);
    expect(data.primary_publication_id).toBe(1);
    expect(data.publications.at(-1).id).toBe(1);
  });

  const institutionStatements = async (options) => {
    const statements = captureSql(sequelize, 'query', (sql) => {
      if (sql.includes('FROM organizations')) return [{ 1: 1 }];
      if (sql.includes('COUNT(')) return [{ total: 50 }];
      if (sql.includes('LIMIT :limit OFFSET :offset')) return [{ work_id: 9 }];
      if (sql.includes('w.id IN (:workIds)')) return [{ id: 9, title: 'Nine', publication_id: 90 }];
      return [];
    });
    await orgsService.getOrganizationWorks(1, options);
    restoreStubs();
    return {
      page: statements.find(({ sql }) => sql.includes('LIMIT :limit OFFSET :offset')).sql,
      hydration: statements.find(({ sql }) => sql.includes('w.id IN (:workIds)'))
    };
  };

  test('an institution page is cut first and its publications are chosen for that page only', async () => {
    const byYear = await institutionStatements({});
    expect(byYear.page).toContain('MAX(p.year) DESC, corpus.work_id DESC');
    expect(byYear.page).not.toContain('p2.');
    expect(byYear.hydration.sql).toContain(primaryPublicationId('w.id'));

    for (const sort_by of ['id', 'cited_by_count']) {
      expect((await institutionStatements({ sort_by })).page).not.toContain('publications');
    }

    const filtered = await institutionStatements({ type: 'book', year_to: 1990 });
    expect(filtered.page).toContain('INNER JOIN publications p');
    expect(filtered.page).toContain('p.work_id = corpus.work_id AND p.type = :type AND p.year <= :yearTo');
    expect(filtered.hydration.sql).toContain(primaryPublicationId('w.id', 'p2.type = :type AND p2.year <= :yearTo'));
    expect(filtered.hydration.params).toEqual({ type: 'BOOK', yearTo: 1990, workIds: [9] });
  });

  test('the year bounds of a person choose the publication instead of discarding the work afterwards', async () => {
    const statements = captureSql(sequelize, 'query', () => [{ total: 0, 1: 1 }]);
    await personsService.getPersonWorks(3, { year_from: 1990, year_to: 2000 });
    const bounded = primaryPublicationId('w.id', 'COALESCE(p2.year, 0) >= :yearFrom AND COALESCE(p2.year, 0) <= :yearTo');
    const reads = statements.filter(({ sql }) => sql.includes('INNER JOIN publications pub'));
    expect(reads).toHaveLength(2);
    for (const { sql } of reads) {
      expect(sql).toContain(bounded);
      expect(sql).not.toContain('COALESCE(pub.year');
    }
  });

  test('the year bounds of an instructor bibliography bind before the person id', async () => {
    stubResolved(sequelize, 'query', [{ ok: 1 }]);
    const statements = captureSql(pool, 'execute', (sql) => [sql.includes('COUNT(DISTINCT w.id)') ? [{ total: 0 }] : []]);
    await instructorsService.getInstructorBibliography(5, { year_from: 1990, year_to: 2000, reading_type: 'REQUIRED', limit: 10, offset: 0 });
    expect(statements.map(({ params }) => params)).toEqual([
      [1990, 2000, 5, 'REQUIRED', 10, 0],
      [1990, 2000, 5, 'REQUIRED']
    ]);
    for (const { sql } of statements) expect(sql).toContain(primaryPublicationId('w.id', 'p2.year >= ? AND p2.year <= ?'));
  });

  test('venue, subject, bibliography and metrics reads follow the same rule', async () => {
    const venue = captureSql(sequelize, 'query', (sql) => (sql.includes('GROUP BY p.work_id') ? [{ work_id: 10 }] : []));
    await venuesService._loadVenueWorkRows(5);
    expect(venue.some(({ sql }) => sql.includes('ORDER BY p.work_id, p.doi IS NULL, p.year DESC, p.id DESC'))).toBe(true);
    restoreStubs();

    const subject = captureSql(pool, 'query', (sql) => [sql.includes('ORDER BY ws.work_id DESC') ? [{ work_id: 10 }] : [{ total: 1 }]]);
    await subjectsService.getSubjectWorks(2, {});
    expect(subject.some(({ sql }) => sql.includes('GROUP_CONCAT(pub.type ORDER BY pub.doi IS NULL, pub.year DESC, pub.id DESC)'))).toBe(true);
    restoreStubs();

    for (const read of [
      () => bibliographyService.getBibliography({ course_id: 1 }),
      () => bibliographyService.getBibliographyAnalysis({})
    ]) {
      const bibliography = captureSql(pool, 'execute', () => [[{ total: 0 }]]);
      await read();
      expect(bibliography.some(({ sql }) => sql.includes(primaryPublicationId('cb.work_id')))).toBe(true);
      restoreStubs();
    }

    const metrics = captureSql(sequelize, 'query', () => [{ id: 7, total: 0 }]);
    await citationsService.getWorkMetrics(7);
    expect(metrics.some(({ sql }) => sql.includes(primaryPublicationId(':id')))).toBe(true);
  });
});

describe('Search', () => {
  test('GET /search/works returns results', async () => {
    stubResolved(searchService, 'searchWorks', {
      data: [{ id: 101, title: 'Anthropology 101', type: 'ARTICLE', authors_preview: [], venue: { name: 'X' } }],
      pagination: pageMeta(1, 10, 1),
      meta: { performance: { engine: 'mock' }, query: 'anthropology' },
      performance: { engine: 'mock', query_type: 'search' },
    });
    const req = createMockReq({ method: 'GET', path: '/search/works', query: { q: 'anthropology' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: searchRouter, method: 'get', path: '/works', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

describe('Citations', () => {
  test('GET /works/:id/citations returns list', async () => {
    stubResolved(citationsService, 'getWorkCitations', {
      work_id: 5,
      citing_works: [{ id: 1, citing_work_id: 2 }],
      pagination: pageMeta(1, 10, 1),
      filters: { type: 'all' },
    });
    const req = createMockReq({ method: 'GET', path: '/works/5/citations', params: { id: '5' }, query: { page: 1, limit: 10 } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: citationsRouter, method: 'get', path: '/works/:id/citations', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data.citing_works)).toBe(true);
  });

  test('GET /works/:id/related answers the ranking, 400 on a bad limit and 404 on an unknown work', async () => {
    const limits = [];
    stubMethod(citationsService, 'getRelatedWorks', async (id, limit) => {
      limits.push(limit);
      return id === '5' ? { data: { work_id: 5, basis: null, related_works: null }, meta: { degraded_blocks: ['related_works'] } } : null;
    });
    const request = async (id, query = {}) => {
      const req = createMockReq({ method: 'GET', path: `/works/${id}/related`, params: { id }, query });
      const res = withResponseFormatter(req, createMockRes());
      await invokeRouter({ router: citationsRouter, method: 'get', path: '/works/:id/related', req, res });
      return res;
    };
    const ok = await request('5', { limit: '3' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.data.related_works).toBeNull();
    expect(ok.body.meta.source).toBe('related_works');
    expect(ok.body.meta.degraded_blocks).toEqual(['related_works']);
    expect((await request('6')).statusCode).toBe(404);
    expect(limits).toEqual([3, undefined]);
    for (const limit of ['0', '21', 'x']) expect((await request('5', { limit })).statusCode).toBe(400);
    expect((await request('x')).statusCode).toBe(400);
    expect(limits).toHaveLength(2);
  });
});

describe('Collaborations', () => {
  test('GET /persons/:id/collaborators returns list', async () => {
    stubResolved(collaborationsService, 'getPersonCollaborators', {
      person_id: 1,
      total_collaborators: 1,
      collaborators: [{ collaborator_id: 2, collaborator_name: 'X' }],
      pagination: pageMeta(1, 10, 1),
    });
    const req = createMockReq({ method: 'GET', path: '/persons/1/collaborators', params: { id: '1' }, query: { page: 1, limit: 10 } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: collaborationsRouter, method: 'get', path: '/persons/:id/collaborators', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data.collaborators)).toBe(true);
  });
});

describe('Courses & Instructors', () => {
  test('GET /courses returns list', async () => {
    stubResolved(coursesService, 'getCourses', {
      data: [{ id: 1, name: 'Anthropology Intro' }],
      pagination: pageMeta(1, 10, 1),
      meta: {},
    });
    const req = createMockReq({ method: 'GET', path: '/courses', query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: coursesRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
  });

  test('GET /instructors returns list', async () => {
    stubResolved(instructorsService, 'getInstructors', {
      data: [{ id: 10, preferred_name: 'Prof. Test' }],
      pagination: pageMeta(1, 10, 1),
      meta: {},
    });
    const req = createMockReq({ method: 'GET', path: '/instructors', query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: instructorsRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('GET /instructors/:id rejects invalid id', async () => {
    const req = createMockReq({ method: 'GET', path: '/instructors/abc', params: { id: 'abc' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: instructorsRouter, method: 'get', path: '/:id', req, res });
    expect(res.statusCode).toBe(400);
    expect(res.body.status).toBe('error');
  });
});

describe('DTOs structure', () => {
  test('Venue DTO groups identifiers, metrics, ranking and indexing into dedicated blocks', () => {
    const { formatVenueListItem } = require('../src/dto/venue.dto');
    const input = {
      id: 1,
      name: 'Test Venue',
      abbreviated_name: 'T. Venue',
      type: 'JOURNAL',
      language: 'en',
      scopus_id: '12345',
      wikidata_id: 'Q123',
      openalex_id: 'V123',
      issn: '1111-2222',
      eissn: '3333-4444',
      isbn13: '9780000000001',
      mag_id: '112914683',
      openlibrary_work: 'OL123W',
      mohrsiebeck_category_id: 552,
      impact_factor: 3.2,
      h_index: 42,
      citescore: 2.8,
      sjr: 1.1,
      sjr_best_quartile: 'Q1',
      snip: 0.9,
      overton: 15,
      female_share: 47.09,
      is_oa_diamond: 1,
      is_in_doaj: 1,
      is_in_scielo: 0,
      is_indexed_in_scopus: 1,
      validation_status: 'VALIDATED',
      global_ranking_score: 15.5,
      score_breakdown: { total: 15.5, subject: 5, oa: 0.5, impact: 6, llm: 4, llm_relevance: 5, llm_justification: 'core' }
    };
    const out = formatVenueListItem(input);

    expect(out.abbreviated_name).toBe('T. Venue');
    expect(out.language).toBe('en');
    expect(out.identifiers).toEqual({
      issn: '1111-2222',
      eissn: '3333-4444',
      isbn13: '9780000000001',
      scopus_id: '12345',
      wikidata_id: 'Q123',
      openalex_id: 'V123',
      scielo_id: null,
      mag_id: '112914683',
      openlibrary_work: 'OL123W',
      mohrsiebeck_category_id: 552
    });
    expect(out.metrics).toMatchObject({
      impact_factor: 3.2,
      h_index: 42,
      citescore: 2.8,
      sjr: 1.1,
      sjr_best_quartile: 'Q1',
      snip: 0.9,
      overton: 15,
      female_share: 47.09
    });
    expect(out.indexing).toEqual({
      is_in_doaj: true,
      is_in_scielo: false,
      is_indexed_in_scopus: true,
      is_oa_diamond: true,
      validation_status: 'VALIDATED'
    });
    expect(out.ranking).toMatchObject({ score: 15.5 });
    expect(out.ranking.components).toEqual({ subject: 5, oa: 0.5, impact: 6, llm: 4 });
    const c = out.ranking.components;
    expect(Math.round((c.subject + c.oa + c.impact + c.llm) * 1000) / 1000).toBe(out.ranking.score);
    expect(out.ranking.components).not.toHaveProperty('authorship');
    expect(out.ranking.components).not.toHaveProperty('affiliation');
    expect(out.ranking.components).not.toHaveProperty('citation');
    expect(out.ranking.components).not.toHaveProperty('snip');
    expect(out.ranking.llm).toEqual({ relevance: 5, justification: 'core' });

    expect(out).not.toHaveProperty('issn');
    expect(out).not.toHaveProperty('eissn');
    expect(out).not.toHaveProperty('isbn13');
    expect(out).not.toHaveProperty('mag_id');
    expect(out).not.toHaveProperty('openlibrary_work');
    expect(out).not.toHaveProperty('mohrsiebeck_category_id');
    expect(out).not.toHaveProperty('scopus_id');
    expect(out).not.toHaveProperty('impact_factor');
    expect(out).not.toHaveProperty('h_index');
    expect(out).not.toHaveProperty('open_access_percentage');
    expect(out).not.toHaveProperty('global_ranking_score');
    expect(out).not.toHaveProperty('score_breakdown');
    expect(out).not.toHaveProperty('legacy_metrics');
    expect(out).not.toHaveProperty('terms');
    expect(out).not.toHaveProperty('keywords');
    expect(out).not.toHaveProperty('top_subjects');
    expect(out).not.toHaveProperty('is_in_doaj');
  });

  test('Venue DTO exposes the publisher organization with its identifiers', () => {
    const { formatVenueListItem } = require('../src/dto/venue.dto');
    const out = formatVenueListItem({
      id: 1012126,
      name: 'The Journal of Peasant Studies',
      publisher: {
        id: 986434,
        name: 'Informa',
        type: 'PUBLISHER',
        country_code: 'GB',
        url: 'http://www.informa.com',
        ror_id: '0571arb76',
        grid_id: null,
        wikidata_id: 'Q680946',
        openalex_id: 'P4310320449'
      }
    });

    expect(out.publisher).toMatchObject({ id: 986434, name: 'Informa', type: 'PUBLISHER', country_code: 'GB', url: 'http://www.informa.com' });
    expect(out.publisher.identifiers).toEqual({
      ror_id: '0571arb76',
      grid_id: null,
      wikidata_id: 'Q680946',
      openalex_id: 'P4310320449'
    });
    expect(out.publisher._links.self).toBe('/institutions/986434');

    const orphan = formatVenueListItem({ id: 2, name: 'No publisher' });
    expect(orphan.publisher).toBeNull();
  });

  test('Venue DTO truncates summary on listings and keeps it whole on detail', () => {
    const { formatVenueListItem, formatVenueDetails } = require('../src/dto/venue.dto');
    const longSummary = `${'palavra '.repeat(200)}fim`;
    const shortSummary = 'A dedicated journal for social and cultural anthropology.';

    const short = formatVenueListItem({ id: 1, name: 'Short', summary: shortSummary, summary_length: shortSummary.length });
    expect(short.summary).toBe(shortSummary);
    expect(short.summary_truncated).toBe(false);

    const truncated = formatVenueListItem({ id: 2, name: 'Long', summary: longSummary, summary_length: longSummary.length });
    expect(truncated.summary_truncated).toBe(true);
    expect(truncated.summary.length).toBeLessThanOrEqual(501);
    expect(truncated.summary.endsWith('…')).toBe(true);

    const clipped = formatVenueListItem({ id: 3, name: 'Clipped', summary: longSummary.slice(0, 1200), summary_length: 4000 });
    expect(clipped.summary_truncated).toBe(true);

    const empty = formatVenueListItem({ id: 4, name: 'None', summary: null, summary_length: null });
    expect(empty.summary).toBeNull();
    expect(empty.summary_truncated).toBe(false);

    const detail = formatVenueDetails({ id: 2, name: 'Long', summary: longSummary, summary_length: longSummary.length }, {});
    expect(detail.summary).toBe(longSummary);
    expect(detail.summary_truncated).toBe(false);
  });

  test('Person DTO includes explicit IDs and name_variations', () => {
    const { formatPersonDetails, formatPersonListItem } = require('../src/dto/person.dto');
    const person = {
      id: 10,
      preferred_name: 'Jane Doe',
      given_names: 'Jane',
      family_name: 'Doe',
      orcid: '0000-0001-2345-6789',
      scopus_id: 'SC123',
      lattes_id: 'L123',
      wikidata_id: 'Q987',
      openalex_id: 'A-1',
      url: 'https://example.org/jane',
      name_variations: 'J. Doe;Jane D.'
    };
    const details = formatPersonDetails(person);
    expect(details.identifiers).toMatchObject({
      orcid: '0000-0001-2345-6789',
      scopus_id: 'SC123',
      lattes_id: 'L123',
      wikidata_id: 'Q987',
      openalex_id: 'A-1',
      url: 'https://example.org/jane'
    });
    expect(details.orcid).toBe(undefined);
    expect(details._links.self).toBe('/persons/10');
    expect(Array.isArray(details.name_variations)).toBe(true);
    expect(details.name_variations.length).toBeGreaterThan(0);

    const listItem = formatPersonListItem(person);
    expect(listItem.identifiers).toHaveProperty('scopus_id', 'SC123');
    expect(listItem.orcid).toBe(undefined);
    expect(listItem._links.self).toBe('/persons/10');
  });

  test('Organization DTO groups identifiers, parses JSON names, derives metrics', () => {
    const { formatOrganizationDetails, formatOrganizationListItem } = require('../src/dto/organization.dto');
    const org = {
      id: 2,
      name: 'Test University',
      type: 'institute',
      openalex_type: 'education',
      status: 'active',
      ror_id: 'ROR123',
      grid_id: 'grid.1',
      wikidata_id: 'Q555',
      openalex_id: 'O-9',
      url: 'https://example.org/u',
      acronyms: '["TU"]',
      alternative_names: '["Test U", "Universidade Teste"]',
      publication_count: 100,
      researcher_count: 40,
      total_citations: 500,
      open_access_works_count: 25,
      open_access_percentage: 99,
      h_index: 12,
      i10_index: 30,
      '2yr_mean_citedness': 1.5,
      corpus: { first_publication_year: 1990, latest_publication_year: 2025 }
    };
    const details = formatOrganizationDetails(org);
    expect(details.type).toBe('INSTITUTE');
    expect(details.identifiers).toMatchObject({ ror_id: 'ROR123', grid_id: 'grid.1', wikidata_id: 'Q555', openalex_id: 'O-9' });
    expect(details).not.toHaveProperty('ror_id');
    expect(details.names.acronyms).toEqual(['TU']);
    expect(details.names.alternative_names).toEqual(['Test U', 'Universidade Teste']);
    expect(details.names.aliases_count).toBe(3);
    expect(details.metrics).toMatchObject({ works_count: 100, researchers_count: 40, total_citations: 500, h_index: 12, i10_index: 30 });
    expect(details.metrics).not.toHaveProperty('open_access_works_count');
    expect(details.metrics).not.toHaveProperty('open_access_percentage');
    expect(details.metrics.first_publication_year).toBe(1990);
    expect(details._links.self).toBe('/institutions/2');

    const listItem = formatOrganizationListItem(org);
    expect(listItem.identifiers.ror_id).toBe('ROR123');
    expect(listItem.acronyms).toEqual(['TU']);
    expect(listItem.metrics.works_count).toBe(100);
  });

  test('Work DTO embeds publications array and aggregated identifiers', () => {
    const { formatWorkDetails, formatWorkListItem } = require('../src/dto/work.dto');
    const work = {
      id: 3,
      title: 'Test Work',
      venue_name: 'Journal of Tests',
      venue_abbrev: 'J. Tests',
      publications: [
        {
          id: 11,
          identifiers: {
            doi: '10.1/a',
            pmid: '123456',
            pmcid: 'PMC999',
            arxiv: 'arXiv:2101.00001',
            wos_id: 'WOS:ABC',
            handle: '12345/6789',
            wikidata_id: 'Q42',
            openalex_id: 'W-1'
          },
          publication_year: 2024
        }
      ],
      publications_total: 1,
      publications_has_more: false,
      identifiers: {
        doi: ['10.1/a'],
        pmid: ['123456'],
        pmcid: ['PMC999'],
        arxiv: ['arXiv:2101.00001'],
        wos_id: ['WOS:ABC'],
        handle: ['12345/6789'],
        wikidata_id: ['Q42'],
        openalex_id: ['W-1'],
        isbn: [],
        openlibrary_id: []
      }
    };
    const details = formatWorkDetails(work);
    expect(details).toHaveProperty('publications');
    expect(Array.isArray(details.publications)).toBe(true);
    expect(details.publications).toHaveLength(1);
    expect(details.publications[0].identifiers).toHaveProperty('pmid', '123456');
    expect(details.publications[0].identifiers).toHaveProperty('openalex_id', 'W-1');
    expect(details).toHaveProperty('publications_total', 1);
    expect(details).toHaveProperty('publications_has_more', false);
    expect(details.identifiers.doi).toContain('10.1/a');
    expect(details.identifiers.pmid).toContain('123456');
    expect(details).not.toHaveProperty('publication');
    expect(details).toHaveProperty('primary_publication_id');
    expect(details).toHaveProperty('primary_publication');
    expect(details).toHaveProperty('files');
    expect(Array.isArray(details.files)).toBe(true);
    expect(details).toHaveProperty('file_summary');
    expect(details).toHaveProperty('venues');
    expect(Array.isArray(details.venues)).toBe(true);
    expect(details).toHaveProperty('year_range');

    const listItem = formatWorkListItem(work);
    expect(listItem.venue).toHaveProperty('name', 'Journal of Tests');
    expect(listItem.venue).toHaveProperty('abbreviated_name', 'J. Tests');
  });

  test('Work DTO aggregates primary publication, files, venues, and year range', () => {
    const { formatWorkDetails } = require('../src/dto/work.dto');
    const details = formatWorkDetails({
      id: 9,
      title: 'Aggregated Work',
      primary_publication_id: 22,
      primary_publication: {
        id: 22,
        doi: '10.9/b',
        publication_year: 2024,
        venue: { id: 7, name: 'Venue B' },
        has_files: true,
        open_access: true,
        peer_reviewed: true,
        _links: { self: '/publications/22' }
      },
      publication_year: 2024,
      doi: '10.9/b',
      open_access: true,
      peer_reviewed: true,
      has_files: true,
      venue: { id: 7, name: 'Venue B' },
      year_range: { earliest: 2010, latest: 2024 },
      languages: ['en', 'pt'],
      summary_updated_at: '2026-05-01T00:00:00.000Z',
      venues: [
        { id: 7, name: 'Venue B', publication_count: 2, latest_year: 2024 },
        { id: 8, name: 'Venue A', publication_count: 1, latest_year: 2010 }
      ],
      files: [
        {
          file_id: 101,
          publication_id: 22,
          format: 'PDF',
          role: 'MAIN',
          download_count: 5,
          best_oa_url: 'https://oa.example.org/22.pdf'
        }
      ],
      file_summary: {
        files_returned: 1,
        files_total: 1,
        files_truncated: false,
        publications_with_files: 1,
        total_download_count: 5,
        best_oa_url: 'https://oa.example.org/22.pdf',
        by_format: { PDF: 1 },
        by_role: { MAIN: 1 },
        has_scimag: false,
        has_libgen: false,
        has_open_access: true
      },
      metrics: {
        citation_count: 12,
        reference_count: 3,
        publications_count: 2,
        publications_with_files_count: 1,
        distinct_venues_count: 2,
        total_files_count: 1,
        total_files_download_count: 5
      }
    });

    expect(details.primary_publication_id).toBe(22);
    expect(details.primary_publication.doi).toBe('10.9/b');
    expect(details.publication_year).toBe(2024);
    expect(details.doi).toBe('10.9/b');
    expect(details.open_access).toBe(true);
    expect(details.peer_reviewed).toBe(true);
    expect(details.has_files).toBe(true);
    expect(details.year_range).toEqual({ earliest: 2010, latest: 2024 });
    expect(details.languages).toEqual(['en', 'pt']);
    expect(details.venues).toHaveLength(2);
    expect(details.venues[0]).toHaveProperty('publication_count', 2);
    expect(details.files).toHaveLength(1);
    expect(details.files[0]).toHaveProperty('publication_id', 22);
    expect(details.file_summary).toHaveProperty('best_oa_url', 'https://oa.example.org/22.pdf');
    expect(details.file_summary.by_format).toEqual({ PDF: 1 });
    expect(details.metrics).toHaveProperty('publications_count', 2);
    expect(details.metrics).toHaveProperty('distinct_venues_count', 2);
    expect(details.metrics).toHaveProperty('total_files_download_count', 5);
  });

  test('Publication entry exposes openaccess identifier while keeping legacy openacess alias', () => {
    const { formatPublicationEntry } = require('../src/dto/publication.dto');
    const row = {
      publication_id: 99,
      work_id: 7,
      files_json: JSON.stringify([
        { id: 1, file_format: 'PDF', file_role: 'MAIN' }
      ])
    };
    const entry = formatPublicationEntry(row);
    expect(entry.files).toHaveLength(1);
    expect(entry.files[0]).toHaveProperty('format', 'PDF');
    expect(entry.files[0]).toHaveProperty('role', 'MAIN');
    expect(entry).not.toHaveProperty('work');
    expect(entry).not.toHaveProperty('siblings');
  });

  test('Work DTO normalizes open_access in citations and references', () => {
    const { formatWorkDetails } = require('../src/dto/work.dto');
    const work = {
      id: 101,
      citations: {
        cited_by: [
          {
            work_id: 11,
            open_access: 1
          }
        ],
        references: [
          {
            work_id: 22,
            open_access: 'false'
          }
        ]
      }
    };

    const details = formatWorkDetails(work);
    expect(details.citations.cited_by[0]).toHaveProperty('open_access', true);
    expect(details.citations.references[0]).toHaveProperty('open_access', false);
  });
});

describe('Bibliography', () => {
  test('GET /bibliographies returns list', async () => {
    stubResolved(bibliographyService, 'getBibliography', {
      data: [{ id: 1, work_id: 123, course_id: 5 }],
      pagination: pageMeta(1, 10, 1),
      meta: {},
    });
    const req = createMockReq({ method: 'GET', path: '/bibliographies', query: {} });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: bibliographyRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

describe('Security', () => {
  test('GET /security/stats requires key and responds', async () => {
    const accessKey = process.env.API_KEY || process.env.SECURITY_ACCESS_KEY || process.env.INTERNAL_ACCESS_KEY;
    const req = createMockReq({ method: 'GET', path: '/security/stats', headers: { 'x-access-key': accessKey } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: securityRouter, method: 'get', path: '/stats', req, res });
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toHaveProperty('stats');
  });

  test('POST /security/unblock/:ip rejects invalid ip', async () => {
    const accessKey = process.env.API_KEY || process.env.SECURITY_ACCESS_KEY || process.env.INTERNAL_ACCESS_KEY;
    const req = createMockReq({
      method: 'POST',
      path: '/security/unblock/not-an-ip',
      params: { ip: 'not-an-ip' },
      headers: { 'x-access-key': accessKey }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: securityRouter, method: 'post', path: '/unblock/:ip', req, res });
    expect(res.statusCode).toBe(400);
    expect(res.body.status).toBe('error');
  });
});

describe('Dashboard', () => {
  test('GET /dashboard/performance rejects invalid hours', async () => {
    const accessKey = process.env.INTERNAL_ACCESS_KEY || process.env.SECURITY_ACCESS_KEY || process.env.API_KEY;
    const req = createMockReq({
      method: 'GET',
      path: '/dashboard/performance',
      query: { hours: '200' },
      headers: { 'x-access-key': accessKey }
    });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: dashboardRouter, method: 'get', path: '/performance', req, res });
    expect(res.statusCode).toBe(400);
    expect(res.body.status).toBe('error');
  });
});

describe('Contributor roles and positions', () => {
  const {
    sortContributors,
    dedupeContributorsByPerson,
    countDistinctContributors,
    contributorNames,
    pickPrimaryAuthor,
    authorshipRoleOrderSql
  } = require('../src/dto/helpers');

  const rokne = { person_id: 1761056, preferred_name: 'Jon Rokne' };
  const alhajj = { person_id: 1761057, preferred_name: 'Reda Alhajj' };
  const interleaved = [
    { ...rokne, role: 'AUTHOR', position: 1 },
    { ...alhajj, role: 'EDITOR', position: 1 },
    { ...alhajj, role: 'AUTHOR', position: 2 },
    { ...rokne, role: 'EDITOR', position: 2 }
  ];

  test('position is per role, so ordering groups by role before position', () => {
    const ordered = sortContributors(interleaved);
    expect(ordered.map(c => `${c.role}:${c.position}`)).toEqual([
      'AUTHOR:1',
      'AUTHOR:2',
      'EDITOR:1',
      'EDITOR:2'
    ]);
  });

  test('a role-1 translator never outranks a role-1 author', () => {
    const withTranslator = [
      { person_id: 124382, preferred_name: 'Lise Garond', role: 'TRANSLATOR', position: 1 },
      { person_id: 291446, preferred_name: 'Giora Sternberg', role: 'AUTHOR', position: 1 }
    ];
    expect(pickPrimaryAuthor(withTranslator).preferred_name).toBe('Giora Sternberg');
  });

  test('a work with only non-author roles still yields a primary contributor', () => {
    const editorsOnly = [{ person_id: 7, preferred_name: 'Sole Editor', role: 'EDITOR', position: 1 }];
    expect(pickPrimaryAuthor(editorsOnly).preferred_name).toBe('Sole Editor');
    expect(pickPrimaryAuthor([])).toBe(null);
  });

  test('the same person in two roles counts once and is named once', () => {
    expect(countDistinctContributors(interleaved)).toBe(2);
    expect(contributorNames(interleaved)).toEqual(['Jon Rokne', 'Reda Alhajj']);
  });

  test('dedupe keeps both roles instead of hiding the dual role', () => {
    const merged = dedupeContributorsByPerson(interleaved);
    expect(merged).toHaveLength(2);
    expect(merged[0].preferred_name).toBe('Jon Rokne');
    expect(merged[0].roles).toEqual(['AUTHOR', 'EDITOR']);
    expect(merged[1].roles).toEqual(['AUTHOR', 'EDITOR']);
  });

  test('distinct persons sharing a name are not collapsed', () => {
    const namesakes = [
      { person_id: 10, preferred_name: 'Gyan Prakash', role: 'AUTHOR', position: 1 },
      { person_id: 11, preferred_name: 'Cyan Prakash', role: 'AUTHOR', position: 2 }
    ];
    expect(countDistinctContributors(namesakes)).toBe(2);
  });

  test('unknown roles sort last without being dropped', () => {
    const ordered = sortContributors([
      { person_id: 2, preferred_name: 'Odd', role: 'ILLUSTRATOR', position: 1 },
      { person_id: 1, preferred_name: 'Real', role: 'AUTHOR', position: 9 }
    ]);
    expect(ordered.map(c => c.preferred_name)).toEqual(['Real', 'Odd']);
  });

  test('role ordering SQL pushes unmatched roles behind the known enum', () => {
    const sql = authorshipRoleOrderSql('a');
    expect(sql).toContain("FIELD(a.role, 'AUTHOR', 'EDITOR', 'TRANSLATOR', 'REVIEWER')");
    expect(sql).toContain('NULLIF');
  });

  test('work list item exposes roles and never fronts a translator', () => {
    const { formatWorkListItem } = require('../src/dto/work.dto');
    const out = formatWorkListItem({
      id: 2096820,
      title: 'Le rang',
      contributors_preview: [
        { person_id: 124382, preferred_name: 'Lise Garond', role: 'TRANSLATOR', position: 1 },
        { person_id: 291446, preferred_name: 'Giora Sternberg', role: 'AUTHOR', position: 1 }
      ]
    });
    expect(out.first_author).toEqual({ person_id: 291446, name: 'Giora Sternberg' });
    expect(out.authors_preview).toEqual(['Giora Sternberg', 'Lise Garond']);
    expect(out.contributors_preview.map(c => c.role)).toEqual(['AUTHOR', 'TRANSLATOR']);
  });

  test('work details keep every authorship row but count people once', () => {
    const { formatWorkDetails } = require('../src/dto/work.dto');
    const out = formatWorkDetails({ id: 19894551, title: 'Cities', authors: interleaved });
    expect(out.authors).toHaveLength(4);
    expect(out.authors.map(a => a.role)).toEqual(['AUTHOR', 'AUTHOR', 'EDITOR', 'EDITOR']);
    expect(out.authors_count).toBe(2);
    expect(out.contributor_roles).toEqual({ AUTHOR: 2, EDITOR: 2 });
    expect(out.contributors).toHaveLength(2);
    expect(out.contributors[0].roles).toEqual(['AUTHOR', 'EDITOR']);
  });

  test('publication list item counts distinct people, not authorship rows', () => {
    const { formatPublicationListItem } = require('../src/dto/publication.dto');
    const out = formatPublicationListItem({
      publication_id: 5,
      work_id: 19894551,
      authors_json: JSON.stringify(interleaved.map(c => ({
        person_id: c.person_id,
        name: c.preferred_name,
        role: c.role,
        position: c.position
      })))
    });
    expect(out.author_count).toBe(2);
    expect(out.first_author.name).toBe('Jon Rokne');
  });
});

describe('Manticore match expression', () => {
  const { buildWorksMatch } = require('../src/services/searchEngine.service');
  const STEMMED = '@(title,subtitle,abstract,subjects)';
  const VERBATIM = '@(authors,venue)';

  test('free text asks each term of both morphology regimes', () => {
    expect(buildWorksMatch({ q: 'movimentos' }))
      .toBe(`((${STEMMED} movimentos) | (${VERBATIM} movimentos))`);
  });

  test('every term of a multi-word query gets its own regime pair', () => {
    expect(buildWorksMatch({ q: 'movimentos sociais' }))
      .toBe(`((${STEMMED} movimentos) | (${VERBATIM} movimentos)) `
        + `((${STEMMED} sociais) | (${VERBATIM} sociais))`);
  });

  test('explicit metadata filters keep their single mask', () => {
    expect(buildWorksMatch({ author: 'silva' })).toBe('@authors silva');
    expect(buildWorksMatch({ subject: 'anthropology' })).toBe('@subjects anthropology');
    expect(buildWorksMatch({ venue_name: 'mana' })).toBe('@venue mana');
  });

  test('free text and metadata filters combine without losing either', () => {
    expect(buildWorksMatch({ q: 'ritual', author: 'silva' }))
      .toBe(`((${STEMMED} ritual) | (${VERBATIM} ritual)) @authors silva`);
  });

  test('operators in user input are stripped before the expression is built', () => {
    expect(buildWorksMatch({ q: 'ritual | @authors silva' }))
      .toBe(`((${STEMMED} ritual) | (${VERBATIM} ritual)) `
        + `((${STEMMED} authors) | (${VERBATIM} authors)) `
        + `((${STEMMED} silva) | (${VERBATIM} silva))`);
  });

  test('quotes in user input cannot close the MATCH string literal', () => {
    expect(buildWorksMatch({ subject: "Childhood Cancer Survivors' Quality of Life" }))
      .toBe('@subjects childhood cancer survivors quality of life');
    expect(buildWorksMatch({ author: "O'Brien') OR 1=1 -- `x`" }))
      .toBe('@authors o brien or 1 1 x');
  });

  test('wildcards and other non-word characters never reach the engine', () => {
    const pairOf = term => `((${STEMMED} ${term}) | (${VERBATIM} ${term}))`;
    expect(buildWorksMatch({ q: 'culture?' })).toBe(pairOf('culture'));
    expect(buildWorksMatch({ q: 'social soci%l' })).toBe(['social', 'soci', 'l'].map(pairOf).join(' '));
    expect(buildWorksMatch({ q: 'ritual&myth: 3.11' })).toBe(['ritual', 'myth', '3', '11'].map(pairOf).join(' '));
    expect(buildWorksMatch({ author: 'Malinowsk% [x] {y} ;' })).toBe('@authors malinowsk x y');
    expect(buildWorksMatch({ q: 'antropología Ñandú' })).toBe(['antropología', 'ñandú'].map(pairOf).join(' '));
  });

  test('upper-case Manticore operator words reach the engine as plain terms', () => {
    const pairOf = term => `((${STEMMED} ${term}) | (${VERBATIM} ${term}))`;
    expect(buildWorksMatch({ q: 'Ritual MAYBE SENTENCE PARAGRAPH ZONESPAN' }))
      .toBe(['ritual', 'maybe', 'sentence', 'paragraph', 'zonespan'].map(pairOf).join(' '));
    expect(buildWorksMatch({ author: 'NEAR NOTNEAR' })).toBe('@authors near notnear');
  });

  test('an empty query yields no expression', () => {
    expect(buildWorksMatch({})).toBe('');
    expect(buildWorksMatch({ q: '   ' })).toBe('');
  });
});

describe('Manticore prefix expression (autocomplete)', () => {
  const { buildPrefixMatch } = require('../src/services/searchEngine.service');

  test('the last term becomes a prefix inside a single-regime field mask', () => {
    expect(buildPrefixMatch('antropol', 'title')).toBe('@title antropol*');
    expect(buildPrefixMatch('Bronislaw Mal', 'authors')).toBe('@authors bronislaw mal*');
    expect(buildPrefixMatch('revista de antrop', 'venue')).toBe('@venue revista de antrop*');
  });

  test('a trailing fragment below min_prefix_len is dropped, a lone short term stays whole', () => {
    expect(buildPrefixMatch('antropologia ur', 'title')).toBe('@title antropologia');
    expect(buildPrefixMatch('ab', 'title')).toBe('@title ab');
  });

  test('operators in user input are stripped and only title/authors/venue are accepted', () => {
    expect(buildPrefixMatch("mal*') | @venue x", 'authors')).toBe('@authors mal venue');
    expect(buildPrefixMatch('ritual', 'abstract')).toBe('');
    expect(buildPrefixMatch('   ', 'title')).toBe('');
  });
});

describe('Manticore query options', () => {
  const manticore = require('../src/config/manticore');
  const searchEngine = require('../src/services/searchEngine.service');

  const captureSql = () => {
    const statements = [];
    const respond = (sql) => (sql.startsWith('SELECT COUNT') ? [{ total: 0 }] : []);
    stubMethod(manticore, 'query', async (sql) => {
      statements.push(sql);
      return respond(sql);
    });
    stubMethod(manticore, 'queryWithMeta', async (sql) => {
      statements.push(sql);
      return { rows: respond(sql), meta: [] };
    });
    return statements;
  };

  const timeoutMeta = [{ Variable_name: 'warning', Value: 'index works: query time exceeded max_query_time' }];

  test('relevance ranks works on matched-word coverage and contiguity, never on lcs', async () => {
    const statements = captureSql();
    await searchEngine.searchWorkIds({ q: 'cultural nationalism' }, 20, 0);
    const [page, count] = statements;
    expect(page).toContain("ranker=expr('sum((word_count + if(min_gaps == 0, word_count, 0))*user_weight)*500");
    expect(page).not.toContain('lcs');
    expect(count).toContain('OPTION ranker=none');
  });

  test('attribute sorts skip ranking entirely', async () => {
    for (const sortBy of ['cited_by_count', 'references_count', 'publication_year', 'id']) {
      const statements = captureSql();
      await searchEngine.searchWorkIds({ q: 'ritual', sort_by: sortBy }, 20, 0);
      expect(statements[0]).toContain('ranker=none');
      expect(statements[0]).not.toContain('ranker=expr');
      restoreStubs();
    }
  });

  test('persons counts skip ranking', async () => {
    const statements = captureSql();
    await searchEngine.searchPersonIds('malinowski', { limit: 5, offset: 0 });
    expect(statements[1]).toContain('OPTION ranker=none');
  });

  test('a page cut short by max_query_time is a statement timeout, never a truncated page', async () => {
    const { isStatementTimeout } = require('../src/utils/db');
    stubMethod(manticore, 'queryWithMeta', async (sql) => ({
      rows: sql.startsWith('SELECT COUNT') ? [{ total: 3 }] : [{ id: 1, w: 1 }],
      meta: sql.startsWith('SELECT COUNT') ? [] : timeoutMeta
    }));
    await assert.rejects(searchEngine.searchWorkIds({ q: 'the' }, 10, 0), (error) => isStatementTimeout(error));
    await assert.rejects(searchEngine.searchPersonIds('silva', { limit: 10, offset: 0 }), (error) => isStatementTimeout(error));
  });

  test('a count cut short by max_query_time is reported inexact with a usable lower bound', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, w: 1 }));
    stubMethod(manticore, 'queryWithMeta', async (sql) => (sql.startsWith('SELECT COUNT')
      ? { rows: [{ total: 0 }], meta: timeoutMeta }
      : { rows: ids, meta: [] }));
    const full = await searchEngine.searchWorkIds({ q: 'the', sort_by: 'id' }, 10, 20);
    expect(full.exact).toBe(false);
    expect(full.total).toBe(31);
    restoreStubs();
    stubMethod(manticore, 'queryWithMeta', async (sql) => (sql.startsWith('SELECT COUNT')
      ? { rows: [{ total: 0 }], meta: timeoutMeta }
      : { rows: ids.slice(0, 4), meta: [] }));
    const last = await searchEngine.searchPersonIds('silva', { limit: 10, offset: 20 });
    expect(last.exact).toBe(false);
    expect(last.total).toBe(24);
  });

  test('autocomplete prefix lookups never run the expression ranker', async () => {
    const statements = captureSql();
    await searchEngine.fetchWorkIdsForPrefix('movimentos soc', 'title', 50);
    expect(statements[0]).toContain("MATCH('@title movimentos soc*')");
    expect(statements[0]).toContain('ORDER BY citation_count DESC, id DESC');
    expect(statements[0]).toContain('ranker=none');
    expect(statements[0]).toContain('expansion_limit=128');
    expect(statements[0]).not.toContain('ranker=expr');
  });
});

describe('Spelling helpers', () => {
  const spelling = require('../src/utils/spelling');

  test('the distance-1 neighbourhood covers deletion, transposition, substitution and insertion', () => {
    const variants = spelling.editsOne('abc');
    for (const expected of ['ac', 'bc', 'bac', 'acb', 'abd', 'xbc', 'abcd', 'xabc']) expect(variants).toContain(expected);
    expect(variants.includes('abc')).toBe(false);
    expect(variants.every(variant => /^[a-z]{2,}$/.test(variant))).toBe(true);
  });

  test('edit distance counts an adjacent transposition as one edit', () => {
    expect(spelling.editDistance('lkuiz', 'luiz')).toBe(1);
    expect(spelling.editDistance('bourdeiu', 'bourdieu')).toBe(1);
    expect(spelling.editDistance('malinowksy', 'malinowski')).toBe(2);
    expect(spelling.editDistance('castor', 'castro')).toBe(1);
    expect(spelling.editDistance('same', 'same')).toBe(0);
  });

  test('only plain words of four or more letters are correctable, accents folded', () => {
    expect(spelling.correctableForm('Antropología')).toBe('antropologia');
    expect(spelling.correctableForm('abc')).toBeNull();
    expect(spelling.correctableForm('3rd')).toBeNull();
    expect(spelling.correctableForm('москва')).toBeNull();
    expect(spelling.statForm('1984')).toBe('1984');
    expect(spelling.statForm('a')).toBeNull();
  });

  test('wildcard seeds for second edits exist only for long words', () => {
    expect(spelling.wildcardSeeds('lkuiz')).toEqual([]);
    const seeds = spelling.wildcardSeeds('malinowksy');
    expect(seeds).toContain('mali');
    expect(seeds.every(seed => seed.length === 4)).toBe(true);
  });

  test('an unknown term takes up to two edits, a dictionary word only one', () => {
    const docs = new Map([['malinowski', 1280], ['malinowsky', 8], ['malinowska', 102]]);
    const unknown = spelling.rankCandidates('malinowksy', docs, 0);
    expect(unknown[0].word).toBe('malinowski');
    expect(unknown[0].distance).toBe(2);
    const known = spelling.rankCandidates('malinowsky', new Map([['malinowski', 1280], ['malinowska', 102]]), 8);
    expect(known.map(candidate => candidate.word)).toEqual(['malinowski']);
  });

  test('a dictionary word is corrected only towards a far more frequent word unless context candidates are asked for', () => {
    const docs = new Map([['luis', 39654], ['luiza', 4232], ['lui', 2]]);
    expect(spelling.rankCandidates('luiz', docs, 15122)).toEqual([]);
    const contextual = spelling.rankCandidates('luiz', docs, 15122, { contextLimit: 2 });
    expect(contextual.map(candidate => candidate.word)).toEqual(['luis', 'luiza']);
    expect(spelling.rankCandidates('xqzt', new Map([['qzt', 1], ['xqzta', 2]]), 0)).toEqual([]);
  });

  test('rewrites with fewer changed terms come first', () => {
    const slot = (term, words) => ({ options: words.map((word, i) => ({ term, word, distance: word === term ? 0 : 1, score: 10 - i })) });
    const rewrites = spelling.enumerateRewrites([slot('aa', ['aa', 'ab']), slot('cc', ['cc', 'cd'])], 10);
    expect(rewrites.map(rewrite => rewrite.changes)).toEqual([1, 1, 2]);
  });

  test('autocorrect is on unless explicitly disabled', () => {
    for (const value of [undefined, null, '', 'true', '1', true]) expect(spelling.isAutocorrectEnabled(value)).toBe(true);
    for (const value of ['false', 'FALSE', '0', false]) expect(spelling.isAutocorrectEnabled(value)).toBe(false);
  });
});

describe('Search query revision', () => {
  const manticore = require('../src/config/manticore');
  const searchEngine = require('../src/services/searchEngine.service');

  const WORKS = {
    1: { text: 'luiz fernando dias duarte da vida nervosa', weight: 30, language: 'pt' },
    2: { text: 'luiz fernando dias duarte familia', weight: 10, language: 'pt' },
    3: { text: 'durkheim suicide', weight: 100, language: 'en' },
    4: { text: 'durkheim suicide sociology', weight: 50, language: 'en' },
    5: { text: 'nervosa anorexia', weight: 5, language: 'en' },
    6: { text: 'luis garcia', weight: 1, language: 'es' },
    7: { text: 'antropolgia urbana', weight: 0, language: 'pt' },
    8: { text: 'luiz silva', weight: 2, language: 'pt' },
    9: { text: 'luiz costa', weight: 2, language: 'pt' },
    ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [100 + i, { text: 'antropologia urbana', weight: 0, language: 'pt' }]))
  };
  const PERSONS = {
    1: { text: 'marcel mauss', weight: 100 },
    2: { text: 'marcel mais', weight: 1 },
    3: { text: 'jean maus', weight: 1 },
    4: { text: 'luiz fernando dias duarte', weight: 29 }
  };

  const fakeManticore = ({ failKeywords = false, cutShortCounts = false, failPageAfter = null } = {}) => {
    const corpora = { works: WORKS, persons: PERSONS };
    const statements = [];
    const words = doc => doc.text.split(' ');
    const docsFor = (table, word) => Object.values(corpora[table]).filter(doc => words(doc).includes(word)).length;
    const vocabulary = table => [...new Set(Object.values(corpora[table]).flatMap(words))];
    const keywordRows = (text, table) => text.split(' ').flatMap((token, i) => {
      const exactPrefix = table === 'works' ? '=' : '';
      if (token.endsWith('*')) {
        const expansions = vocabulary(table).filter(word => word.startsWith(token.slice(0, -1)));
        if (expansions.length === 0) return [{ qpos: i + 1, tokenized: token, normalized: token, docs: 0, hits: 0 }];
        return expansions.map(word => ({ qpos: i + 1, tokenized: token, normalized: `${exactPrefix}${word}`, docs: docsFor(table, word), hits: 0 }));
      }
      return [{ qpos: i + 1, tokenized: token, normalized: token, docs: docsFor(table, token.replace(/^=/, '')), hits: 0 }];
    });
    const matching = sql => {
      const table = /\bFROM persons\b/.test(sql) ? 'persons' : 'works';
      const expr = (sql.match(/MATCH\('([^']*)'\)/) || [])[1] || '';
      const terms = [...new Set(expr.replace(/@\([^)]*\)|@\w+/g, ' ').replace(/[()|]/g, ' ').split(/\s+/).filter(Boolean))];
      const language = (sql.match(/language = '(\w+)'/) || [])[1];
      return Object.entries(corpora[table]).filter(([, doc]) => (!language || doc.language === language)
        && terms.every(term => (term.endsWith('*')
          ? words(doc).some(word => word.startsWith(term.slice(0, -1)))
          : words(doc).includes(term))));
    };
    let pages = 0;
    const isCutShort = sql => cutShortCounts && sql.includes('SUM(');
    const run = (sql, params = []) => {
      statements.push(sql);
      if (sql.startsWith('CALL KEYWORDS')) {
        if (failKeywords) throw new Error('keywords unavailable');
        return keywordRows(params[0], params[1]);
      }
      if (isCutShort(sql)) return [{ total: 0, weight: 0 }];
      const rows = matching(sql);
      if (sql.includes('COUNT(*)')) return [{ total: rows.length, weight: rows.reduce((sum, [, doc]) => sum + doc.weight, 0) }];
      pages += 1;
      if (failPageAfter !== null && pages > failPageAfter) throw new Error('page query failed');
      return rows.map(([id]) => ({ id: Number(id), w: 1 }));
    };
    const cutShortMeta = [{ Variable_name: 'warning', Value: 'query time exceeded max_query_time' }];
    stubMethod(manticore, 'query', async (sql, params) => run(sql, params));
    stubMethod(manticore, 'queryWithMeta', async (sql, params) => ({ rows: run(sql, params), meta: isCutShort(sql) ? cutShortMeta : [] }));
    return statements;
  };

  const ranked = statements => statements.filter(sql => sql.includes('ranker=expr'));

  test('a misspelled term with no dictionary entry is corrected and the corrected query is served', async () => {
    const statements = fakeManticore();
    const result = await searchEngine.searchWorkIds({ q: 'Lkuiz Fernando Dias Duarte' }, 10, 0);
    expect(result.ids.sort()).toEqual([1, 2]);
    expect(result.total).toBe(2);
    expect(result.revision).toEqual({
      status: 'corrected',
      applied: true,
      original: { q: 'lkuiz fernando dias duarte' },
      revised: { q: 'luiz fernando dias duarte' },
      corrections: [{ parameter: 'q', term: 'lkuiz', replacement: 'luiz', edit_distance: 1 }],
      dropped_terms: [],
      original_total: 0,
      revised_total: 2,
      revised_total_exact: true
    });
    for (const sql of ranked(statements)) {
      const expr = sql.match(/MATCH\('([^']*)'\)/)[1];
      expect(/[*=]/.test(expr)).toBe(false);
    }
  });

  test('autocorrect=false keeps the empty result and only suggests the correction', async () => {
    fakeManticore();
    const result = await searchEngine.searchWorkIds({ q: 'lkuiz fernando dias duarte', autocorrect: 'false' }, 10, 0);
    expect(result.ids).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.revision.status).toBe('suggested');
    expect(result.revision.applied).toBe(false);
    expect(result.revision.revised).toEqual({ q: 'luiz fernando dias duarte' });
    expect(result.revision.revised_total).toBe(2);
  });

  test('a valid word that matches nothing together with the rest is dropped', async () => {
    fakeManticore();
    const result = await searchEngine.searchWorkIds({ q: 'durkheim suicide nervosa' }, 10, 0);
    expect(result.ids.sort()).toEqual([3, 4]);
    expect(result.revision.status).toBe('relaxed');
    expect(result.revision.revised).toEqual({ q: 'durkheim suicide' });
    expect(result.revision.dropped_terms).toEqual([{ parameter: 'q', term: 'nervosa' }]);
    expect(result.revision.corrections).toEqual([]);
  });

  test('explicit field filters are corrected but never dropped', async () => {
    fakeManticore();
    const result = await searchEngine.searchWorkIds({ author: 'xqzw duarte' }, 10, 0);
    expect(result.total).toBe(0);
    expect(result.revision).toBeNull();
  });

  test('no revision when the zero is explained by attribute filters', async () => {
    const statements = fakeManticore();
    const result = await searchEngine.searchWorkIds({ q: 'luiz duarte', language: 'en' }, 10, 0);
    expect(result.total).toBe(0);
    expect(result.revision).toBeNull();
    expect(statements.some(sql => sql.startsWith('CALL KEYWORDS') && sql.includes('fold_wildcards'))).toBe(false);
  });

  test('a rare misspelling with a few hits gets a suggestion on the first page only', async () => {
    fakeManticore();
    const first = await searchEngine.searchWorkIds({ q: 'antropolgia urbana' }, 10, 0);
    expect(first.ids).toEqual([7]);
    expect(first.revision).toMatchObject({
      status: 'suggested',
      applied: false,
      revised: { q: 'antropologia urbana' },
      original_total: 1,
      revised_total: 60
    });
    restoreStubs();
    const statements = fakeManticore();
    const second = await searchEngine.searchWorkIds({ q: 'antropolgia urbana' }, 10, 10);
    expect(second.revision).toBeNull();
    expect(statements.some(sql => sql.startsWith('CALL KEYWORDS'))).toBe(false);
  });

  test('correct queries with results and no closer frequent word run no revision counts', async () => {
    const statements = fakeManticore();
    const result = await searchEngine.searchWorkIds({ q: 'durkheim suicide' }, 10, 0);
    expect(result.total).toBe(2);
    expect(result.revision).toBeNull();
    expect(statements.filter(sql => sql.includes('SUM('))).toHaveLength(0);
  });

  test('person names are corrected towards the better-known match', async () => {
    fakeManticore();
    const result = await searchEngine.searchPersonIds('marcel maus', { limit: 10, offset: 0 });
    expect(result.ids).toEqual([1]);
    expect(result.revision.corrections).toEqual([{ parameter: 'q', term: 'maus', replacement: 'mauss', edit_distance: 1 }]);
  });

  test('a failing dictionary lookup leaves the original result untouched and marks the revision degraded', async () => {
    fakeManticore({ failKeywords: true });
    const result = await searchEngine.searchWorkIds({ q: 'lkuiz duarte' }, 10, 0);
    expect(result.total).toBe(0);
    expect(result.revision).toBeNull();
    expect(result.revisionDegraded).toBe(true);
  });

  test('a completed revision, or one with nothing to revise, is not degraded', async () => {
    fakeManticore();
    expect((await searchEngine.searchWorkIds({ q: 'lkuiz fernando dias duarte' }, 10, 0)).revisionDegraded).toBe(false);
    expect((await searchEngine.searchWorkIds({ q: 'durkheim suicide' }, 10, 0)).revisionDegraded).toBe(false);
    expect((await searchEngine.searchWorkIds({ q: 'luiz duarte', language: 'en' }, 10, 0)).revisionDegraded).toBe(false);
  });

  test('revision counts cut short by max_query_time leave the zero result degraded instead of final', async () => {
    fakeManticore({ cutShortCounts: true });
    const result = await searchEngine.searchWorkIds({ q: 'lkuiz fernando dias duarte' }, 10, 0);
    expect(result.total).toBe(0);
    expect(result.revision).toBeNull();
    expect(result.revisionDegraded).toBe(true);
  });

  test('a failed re-run of the revised query serves the literal result with a suggestion, degraded', async () => {
    fakeManticore({ failPageAfter: 1 });
    const result = await searchEngine.searchWorkIds({ q: 'lkuiz fernando dias duarte' }, 10, 0);
    expect(result.ids).toEqual([]);
    expect(result.revision).toMatchObject({ status: 'suggested', applied: false, revised: { q: 'luiz fernando dias duarte' } });
    expect(result.revisionDegraded).toBe(true);
  });

  test('works, persons and publications flag a degraded revision and never cache it', async () => {
    const cacheService = require('../src/services/cache.service');
    const { sequelize } = require('../src/models');
    const writes = [];
    stubResolved(sequelize, 'query', []);
    stubMethod(cacheService, 'get', async () => null);
    stubMethod(cacheService, 'set', async (key) => { writes.push(key); return true; });
    fakeManticore({ failKeywords: true });
    const works = await worksService.getWorks({ search: 'lkuiz duarte', page: 1, limit: 10 });
    expect(works.meta.query_revision_degraded).toBe(true);
    const persons = await personsService.searchPersons('marcel mauz', { page: 1, limit: 10 });
    expect(persons.meta.query_revision_degraded).toBe(true);
    const ft = await searchEngine.fetchWorkIdsForFilters({ q: 'lkuiz fernando' }, 5000);
    expect(ft.revisionDegraded).toBe(true);
    expect(writes).toEqual([]);

    restoreStubs();
    stubResolved(sequelize, 'query', []);
    stubMethod(cacheService, 'get', async () => null);
    stubMethod(cacheService, 'set', async (key) => { writes.push(key); return true; });
    fakeManticore();
    const healthy = await personsService.searchPersons('marcel mauss', { page: 1, limit: 10 });
    expect(healthy.meta.query_revision_degraded).toBeUndefined();
    expect(writes).toEqual(['persons:search:v5:1:marcel mauss:10:0:all']);
  });

  test('/publications full-text resolution is corrected too', async () => {
    fakeManticore();
    const result = await searchEngine.fetchWorkIdsForFilters({ q: 'lkuiz fernando' }, 5000);
    expect(result.ids.sort()).toEqual([1, 2]);
    expect(result.revision.revised).toEqual({ q: 'luiz fernando' });
  });

  test('autocomplete corrects completed words and leaves a valid trailing prefix alone', async () => {
    fakeManticore();
    const revised = await searchEngine.revisePrefixQuery('lkuiz fernando d');
    expect(revised.query).toBe('luiz fernando d');
    expect(revised.revision.corrections[0]).toEqual({ parameter: 'q', term: 'lkuiz', replacement: 'luiz', edit_distance: 1 });
    expect(await searchEngine.revisePrefixQuery('luiz fernando dias duar')).toBeNull();
  });
});

describe('Query revision plumbing', () => {
  test('GET /works rejects a non-boolean autocorrect', async () => {
    const req = createMockReq({ method: 'GET', path: '/works', query: { q: 'ritual', autocorrect: 'maybe' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: worksRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(400);
    expect(res.body.errors[0].path).toBe('autocorrect');
  });

  test('GET /works passes autocorrect through and returns query_revision in meta', async () => {
    let captured = null;
    const revision = { status: 'corrected', applied: true, original: { q: 'lkuiz' }, revised: { q: 'luiz' } };
    stubMethod(worksService, 'getWorks', async (filters) => {
      captured = filters;
      return { data: [], pagination: pageMeta(1, 10, 0), meta: { match_mode: 'any_publication', query_revision: revision } };
    });
    const req = createMockReq({ method: 'GET', path: '/works', query: { q: 'lkuiz', autocorrect: 'false' } });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router: worksRouter, method: 'get', path: '/', req, res });
    expect(res.statusCode).toBe(200);
    expect(captured.autocorrect).toBe('false');
    expect(res.body.meta.query_revision).toEqual(revision);
  });

  test('search wrappers forward degraded flags and cache only final results', async () => {
    const cacheService = require('../src/services/cache.service');
    const writes = [];
    stubMethod(cacheService, 'get', async () => null);
    stubMethod(cacheService, 'set', async (key) => { writes.push(key.split(':').slice(0, 2).join(':')); return true; });
    const note = 'This sort exceeded the statement budget.';
    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 5, 0), meta: { page_degraded: true, note, pagination_total_exact: false } });
    const degradedPage = await searchService.searchWorks('', { type: 'ARTICLE', sort_by: 'cited_by_count', page: 1, limit: 5 });
    expect(degradedPage.meta.page_degraded).toBe(true);
    expect(degradedPage.meta.note).toBe(note);
    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 5, 0), meta: { pagination_total_exact: true, query_revision_degraded: true } });
    stubResolved(personsService, 'searchPersons', { data: [], pagination: pageMeta(1, 5, 0), meta: { pagination_total_exact: true } });
    const degradedRevision = await searchService.searchWorks('degraded lkuiz', { page: 1, limit: 5 });
    expect(degradedRevision.meta.query_revision_degraded).toBe(true);
    const global = await searchService.globalSearch('degraded lkuiz global', { limit: 5 });
    expect(global.data.works.query_revision_degraded).toBe(true);
    expect(global.data.persons.query_revision_degraded).toBeUndefined();
    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 5, 11), meta: { pagination_total_exact: false } });
    await searchService.searchWorks('inexact total', { page: 1, limit: 5 });
    expect(writes).toEqual(['search:persons']);

    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 5, 3), meta: { pagination_total_exact: true } });
    await searchService.searchWorks('final result', { page: 1, limit: 5 });
    expect(writes).toEqual(['search:persons', 'search:works']);
  });

  test('works search and global search forward query_revision from the works and persons services', async () => {
    const revision = { status: 'corrected', applied: true, original: { q: 'plumbing lkuiz' }, revised: { q: 'plumbing luiz' } };
    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 5, 0), meta: { query_revision: revision } });
    stubResolved(personsService, 'searchPersons', { data: [], pagination: pageMeta(1, 5, 0), meta: { query_revision: revision } });
    const works = await searchService.searchWorks('plumbing lkuiz', { page: 1, limit: 5 });
    expect(works.meta.query_revision).toEqual(revision);
    const global = await searchService.globalSearch('plumbing lkuiz global', { limit: 5 });
    expect(global.data.works.query_revision).toEqual(revision);
    expect(global.data.persons.query_revision).toEqual(revision);
  });
});

describe('Work review relations', () => {
  const { formatWorkDetails, formatReviewRelations } = require('../src/dto/work.dto');

  test('a work without review links gets an empty, explicit block', () => {
    const details = formatWorkDetails({ id: 9, title: 'Plain work' });
    expect(details.review_relations).toEqual({
      is_review: false,
      reviews_of: [],
      is_reviewed: false,
      reviewed_by: [],
      reviewed_by_total: 0,
      reviewed_by_has_more: false
    });
  });

  test('a review lists the works it reviews with their authors and the reviewing publications', () => {
    const out = formatReviewRelations({
      reviews_of: [{
        work_id: 24203129,
        title: 'The social psychology of protest',
        subtitle: null,
        publication_year: 1997,
        via_publication_ids: '1082976,1116184277',
        authors: [
          { person_id: 7, preferred_name: 'Bert Klandermans', role: 'AUTHOR', position: 1 },
          { person_id: 7, preferred_name: 'Bert Klandermans', role: 'EDITOR', position: 1 }
        ]
      }]
    });
    expect(out.is_review).toBe(true);
    expect(out.is_reviewed).toBe(false);
    expect(out.reviews_of[0]).toMatchObject({
      work_id: 24203129,
      publication_year: 1997,
      authors_preview: ['Bert Klandermans'],
      via_publication_ids: [1082976, 1116184277],
      _links: { self: '/works/24203129' }
    });
    expect(out.reviews_of[0].contributors_preview.length).toBe(1);
  });

  test('a reviewed work lists its reviews with venue, reviewers and links', () => {
    const out = formatReviewRelations({
      reviewed_by: [
        {
          publication_id: 1128473948,
          work_id: 23384268,
          type: 'REVIEW',
          publication_year: 1987,
          publication_date: '1987-01-01',
          doi: '10.1016/0277-3791(87)90024-2',
          venue_id: 51,
          venue_name: 'Quaternary Science Reviews',
          venue_abbreviated_name: 'Quat. Sci. Rev.',
          title: 'Environmental magnetism',
          same_work: false,
          authors: [{ person_id: 3, preferred_name: 'Joel B Dearing', role: 'AUTHOR', position: 1 }]
        },
        {
          publication_id: 1022378,
          work_id: 2515627,
          type: 'REVIEW',
          publication_year: 1999,
          same_work: true,
          authors: []
        }
      ],
      reviewed_by_total: 2,
      reviewed_by_has_more: false
    });
    expect(out.is_reviewed).toBe(true);
    expect(out.reviewed_by_total).toBe(2);
    expect(out.reviewed_by[0]).toMatchObject({
      publication_id: 1128473948,
      work_id: 23384268,
      type: 'REVIEW',
      venue: { id: 51, name: 'Quaternary Science Reviews', abbreviated_name: 'Quat. Sci. Rev.' },
      authors_preview: ['Joel B Dearing'],
      same_work: false,
      _links: { self: '/publications/1128473948', work: '/works/23384268' }
    });
    expect(out.reviewed_by[1].same_work).toBe(true);
    expect(out.reviewed_by[1].venue).toBeNull();
  });

  test('the reviewed-by total never under-reports the rows it carries', () => {
    const out = formatReviewRelations({ reviewed_by: [{ publication_id: 1, work_id: 2 }], reviewed_by_total: 0 });
    expect(out.reviewed_by_total).toBe(1);
    expect(out.is_reviewed).toBe(true);
  });
});

describe('Publication review relations', () => {
  const { formatPublicationDetails, formatPublicationEntry } = require('../src/dto/publication.dto');

  test('a review publication carries reviewed_work_id and the reviewed work', () => {
    const details = formatPublicationDetails(
      { publication_id: 1128473948, work_id: 23384268, reviewed_id: 23400326 },
      {
        review_relations: {
          reviews_of: [{
            work_id: 23400326,
            title: 'Environmental Magnetism',
            publication_year: 1986,
            via_publication_ids: '1128473948',
            same_work: false,
            authors: [{ person_id: 1, preferred_name: 'Roy Thompson', role: 'AUTHOR', position: 1 }]
          }]
        }
      }
    );
    expect(details.reviewed_work_id).toBe(23400326);
    expect(details.review_relations.is_review).toBe(true);
    expect(details.review_relations.reviews_of[0]).toMatchObject({
      work_id: 23400326,
      via_publication_ids: [1128473948],
      same_work: false,
      authors_preview: ['Roy Thompson'],
      _links: { self: '/works/23400326' }
    });
  });

  test('a review collapsed into its own book is a review of its parent work', () => {
    const details = formatPublicationDetails(
      { publication_id: 1022378, work_id: 2515627, reviewed_id: 2515627 },
      { review_relations: { reviews_of: [{ work_id: 2515627, via_publication_ids: '1022378', same_work: true }] } }
    );
    expect(details.reviewed_work_id).toBe(2515627);
    expect(details.review_relations.reviews_of[0].same_work).toBe(true);
  });

  test('a publication without review links still carries the empty block', () => {
    const details = formatPublicationDetails({ publication_id: 606327, work_id: 2052052 }, {});
    expect(details.reviewed_work_id).toBeNull();
    expect(details.review_relations.is_review).toBe(false);
    expect(details.review_relations.reviewed_by).toEqual([]);
  });

  test('work-level publication entries keep reviewed_work_id but not the per-publication block', () => {
    const entry = formatPublicationEntry({ publication_id: 1128473948, work_id: 23384268, reviewed_id: 23400326 });
    expect(entry.reviewed_work_id).toBe(23400326);
    expect(Object.prototype.hasOwnProperty.call(entry, 'review_relations')).toBe(false);
  });
});

describe('Pagination contract', () => {
  const { normalizePagination } = require('../src/utils/pagination');

  test('an explicit offset is served as given, not snapped to a page boundary', () => {
    expect(normalizePagination({ offset: '15', limit: '10' })).toEqual({ page: 2, limit: 10, offset: 15 });
    expect(normalizePagination({ offset: '15', page: '1', limit: '10' })).toEqual({ page: 2, limit: 10, offset: 15 });
  });

  test('page drives the offset when no offset is given; limits are clamped', () => {
    expect(normalizePagination({ page: '3', limit: '20' })).toEqual({ page: 3, limit: 20, offset: 40 });
    expect(normalizePagination({ offset: '', page: '2', limit: '500' })).toEqual({ page: 2, limit: 100, offset: 100 });
    expect(normalizePagination({ offset: '-5', limit: '10' })).toEqual({ page: 1, limit: 10, offset: 0 });
  });
});

describe('Cache TTL resolution', () => {
  const cacheService = require('../src/services/cache.service');

  test('numeric TTLs passed by callers are honoured', () => {
    expect(cacheService.resolveTtl(86400)).toBe(86400);
    expect(cacheService.resolveTtl(60)).toBe(60);
  });

  test('named TTLs resolve through the table and unknown names fall back to the default', () => {
    expect(cacheService.resolveTtl('signatures_statistics')).toBe(cacheService.defaultTTL.signatures_statistics);
    expect(cacheService.resolveTtl('nope')).toBe(cacheService.defaultTTL.default);
    expect(cacheService.resolveTtl(0)).toBe(cacheService.defaultTTL.default);
  });

  test('count outcomes are reused per statement and kept longer when exact', async () => {
    const store = new Map();
    const ttls = [];
    stubMethod(cacheService, 'get', async (key) => store.get(key) || null);
    stubMethod(cacheService, 'set', async (key, value, ttl) => { store.set(key, value); ttls.push(ttl); return true; });
    let runs = 0;
    const produce = async () => { runs += 1; return { total: 42, exact: true }; };
    const first = await cacheService.rememberCount('works:count:v1', 'SELECT COUNT(*) FROM t WHERE a = ?', [1], produce);
    const again = await cacheService.rememberCount('works:count:v1', 'SELECT COUNT(*) FROM t WHERE a = ?', [1], produce);
    await cacheService.rememberCount('works:count:v1', 'SELECT COUNT(*) FROM t WHERE a = ?', [2], produce);
    expect(first).toEqual({ total: 42, exact: true });
    expect(again).toEqual(first);
    expect(runs).toBe(2);
    expect([...store.keys()].every((key) => key.startsWith('works:count:v1:'))).toBe(true);
    await cacheService.rememberCount('works:count:v1', 'SELECT 1', [], async () => ({ total: 7, exact: false }));
    expect(ttls).toEqual([3600, 3600, 600]);
  });

  test('degraded pages, degraded revisions and inexact full-text totals are not cacheable', () => {
    expect(cacheService.isCacheableResult(undefined)).toBe(true);
    expect(cacheService.isCacheableResult({ pagination_total_exact: true })).toBe(true);
    expect(cacheService.isCacheableResult({ pagination_total_exact: false })).toBe(true);
    expect(cacheService.isCacheableResult({ pagination_total_exact: false }, { fullText: true })).toBe(false);
    expect(cacheService.isCacheableResult({ page_degraded: true })).toBe(false);
    expect(cacheService.isCacheableResult({ query_revision_degraded: true, pagination_total_exact: true }, { fullText: true })).toBe(false);
  });
});

describe('Dashboard health derivation', () => {
  const { determineHealthStatus } = require('../src/dto/dashboard.dto');

  test('health status follows real dependency reachability', () => {
    expect(determineHealthStatus({ database: true, search_engine: true, cache: true })).toBe('healthy');
    expect(determineHealthStatus({ database: true, search_engine: false, cache: true })).toBe('degraded');
    expect(determineHealthStatus({ database: true, search_engine: true, cache: 'disabled' })).toBe('healthy');
    expect(determineHealthStatus({ database: false, search_engine: true, cache: true })).toBe('unhealthy');
    expect(determineHealthStatus({})).toBe('unknown');
  });
});

describe('Collaboration pair shape', () => {
  const { formatTopCollaboration } = require('../src/dto/collaborations.dto');

  test('one strength scale and an offset-aware ranking for every collaboration surface', () => {
    const pair = (count) => formatTopCollaboration({
      person1_id: 1, person2_id: 2, collaboration_count: count, avg_citations_together: 1.5,
      first_collaboration_year: 2000, latest_collaboration_year: 2004
    }, 11);
    expect(pair(2).metrics.collaboration_strength).toBe('weak');
    expect(pair(3).metrics.collaboration_strength).toBe('moderate');
    expect(pair(5).metrics.collaboration_strength).toBe('strong');
    expect(pair(10).metrics.collaboration_strength).toBe('very_strong');
    expect(pair(3).ranking).toBe(11);
    expect(pair(3).timespan.collaboration_years).toBe(5);
  });
});

describe('Operator scripts host role', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const library = path.join(__dirname, '../scripts/lib/host-role.sh');

  const resolve = (declared, ...args) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-role-'));
    const envFile = path.join(dir, 'env');
    fs.writeFileSync(envFile, declared ? `PORT=1201\nETHNOS_HOST_ROLE=${declared}\n` : 'PORT=1201\n');
    const run = spawnSync('bash', ['-c', 'source "$0"; resolve_host_role "$@" || exit 2; echo "$HOST_ROLE|${HOST_ARGS[*]-}"', library, ...args], {
      env: { ...process.env, ENV_FILE: envFile }, encoding: 'utf8'
    });
    fs.rmSync(dir, { recursive: true });
    return run.status === 0 ? run.stdout.trim() : run.status;
  };

  test('the env file declares the role and a contradicting flag is refused', () => {
    expect(resolve('prod', 'all')).toBe('prod|all');
    expect(resolve('dev', 'all', '--dev')).toBe('dev|all');
    expect(resolve('prod', 'all', '--dev')).toBe(2);
    expect(resolve('dev', '--prod')).toBe(2);
  });

  test('an undeclared or invalid role never falls back to a default', () => {
    expect(resolve('', 'status')).toBe(2);
    expect(resolve('', '--prod', 'status')).toBe('prod|status');
    expect(resolve('', '--prod', '--dev')).toBe(2);
    expect(resolve('staging', 'status')).toBe(2);
  });
});

describe('Hidden persons (profile_hidden)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { sequelize } = require('../src/models');
  const cacheService = require('../src/services/cache.service');
  const metricsService = require('../src/services/metrics.service');
  const signaturesService = require('../src/services/signatures.service');
  const autocompleteService = require('../src/services/autocomplete.service');
  const searchEngine = require('../src/services/searchEngine.service');
  const { hydrateAuthorsForWorks } = require('../src/utils/hydration');
  const { formatWorkDetails } = require('../src/dto/work.dto');
  const { contributorNames, countDistinctContributors } = require('../src/dto/helpers');

  const HIDDEN = 70;
  const VISIBLE = 71;
  const maskedId = (sql, alias, expression) => sql.includes(`IF(${alias}.profile_hidden = 0, ${expression}, NULL)`);

  const authorshipRows = (sql) => {
    const mask = maskedId(sql, 'p', 'a.person_id');
    const masked = (id) => (mask && id === HIDDEN ? null : id);
    return [
      { work_id: 1, person_id: masked(HIDDEN), role: 'AUTHOR', position: 1, is_corresponding: 0, preferred_name: 'Hidden Person' },
      { work_id: 1, person_id: masked(VISIBLE), role: 'AUTHOR', position: 2, is_corresponding: 0, preferred_name: 'Visible Person' },
      { work_id: 1, person_id: masked(HIDDEN), role: 'EDITOR', position: 1, is_corresponding: 0, preferred_name: 'Hidden Person' }
    ];
  };

  const recordStatements = (respond = () => []) => {
    const statements = [];
    stubResolved(cacheService, 'get', null);
    stubResolved(cacheService, 'set', true);
    stubMethod(sequelize, 'query', async (sql, options = {}) => {
      statements.push(sql);
      return respond(sql, options);
    });
    return statements;
  };

  test('a byline keeps the hidden person\'s name and roles but never their id', async () => {
    recordStatements((sql) => (sql.includes('FROM authorships a') ? authorshipRows(sql) : []));
    const authors = (await hydrateAuthorsForWorks([1], 5)).get(1);
    expect(authors.map((a) => a.person_id)).toEqual([null, VISIBLE, null]);
    expect(contributorNames(authors)).toEqual(['Hidden Person', 'Visible Person']);
    expect(countDistinctContributors(authors)).toBe(2);
  });

  test('a work card shows a hidden first author as plain text', async () => {
    recordStatements((sql) => {
      if (sql.includes('FROM authorships a')) return authorshipRows(sql);
      if (sql.includes('COUNT(DISTINCT person_id)')) return [{ work_id: 1, total: 2 }];
      if (sql.includes('WHERE w.id IN')) return [{ id: 1, title: 'A work', publication_id: 9, work_type: 'ARTICLE' }];
      return [];
    });
    const [card] = await worksService._hydrateWorkList([1], { sql: '', params: [] }, { dataSource: 'test', engine: 'MariaDB' });
    expect(card.first_author).toEqual({ person_id: null, name: 'Hidden Person' });
    expect(card.first_author_id).toBeNull();
    expect(card.authors_preview).toEqual(['Hidden Person', 'Visible Person']);
    expect(card.contributors_preview[0]).toEqual({ person_id: null, name: 'Hidden Person', role: 'AUTHOR', roles: ['AUTHOR', 'EDITOR'], position: 1 });
    expect(card.contributors_preview[1].person_id).toBe(VISIBLE);
    expect(card.author_count).toBe(2);
  });

  test('the work page nulls the id and identifiers of a hidden author and keeps the affiliation', async () => {
    recordStatements((sql) => {
      if (/FROM works w\s+WHERE w\.id = \?/.test(sql)) return [{ id: 1, title: 'A work' }];
      if (sql.includes('LEFT JOIN organizations o ON o.id = a.affiliation_id')) {
        const hide = (expression, value) => (maskedId(sql, 'p', expression) ? null : value);
        return [{
          person_id: hide('a.person_id', HIDDEN), role: 'AUTHOR', position: 1, is_corresponding: 0,
          preferred_name: 'Hidden Person', given_names: 'Hidden', family_name: 'Person',
          orcid: hide('p.orcid', '0000-0000-0000-0001'), scopus_id: hide('p.scopus_id', '55'), lattes_id: hide('p.lattes_id', '66'),
          affiliation_id: 4, affiliation_name: 'ETH Zurich', affiliation_type: 'UNIVERSITY', affiliation_country: 'CH'
        }];
      }
      return [];
    });
    const result = await worksService.getWorkById(1);
    const [author] = result.data.authors;
    expect(author.person_id).toBeNull();
    expect(author.identifiers).toEqual({ orcid: null, scopus_id: null, lattes_id: null });
    expect(author.preferred_name).toBe('Hidden Person');
    expect(author.affiliation.name).toBe('ETH Zurich');
    expect(result.data.contributors[0].person_id).toBeNull();
    expect(result.data.authors_count).toBe(1);
  });

  test('every person-scoped read answers as for an unknown id, before any cache', async () => {
    const statements = recordStatements((sql) => (sql.includes('p.profile_hidden = 0 LIMIT 1') ? [] : [{ total: 1 }]));
    stubResolved(cacheService, 'get', { id: HIDDEN, preferred_name: 'Stale cached copy' });
    expect(await personsService.getPersonById(HIDDEN)).toBeNull();
    expect(await personsService.getPersonWorks(HIDDEN, { page: 1, limit: 10 })).toBeNull();
    expect(await personsService.getPersonSignatures(HIDDEN, { page: 1, limit: 10 })).toBeNull();
    expect(await collaborationsService.getPersonCollaborators(HIDDEN, {})).toBeNull();
    expect(await collaborationsService.getCollaborationNetwork(HIDDEN, 1)).toBeNull();
    expect(await instructorsService.getInstructorById(HIDDEN)).toBeNull();
    expect(await instructorsService.getInstructorStatistics(HIDDEN)).toBeNull();
    expect((await instructorsService.getInstructorCourses(HIDDEN, { limit: 20, offset: 0 })).data).toEqual([]);
    expect(statements.every((sql) => sql.includes('p.profile_hidden = 0 LIMIT 1'))).toBe(true);
  });

  test('the person routes answer 404 when the service finds no visible person', async () => {
    const cases = [
      { router: personsRouter, path: '/:id', url: '/persons/70', target: personsService, method: 'getPersonById' },
      { router: personsRouter, path: '/:id/works', url: '/persons/70/works', target: personsService, method: 'getPersonWorks' },
      { router: personsRouter, path: '/:id/signatures', url: '/persons/70/signatures', target: personsService, method: 'getPersonSignatures' },
      { router: collaborationsRouter, path: '/persons/:id/collaborators', url: '/persons/70/collaborators', target: collaborationsService, method: 'getPersonCollaborators' },
      { router: collaborationsRouter, path: '/persons/:id/network', url: '/persons/70/network', target: collaborationsService, method: 'getCollaborationNetwork' },
      { router: instructorsRouter, path: '/:id', url: '/instructors/70', target: instructorsService, method: 'getInstructorById' }
    ];
    for (const entry of cases) {
      stubResolved(entry.target, entry.method, null);
      const req = createMockReq({ method: 'GET', path: entry.url, params: { id: '70' } });
      const res = withResponseFormatter(req, createMockRes());
      await invokeRouter({ router: entry.router, method: 'get', path: entry.path, req, res });
      expect(res.statusCode).toBe(404);
    }
  });

  test('person listings and rankings select visible persons only', async () => {
    const statements = recordStatements((sql) => (sql.includes('COUNT(') ? [{ total: 0 }] : []));
    stubResolved(searchEngine, 'searchPersonIds', { ids: [VISIBLE, HIDDEN], total: 2, exact: true });
    stubResolved(autocompleteService, '_fetchWorkIdsByPrefix', [1]);

    await personsService.getPersons({ page: 1, limit: 10 });
    await personsService.getPersons({ page: 1, limit: 10, signature: 'SMITH J' });
    await personsService.searchPersons('person', { page: 1, limit: 10 });
    await metricsService.getPersonProduction({ page: 1, limit: 10 });
    await collaborationsService.rankCollaborationPairs({ minCollaborations: 2, limit: 10, offset: 0 });
    await signaturesService.getSignaturePersons(3, { limit: 10, offset: 0 });
    await autocompleteService.getAuthorSuggestions('person', 5);
    const personReads = statements.filter((sql) => /FROM persons p\b|JOIN persons p\b/.test(sql));
    expect(personReads.length).toBeGreaterThanOrEqual(8);
    for (const sql of personReads) expect(sql).toContain('p.profile_hidden = 0');

    statements.length = 0;
    await venuesService._loadTopAuthors(5, 10);
    await orgsService.loadTopAuthors(5);
    expect(statements).toHaveLength(2);
    for (const sql of statements) {
      expect(sql).toContain('a.person_id NOT IN (SELECT hp.id FROM persons hp WHERE hp.profile_hidden = 1)');
    }
  });

  test('a person search hit that is hidden is never hydrated', async () => {
    recordStatements((sql) => (sql.includes('p.profile_hidden = 0')
      ? [{ id: VISIBLE, preferred_name: 'Visible Person', total_works: 3 }]
      : [{ id: VISIBLE, preferred_name: 'Visible Person', total_works: 3 }, { id: HIDDEN, preferred_name: 'Hidden Person', total_works: 9 }]));
    stubResolved(searchEngine, 'searchPersonIds', { ids: [HIDDEN, VISIBLE], total: 2, exact: true });
    const result = await personsService.searchPersons('person', { page: 1, limit: 10 });
    expect(result.data.map((person) => person.id)).toEqual([VISIBLE]);
  });

  test('the persons index leaves hidden persons out, and the delta kill-list still removes them from main', () => {
    const conf = fs.readFileSync(path.join(__dirname, '../config/manticore.conf'), 'utf8');
    const source = (name) => conf.slice(conf.indexOf(`source ${name} `), conf.indexOf('}', conf.indexOf(`source ${name} `)));
    for (const name of ['persons_main', 'persons_delta']) {
      const sqlQuery = source(name).split('sql_attr_uint')[0];
      expect(sqlQuery).toContain('AND p.profile_hidden = 0');
    }
    expect(source('persons_delta').split('sql_query_killlist')[1]).not.toContain('profile_hidden');
  });

  test('a work page shows no hidden person\'s link even when the DTO receives one entry per role', () => {
    const detail = formatWorkDetails({
      id: 1,
      authors: [
        { person_id: null, preferred_name: 'Hidden Person', identifiers: { orcid: null, scopus_id: null, lattes_id: null }, role: 'AUTHOR', position: 1 },
        { person_id: null, preferred_name: 'Hidden Person', identifiers: { orcid: null, scopus_id: null, lattes_id: null }, role: 'EDITOR', position: 1 }
      ]
    });
    expect(detail.contributors).toHaveLength(1);
    expect(detail.contributors[0].roles).toEqual(['AUTHOR', 'EDITOR']);
    expect(detail.contributors[0].person_id).toBeNull();
    expect(detail.contributor_roles).toEqual({ AUTHOR: 1, EDITOR: 1 });
  });
});
