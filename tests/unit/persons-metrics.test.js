process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { invokeRouter } = require('../helpers/router-invoke');
const { stubMethod, stubResolved } = require('../helpers/stubs');

const personsRouter = require('../../src/routes/persons');
const collaborationsRouter = require('../../src/routes/collaborations');
const metricsRouter = require('../../src/routes/metrics');
const signaturesRouter = require('../../src/routes/signatures');
const personsService = require('../../src/services/persons.service');
const collaborationsService = require('../../src/services/collaborations.service');
const metricsService = require('../../src/services/metrics.service');
const signaturesService = require('../../src/services/signatures.service');
const searchEngine = require('../../src/services/searchEngine.service');
const cacheService = require('../../src/services/cache.service');
const { sequelize } = require('../../src/config/database');
const { primaryPublicationId } = require('../../src/utils/db');

const statementTimeout = () => {
  const error = new Error('Query execution was interrupted (max_statement_time exceeded)');
  error.original = { code: 'ER_STATEMENT_TIMEOUT', errno: 1969 };
  return error;
};

const captureStatements = (answer) => {
  const statements = [];
  const writes = [];
  stubResolved(cacheService, 'get', null);
  stubMethod(cacheService, 'set', async (key, value) => {
    writes.push({ key, value });
    return true;
  });
  stubMethod(sequelize, 'query', async (sql, options = {}) => {
    statements.push({ sql, params: options.replacements });
    return answer(sql, options.replacements);
  });
  return { statements, writes };
};

const callRoute = async (router, path, routePath, query = {}, params = {}) => {
  const req = createMockReq({ method: 'GET', path, query, params });
  const res = withResponseFormatter(req, createMockRes());
  await invokeRouter({ router, method: 'get', path: routePath, req, res });
  return res;
};

const VISIBLE_PROBE = 'p.profile_hidden = 0 LIMIT 1';

describe('Persons: profile blocks', () => {
  const personAnswer = (failing = []) => (sql) => {
    if (sql.includes(VISIBLE_PROBE)) return [{ ok: 1 }];
    if (sql.includes('SELECT p.*')) return [{ id: 5, preferred_name: 'Jane Doe', total_works: 3, name_signature: 'DOE J' }];
    if (sql.includes('works_as_author')) return [{ works_as_author: 2, works_as_editor: 1 }];
    if (sql.includes('a.affiliation_id AS organization_id')) {
      if (failing.includes('primary_affiliation')) throw statementTimeout();
      return [{ organization_id: 9, name: 'Org', type: 'UNIVERSITY', country_code: 'BR' }];
    }
    if (sql.includes('FROM authorships a\n          JOIN work_subjects')) {
      if (failing.includes('subject_expertise')) throw new Error('connection lost');
      return [{ subject_id: 1, term: 'ritual', vocabulary: 'Keyword', works_count: 2 }];
    }
    if (sql.includes('shared_works_count')) {
      if (failing.includes('top_collaborators')) throw statementTimeout();
      return [{ person_id: 6, preferred_name: 'John Roe', shared_works_count: 2 }];
    }
    return [];
  };

  test('a failed block is served empty, named in meta.degraded_blocks and never cached', async () => {
    const { writes } = captureStatements(personAnswer(['top_collaborators', 'primary_affiliation']));
    const result = await personsService.getPersonById(5);
    expect(result.meta).toEqual({ degraded_blocks: ['primary_affiliation', 'top_collaborators'] });
    expect(result.data.primary_affiliation).toBeNull();
    expect(result.data.top_collaborators).toEqual([]);
    expect(result.data.subject_expertise).toHaveLength(1);
    expect(result.data.authorship_profile.author_count).toBe(2);
    expect(writes).toEqual([]);
  });

  test('a complete profile is cached as data and served from the cache with the same envelope', async () => {
    const { writes } = captureStatements(personAnswer());
    const result = await personsService.getPersonById(5);
    expect(result.meta).toBeUndefined();
    expect(result.data.primary_affiliation).toMatchObject({ id: 9, name: 'Org', _links: { self: '/institutions/9' } });
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe('person:v6:5');
    expect(writes[0].value).toEqual(result.data);

    stubResolved(cacheService, 'get', result.data);
    expect(await personsService.getPersonById(5)).toEqual({ data: result.data });
  });

  test('GET /persons/:id forwards the degraded blocks to the response meta', async () => {
    stubResolved(personsService, 'getPersonById', { data: { id: 5 }, meta: { degraded_blocks: ['subject_expertise'] } });
    const res = await callRoute(personsRouter, '/persons/5', '/:id', {}, { id: '5' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.id).toBe(5);
    expect(res.body.meta.degraded_blocks).toEqual(['subject_expertise']);
  });

  test('top collaborators break ties by person id and the affiliation counts distinct works', async () => {
    const { statements } = captureStatements(personAnswer());
    await personsService.getPersonById(5);
    const collaborators = statements.find(({ sql }) => sql.includes('shared_works_count')).sql;
    expect(collaborators).toContain('ORDER BY shared_works_count DESC, p2.id ASC');
    const affiliation = statements.find(({ sql }) => sql.includes('a.affiliation_id AS organization_id')).sql;
    expect(affiliation).toContain('GROUP BY a.affiliation_id, o.name, o.type, o.country_code');
    expect(affiliation).toContain('ORDER BY COUNT(DISTINCT a.work_id) DESC, a.affiliation_id ASC');
  });
});

describe('Persons: list paths', () => {
  const hydration = (sql) => sql.includes('LEFT JOIN signatures s ON s.id = p.signature_id') && sql.includes('p.lattes_id');

  test('list, signature, search and signature persons hydrate the same columns', async () => {
    const { statements } = captureStatements((sql) => {
      if (sql.includes('COUNT(')) return [{ total: 1 }];
      if (hydration(sql)) return [{ id: 7, preferred_name: 'Ann Lee', lattes_id: '123', scopus_id: '55', works_count: 4, name_signature: 'LEE A' }];
      return [{ id: 7 }];
    });
    stubResolved(searchEngine, 'searchPersonIds', { ids: [7], total: 1, exact: true });

    const results = [
      (await personsService.getPersons({ page: 1, limit: 10 })).data,
      (await personsService.getPersons({ page: 1, limit: 10, signature: 'LEE A' })).data,
      (await personsService.searchPersons('ann lee', { page: 1, limit: 10 })).data,
      (await signaturesService.getSignaturePersons(3, { limit: 10, offset: 0 })).persons
    ];
    for (const data of results) {
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        id: 7,
        name_signature: 'LEE A',
        identifiers: { lattes_id: '123', scopus_id: '55' },
        metrics: { works_count: 4 }
      });
    }
    const hydrations = statements.filter(({ sql }) => hydration(sql));
    expect(hydrations).toHaveLength(4);
    for (const { sql } of hydrations) expect(sql).toContain('p.profile_hidden = 0');
  });

  test('the signature lookup reports an exact total and keeps elapsed_ms out of the cache', async () => {
    const { statements, writes } = captureStatements((sql) => (sql.includes('COUNT(') ? [{ total: 12 }] : []));
    const result = await personsService.getPersons({ page: 1, limit: 10, signature: 'SMITH J' });
    expect(result.meta.pagination_total_exact).toBe(true);
    expect(result.pagination.total).toBe(12);
    expect(typeof result.performance.elapsed_ms).toBe('number');
    const page = writes.find(({ key }) => key.startsWith('persons:v4:'));
    expect(page.value.performance).toEqual({ engine: 'MariaDB', query_type: 'signature_lookup' });
    expect(writes.some(({ key }) => key.startsWith('persons:count:v1:'))).toBe(true);
    const count = statements.find(({ sql }) => sql.includes('COUNT('));
    expect(count.params).toEqual({ signature: 'SMITH J%' });
  });

  test('a count over budget is a lower bound and neither the count nor the page is cached', async () => {
    const { writes } = captureStatements((sql) => {
      if (sql.includes('COUNT(')) throw statementTimeout();
      if (hydration(sql)) return [{ id: 2 }, { id: 1 }];
      return [{ id: 2 }, { id: 1 }];
    });
    const result = await personsService.getPersons({ page: 3, limit: 2 });
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(result.pagination.total).toBe(7);
    expect(writes).toEqual([]);
  });

  test('an exact count is shared by every page of the same filter', async () => {
    captureStatements((sql) => (sql.includes('COUNT(') ? [{ total: 30 }] : []));
    const keys = [];
    stubMethod(cacheService, 'rememberCount', async (prefix, sql, params, produce) => {
      keys.push({ prefix, sql, params });
      return produce();
    });
    await personsService.getPersons({ page: 1, limit: 10, verified: 'true' });
    await personsService.getPersons({ page: 4, limit: 10, verified: '1' });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(keys[1]);
    expect(keys[0].prefix).toBe('persons:count:v1');
    expect(keys[0].params).toEqual({ verified: 1 });
  });

  test('year bounds on a person\'s works never match a publication without a year', async () => {
    const { statements } = captureStatements((sql) => (sql.includes(VISIBLE_PROBE) ? [{ ok: 1 }] : [{ total: 0 }]));
    await personsService.getPersonWorks(3, { year_to: 1000 });
    const bounded = primaryPublicationId('w.id', 'p2.year <= :yearTo');
    const reads = statements.filter(({ sql }) => sql.includes('INNER JOIN publications pub'));
    expect(reads).toHaveLength(2);
    for (const { sql } of reads) {
      expect(sql).toContain(bounded);
      expect(sql).not.toContain('COALESCE(p2.year');
    }
  });
});

describe('Collaboration network', () => {
  const pairsFor = (frontier) => {
    if (frontier.includes(1)) return [{ source_id: 1, target_id: 2, weight: 5 }, { source_id: 1, target_id: 3, weight: 2 }];
    return [{ source_id: 2, target_id: 4, weight: 3 }, { source_id: 3, target_id: 1, weight: 2 }];
  };

  test('each level ranks links per person in SQL, skipping hidden persons before the cap', async () => {
    const { statements } = captureStatements((sql, params) => {
      if (sql.includes(VISIBLE_PROBE)) return [{ ok: 1 }];
      if (sql.includes('ROW_NUMBER()')) return pairsFor(params.frontier);
      return params.ids.map((id) => ({ id, preferred_name: `Person ${id}` }));
    });
    const result = await collaborationsService.getCollaborationNetwork(1, 2);
    const levels = statements.filter(({ sql }) => sql.includes('ROW_NUMBER()'));
    expect(levels).toHaveLength(2);
    for (const { sql, params } of levels) {
      expect(sql).toContain('PARTITION BY pairs.source_id ORDER BY pairs.weight DESC, pairs.target_id ASC');
      expect(sql).toContain('a2.person_id NOT IN (SELECT hp.id FROM persons hp WHERE hp.profile_hidden = 1)');
      expect(sql).toContain('ORDER BY ranked.source_id, ranked.rn');
      expect(params.perSource).toBe(140);
    }
    expect(levels[1].params.frontier).toEqual([2, 3]);
    expect(result.meta).toBeUndefined();
    expect(result.data.edges).toEqual([
      { source: 1, target: 2, weight: 5, relationship: 'collaboration' },
      { source: 1, target: 3, weight: 2, relationship: 'collaboration' },
      { source: 2, target: 4, weight: 3, relationship: 'collaboration' }
    ]);
    expect(result.data.nodes[4]).toEqual({ id: 4, name: 'Person 4', type: 'indirect_collaborator', level: 2 });
    expect(result.data.nodes[1].name).toBe('Person 1');
  });

  test('a level over budget stops the expansion, flags the partial network and does not cache it', async () => {
    const { writes } = captureStatements((sql, params) => {
      if (sql.includes(VISIBLE_PROBE)) return [{ ok: 1 }];
      if (sql.includes('ROW_NUMBER()')) {
        if (!params.frontier.includes(1)) throw statementTimeout();
        return pairsFor(params.frontier);
      }
      return params.ids.map((id) => ({ id, preferred_name: `Person ${id}` }));
    });
    const result = await collaborationsService.getCollaborationNetwork(1, 3);
    expect(result.meta).toEqual({ network_truncated: true, depth_reached: 1 });
    expect(Object.keys(result.data.nodes).sort()).toEqual(['1', '2', '3']);
    expect(result.data.network_stats.total_edges).toBe(2);
    expect(writes).toEqual([]);
  });

  test('a level that fails for another reason is an error, not a truncated network', async () => {
    captureStatements((sql) => {
      if (sql.includes(VISIBLE_PROBE)) return [{ ok: 1 }];
      throw new Error('connection lost');
    });
    let caught = null;
    try {
      await collaborationsService.getCollaborationNetwork(1, 2);
    } catch (error) {
      caught = error;
    }
    expect(caught && caught.message).toBe('connection lost');
  });

  test('GET /persons/:id/network forwards the truncation flags', async () => {
    stubResolved(collaborationsService, 'getCollaborationNetwork', {
      data: { central_person_id: 1, nodes: {}, edges: [], network_stats: { total_nodes: 1, total_edges: 0 } },
      meta: { network_truncated: true, depth_reached: 0 }
    });
    const res = await callRoute(collaborationsRouter, '/persons/1/network', '/persons/:id/network', {}, { id: '1' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.central_person_id).toBe(1);
    expect(res.body.meta).toMatchObject({ network_truncated: true, depth_reached: 0, source: 'network_analysis' });
  });

  test('the pair ranking breaks ties at the edge of its person scope by id', async () => {
    const { statements } = captureStatements(() => []);
    await collaborationsService.rankCollaborationPairs({ minCollaborations: 2, limit: 10, offset: 0 });
    expect(statements[0].sql).toContain('ORDER BY p.total_works DESC, p.id DESC');
  });
});

describe('Metrics rankings', () => {
  const institutionAnswer = ({ failSpans = false, failCount = false, error = null } = {}) => (sql) => {
    if (sql.includes('MIN(pub.year)')) {
      if (error) throw error;
      if (failSpans) throw statementTimeout();
      return [{ organization_id: 11, first_publication_year: 1950, latest_publication_year: 2020 }];
    }
    if (sql.includes('COUNT(*)')) {
      if (failCount) throw statementTimeout();
      return [{ total: 40 }];
    }
    return [
      { organization_id: 11, organization_name: 'A', total_works: 10, total_citations: 20 },
      { organization_id: 10, organization_name: 'B', total_works: 10, total_citations: 5 }
    ];
  };

  test('institutions are ordered by the publication_count index and cached when complete', async () => {
    const { statements, writes } = captureStatements(institutionAnswer());
    const result = await metricsService.getInstitutionProductivity({ page: 1, limit: 2 });
    expect(statements[0].sql).toContain('ORDER BY o.publication_count DESC, o.id DESC');
    expect(result.meta).toEqual({ pagination_total_exact: true });
    expect(result.data.map((row) => row.ranking)).toEqual([1, 2]);
    expect(result.data[0].timespan).toEqual({ first_publication_year: 1950, latest_publication_year: 2020, years_active: 71 });
    expect(writes.map(({ key }) => key)).toEqual(['metrics:institutions:v5:{"page":1,"limit":2,"offset":0}']);
  });

  test('timespans over the page budget are null, named in degraded_blocks and not cached', async () => {
    const { writes } = captureStatements(institutionAnswer({ failSpans: true }));
    const result = await metricsService.getInstitutionProductivity({ page: 1, limit: 2 });
    expect(result.meta).toEqual({ pagination_total_exact: true, degraded_blocks: ['timespan'] });
    expect(result.data[0].timespan.first_publication_year).toBeNull();
    expect(result.pagination.total).toBe(40);
    expect(writes).toEqual([]);
  });

  test('a count over budget is flagged as a lower bound and not cached', async () => {
    const { writes } = captureStatements(institutionAnswer({ failCount: true }));
    const result = await metricsService.getInstitutionProductivity({ page: 3, limit: 2 });
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(result.pagination.total).toBe(7);
    expect(result.data.map((row) => row.ranking)).toEqual([5, 6]);
    expect(writes).toEqual([]);
  });

  test('an error that is not a timeout propagates', async () => {
    captureStatements(institutionAnswer({ error: new Error('connection lost') }));
    let caught = null;
    try {
      await metricsService.getInstitutionProductivity({ page: 1, limit: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught && caught.message).toBe('connection lost');
  });

  test('GET /metrics/institutions forwards the flags to the response meta', async () => {
    stubResolved(metricsService, 'getInstitutionProductivity', {
      data: [],
      pagination: { page: 1, limit: 10, total: 0 },
      summary: {},
      meta: { pagination_total_exact: true, degraded_blocks: ['timespan'] }
    });
    const res = await callRoute(metricsRouter, '/metrics/institutions', '/institutions');
    expect(res.statusCode).toBe(200);
    expect(res.body.meta).toMatchObject({ pagination_total_exact: true, degraded_blocks: ['timespan'] });
  });

  test('venues with equal works and score are ordered by id', async () => {
    const { statements } = captureStatements((sql) => (sql.includes('COUNT(*)') ? [{ total: 0 }] : []));
    await metricsService.getTopVenues({ page: 1, limit: 10 });
    const page = statements.find(({ sql }) => sql.includes('LIMIT :limit')).sql;
    expect(page).toContain('ORDER BY v.works_count DESC, v.total_score DESC, v.id ASC');
    for (const { sql } of statements) expect(sql).not.toContain('COALESCE');
  });
});

describe('Signatures', () => {
  test('linked signatures are counted from the signature index minus those of hidden persons only', async () => {
    const { statements } = captureStatements((sql) => (sql.includes('linked_signatures')
      ? [{ linked_signatures: 95 }]
      : [{ total_signatures: 100, short_signatures: 60, medium_signatures: 39, long_signatures: 1, avg_signature_length: 10.5 }]));
    const stats = await signaturesService.getSignatureStatistics();
    expect(stats).toMatchObject({ total_signatures: 100, linked_signatures: 95, unlinked_signatures: 5 });
    const linkage = statements.find(({ sql }) => sql.includes('linked_signatures')).sql;
    expect(linkage).toContain('(SELECT COUNT(DISTINCT p.signature_id) FROM persons p)');
    expect(linkage).toContain('hp.profile_hidden = 1');
    expect(linkage).toContain('vp.profile_hidden = 0');
  });

  test('the route validators alone reject a blank search and a malformed id', async () => {
    const search = await callRoute(signaturesRouter, '/signatures/search', '/search', { q: '   ' });
    expect(search.statusCode).toBe(400);
    expect(search.body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(search.body.errors) || Array.isArray(search.body.meta?.errors)).toBe(true);
    const detail = await callRoute(signaturesRouter, '/signatures/abc', '/:id', {}, { id: 'abc' });
    expect(detail.statusCode).toBe(400);
  });

  test('a search term is trimmed once and echoed in meta', async () => {
    let received = null;
    stubMethod(signaturesService, 'searchSignatures', async (term) => {
      received = term;
      return { signatures: [], pagination: { page: 1, limit: 10, total: 0 }, totalExact: true };
    });
    const res = await callRoute(signaturesRouter, '/signatures/search', '/search', { q: '  silva j ' });
    expect(res.statusCode).toBe(200);
    expect(received).toBe('silva j');
    expect(res.body.meta.searchTerm).toBe('silva j');
  });
});
