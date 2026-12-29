process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { invokeRouter } = require('../helpers/router-invoke');
const { stubMethod, stubResolved } = require('../helpers/stubs');

const publicationsRouter = require('../../src/routes/publications');
const searchRouter = require('../../src/routes/search');
const publicationsService = require('../../src/services/publications.service');
const searchService = require('../../src/services/search.service');
const searchEngine = require('../../src/services/searchEngine.service');
const autocompleteService = require('../../src/services/autocomplete.service');
const worksService = require('../../src/services/works.service');
const cacheService = require('../../src/services/cache.service');
const manticore = require('../../src/config/manticore');
const { sequelize } = require('../../src/models');
const { formatPublicationDetails } = require('../../src/dto/publication.dto');
const {
  sanitizeMatchValue,
  hasSearchableTerm,
  buildRequiredBooleanQuery
} = require('../../src/utils/fulltext');

const callRoute = async (router, routePath, query = {}, params = {}) => {
  const req = createMockReq({ method: 'GET', path: routePath, query, params });
  const res = withResponseFormatter(req, createMockRes());
  await invokeRouter({ router, method: 'get', path: routePath, req, res });
  return res;
};

const recordStatements = (respond = () => []) => {
  const statements = [];
  const writes = [];
  stubResolved(cacheService, 'get', null);
  stubMethod(cacheService, 'set', async (key) => {
    writes.push(key);
    return true;
  });
  stubMethod(sequelize, 'query', async (sql, options = {}) => {
    statements.push({ sql, replacements: options.replacements });
    return respond(sql, options);
  });
  return { statements, writes };
};

const publicationRow = (id, year = 2020) => ({
  publication_id: id,
  work_id: id * 10,
  publication_year: year,
  title: `Publication ${id}`,
  work_type: 'ARTICLE'
});

describe('Full-text helpers', () => {
  test('InnoDB boolean queries require only indexable words', () => {
    expect(buildRequiredBooleanQuery('Revista de Antropologia')).toBe('+Revista +Antropologia');
    expect(buildRequiredBooleanQuery('Journal of the Royal Anthropological Institute'))
      .toBe('+Journal +Royal +Anthropological +Institute');
    expect(buildRequiredBooleanQuery('Annual Review of Anthropology')).toBe('+Annual +Review +Anthropology');
    expect(buildRequiredBooleanQuery('"Social-Cultural" (Review) ~x <y @3 J. Anthropol.'))
      .toBe('+Social +Cultural +Review +Anthropol');
    expect(buildRequiredBooleanQuery('de la of')).toBeNull();
    expect(buildRequiredBooleanQuery('Toronto Rehab', { prefix: true })).toBe('+Toronto* +Rehab*');
  });

  test('a Manticore term needs two letters or digits', () => {
    expect(hasSearchableTerm('!!')).toBe(false);
    expect(hasSearchableTerm('a b')).toBe(false);
    expect(hasSearchableTerm('é')).toBe(false);
    expect(hasSearchableTerm('a ritual')).toBe(true);
    expect(hasSearchableTerm('42')).toBe(true);
    expect(sanitizeMatchValue("Ritual' | MAYBE @title culture?")).toBe('ritual maybe title culture');
  });
});

describe('Searchable-term validation', () => {
  test('/publications rejects text filters without a searchable term', async () => {
    for (const query of [{ q: '!!' }, { q: 'a b' }, { search: '%%' }, { author: '-.' }, { subject: 'a b' }]) {
      const res = await callRoute(publicationsRouter, '/', query);
      expect(res.statusCode).toBe(400);
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0].msg).toContain('has no searchable term');
    }
  });

  test('a too-short value reports only its length', async () => {
    const res = await callRoute(publicationsRouter, '/', { q: ' a ' });
    expect(res.statusCode).toBe(400);
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0].msg).toBe('q must be between 2 and 200 characters');
  });

  test('a query with one searchable word reaches the service', async () => {
    let captured = null;
    stubMethod(publicationsService, 'getPublications', async (filters) => {
      captured = filters;
      return { data: [], pagination: { page: 1, limit: 10, total: 0 }, meta: { engine: 'Manticore' } };
    });
    const res = await callRoute(publicationsRouter, '/', { q: 'a ritual' });
    expect(res.statusCode).toBe(200);
    expect(captured.q).toBe('a ritual');
  });

  test('/search routes reject queries without a searchable term', async () => {
    const cases = [
      ['/works', { q: '!!' }],
      ['/works', { q: 'ritual', author: '..' }],
      ['/works', { venue: '!?' }],
      ['/advanced', { q: 'a b' }],
      ['/global', { q: '!!' }],
      ['/persons', { q: '%%' }]
    ];
    for (const [routePath, query] of cases) {
      const res = await callRoute(searchRouter, routePath, query);
      expect(res.statusCode).toBe(400);
      expect(res.body.errors[0].msg).toContain('has no searchable term');
    }
  });
});

describe('/publications list', () => {
  test('the venue filter requires indexable words and never sends a stopword or operator', async () => {
    const { statements } = recordStatements((sql) => (sql.includes('COUNT(') ? [{ total: 0 }] : []));
    await publicationsService.getPublications({ venue: 'Revista de (Antropologia)', page: 1, limit: 10 });
    const match = statements.find(({ sql }) => sql.includes('AGAINST'));
    expect(match.replacements).toContain('+Revista +Antropologia');

    statements.length = 0;
    const empty = await publicationsService.getPublications({ venue: 'de la', page: 1, limit: 10 });
    expect(statements.some(({ sql }) => sql.includes('AGAINST'))).toBe(false);
    expect(statements.every(({ sql }) => sql.includes('1 = 0'))).toBe(true);
    expect(empty.data).toEqual([]);
  });

  test('a DOI filter that normalises to nothing matches nothing', async () => {
    const { statements } = recordStatements((sql) => (sql.includes('COUNT(') ? [{ total: 0 }] : []));
    const result = await publicationsService.getPublications({ doi: 'doi:', page: 1, limit: 10 });
    expect(statements[0].sql).toContain('1 = 0');
    expect(result.pagination.total).toBe(0);
  });

  test('full-text resolution receives the publication filters before the work cap', async () => {
    recordStatements((sql) => (sql.includes('COUNT(') ? [{ total: 0 }] : []));
    let captured = null;
    stubMethod(searchEngine, 'fetchWorkIdsForFilters', async (filters, cap) => {
      captured = { filters, cap };
      return { ids: [], capped: false, revision: null, revisionDegraded: false };
    });
    await publicationsService.getPublications({
      q: 'history', type: 'PREPRINT', language: 'en', year_from: '2020', year_to: '2021',
      open_access: 'true', peer_reviewed: '0', cited_by_min: '5', cited_by_max: '50', page: 1, limit: 10
    });
    expect(captured.cap).toBe(5000);
    expect(captured.filters).toMatchObject({
      q: 'history', type: 'PREPRINT', language: 'en', year_from: '2020', year_to: '2021',
      open_access: 1, peer_reviewed: 0, cited_by_min: 5, cited_by_max: 50
    });
  });

  test('an ascending year sort walks the year index and lists undated publications last', async () => {
    const { statements } = recordStatements((sql) => {
      if (sql.includes('COUNT(')) return [{ total: 4 }];
      if (sql.includes('p.year IS NOT NULL')) return [{ id: 1 }, { id: 2 }];
      if (sql.includes('p.year IS NULL')) return [{ id: 9 }];
      if (sql.includes('WHERE p.id IN')) return [publicationRow(9, null), publicationRow(2, 1999), publicationRow(1, 1990)];
      return [];
    });
    const result = await publicationsService.getPublications({ venue_id: '5', sort_by: 'publication_year', sort_order: 'ASC', page: 1, limit: 3 });
    const keyed = statements.find(({ sql }) => sql.includes('p.year IS NOT NULL'));
    const tail = statements.find(({ sql }) => sql.includes('p.year IS NULL'));
    expect(keyed.sql).toContain('ORDER BY p.year ASC, p.id ASC');
    expect(tail.sql).toContain('ORDER BY p.id ASC');
    expect(tail.replacements.slice(-2)).toEqual([1, 0]);
    expect(result.data.map(row => row.id)).toEqual([1, 2, 9]);
  });

  test('a page past the dated publications starts the undated ones at the right offset', async () => {
    const { statements } = recordStatements((sql) => {
      if (sql.includes('COUNT(*) AS total') && sql.includes('p.year IS NOT NULL')) return [{ total: 25 }];
      if (sql.includes('COUNT(')) return [{ total: 40 }];
      return [];
    });
    await publicationsService.getPublications({ venue_id: '5', sort_by: 'year', sort_order: 'asc', offset: '30', limit: 10 });
    const tail = statements.find(({ sql }) => sql.includes('p.year IS NULL'));
    expect(tail.replacements.slice(-2)).toEqual([10, 5]);
  });

  test('a descending year sort keeps one index-ordered statement', async () => {
    const { statements } = recordStatements((sql) => (sql.includes('COUNT(') ? [{ total: 0 }] : []));
    await publicationsService.getPublications({ venue_id: '5', sort_by: 'year', sort_order: 'DESC', page: 1, limit: 10 });
    const pages = statements.filter(({ sql }) => sql.includes('SELECT p.id') && sql.includes('ORDER BY'));
    expect(pages).toHaveLength(1);
    expect(pages[0].sql).toContain('ORDER BY p.year DESC, p.id DESC');
    expect(pages[0].sql).not.toContain('IS NOT NULL');
  });

  test('file flags are read per publication, so a dense page cannot lose them', async () => {
    const { statements } = recordStatements((sql) => {
      if (sql.includes('COUNT(')) return [{ total: 2 }];
      if (sql.includes('SELECT p.id')) return [{ id: 1 }, { id: 2 }];
      if (sql.includes('WHERE p.id IN')) return [publicationRow(1), publicationRow(2)];
      if (sql.includes('FROM files f')) return [{ publication_id: 2, has_scimag_file: 1, has_libgen_file: 0 }];
      return [];
    });
    const result = await publicationsService.getPublications({ venue_id: '5', page: 1, limit: 10 });
    const files = statements.find(({ sql }) => sql.includes('FROM files f'));
    expect(files.sql).toContain('GROUP BY f.publication_id');
    expect(files.sql).not.toContain('LIMIT');
    expect(result.data.map(row => [row.id, row.has_files, row.has_scimag_file])).toEqual([[1, false, false], [2, true, true]]);
  });

  test('a failed file lookup is flagged and never cached', async () => {
    const { writes } = recordStatements((sql) => {
      if (sql.includes('COUNT(')) return [{ total: 1 }];
      if (sql.includes('SELECT p.id')) return [{ id: 1 }];
      if (sql.includes('WHERE p.id IN')) return [publicationRow(1)];
      if (sql.includes('FROM files f')) throw new Error('files unavailable');
      return [];
    });
    const result = await publicationsService.getPublications({ venue_id: '5', page: 1, limit: 10 });
    expect(result.meta.degraded_blocks).toEqual(['files']);
    expect(result.data[0].has_files).toBe(false);
    expect(writes.filter(key => key.startsWith('publications:list:'))).toEqual([]);
  });
});

describe('/publications/{id}', () => {
  const detailResponder = (sql) => {
    if (sql.includes('p.reviewed_id') && sql.includes('WHERE p.id = ?')) return [{ ...publicationRow(42), doi: '10.1/x' }];
    return [];
  };

  test('the detail links to itself', () => {
    expect(formatPublicationDetails({ publication_id: 42, work_id: 7 })._links).toEqual({ self: '/publications/42' });
    expect(formatPublicationDetails({})._links).toBeNull();
  });

  test('a failed citation read serves empty blocks and names both, uncached', async () => {
    const { writes } = recordStatements(detailResponder);
    stubMethod(publicationsService, '_fetchCitationsForWork', async () => { throw new Error('citations unavailable'); });
    const result = await publicationsService.getPublicationById(42);
    expect(result.data.citations).toEqual([]);
    expect(result.data.references).toEqual({ resolved: [], unresolved: [] });
    expect(result.data._links).toEqual({ self: '/publications/42' });
    expect(result.meta.degraded_blocks).toEqual(['citations', 'references']);
    expect(writes.filter(key => key.startsWith('publication:'))).toEqual([]);
  });

  test('a block left out on request stays null and is not reported degraded', async () => {
    recordStatements(detailResponder);
    stubMethod(publicationsService, '_fetchCitationsForWork', async () => { throw new Error('citations unavailable'); });
    const result = await publicationsService.getPublicationById(42, { includeReferences: false });
    expect(result.data.citations).toEqual([]);
    expect(result.data.references).toBeNull();
    expect(result.meta.degraded_blocks).toEqual(['citations']);
  });
});

describe('Manticore work-id resolution', () => {
  const captureManticore = ({ pageRows = () => [], delayMs = 0 } = {}) => {
    const statements = [];
    const respond = async (sql) => {
      statements.push(sql);
      if (sql.startsWith('CALL KEYWORDS')) return [];
      if (sql.includes('COUNT(*)')) return [{ total: 0, weight: 0 }];
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      return pageRows(sql);
    };
    stubMethod(manticore, 'query', respond);
    stubMethod(manticore, 'queryWithMeta', async (sql) => ({ rows: await respond(sql), meta: [] }));
    return statements;
  };

  test('/publications filters are applied inside Manticore before the cap', async () => {
    const statements = captureManticore({ pageRows: () => [{ id: 7 }] });
    const result = await searchEngine.fetchWorkIdsForFilters({ q: 'history', type: 'PREPRINT', year_from: 2024, year_to: 2024, open_access: 1 }, 5000);
    expect(result.ids).toEqual([7]);
    const [query] = statements;
    expect(query).toContain('type_codes = 9');
    expect(query).toContain('years IN (2024)');
    expect(query).toContain('oa_flags = 1');
    expect(query).toContain("ranker=expr('");
    expect(/[*=]/.test(query.match(/MATCH\('([^']*)'\)/)[1])).toBe(false);
  });

  test('an ascending year sort puts works without a year last, unranked', async () => {
    const statements = captureManticore();
    await searchEngine.searchWorkIds({ q: 'history', sort_by: 'publication_year', sort_order: 'asc' }, 10, 0);
    const [page] = statements;
    expect(page).toContain('IF(max_year = 0, 1, 0) AS no_year');
    expect(page).toContain('ORDER BY no_year ASC, max_year ASC, id DESC');
    expect(page).toContain('ranker=none');
  });

  test('a revised /publications query re-runs with what is left of the budget', async () => {
    const statements = [];
    let pages = 0;
    stubMethod(manticore, 'query', async (sql, params) => {
      statements.push(sql);
      return String(params[0]).split(' ').map(token => ({
        tokenized: token,
        normalized: token,
        docs: token === '=luiz' ? 50 : 0
      }));
    });
    stubMethod(manticore, 'queryWithMeta', async (sql) => {
      statements.push(sql);
      if (sql.includes('COUNT(*)')) return { rows: [{ total: sql.includes(' luiz)') ? 3 : 0, weight: 3 }], meta: [] };
      await new Promise(resolve => setTimeout(resolve, 30));
      pages += 1;
      return { rows: pages === 1 ? [] : [{ id: 1 }], meta: [] };
    });
    const result = await searchEngine.fetchWorkIdsForFilters({ q: 'lkuiz' }, 5000);
    expect(result.ids).toEqual([1]);
    expect(result.revision.revised).toEqual({ q: 'luiz' });
    const [first, rerun] = statements.filter(sql => sql.includes('ranker=expr'));
    expect(first).toContain('max_query_time=4000');
    expect(Number(rerun.match(/max_query_time=(\d+)/)[1])).toBeLessThan(4000);
  });
});

describe('Search wrappers and autocomplete', () => {
  test('author suggestions read AUTHOR-role contributors only', async () => {
    const { statements } = recordStatements(() => []);
    stubResolved(autocompleteService, '_fetchWorkIdsByPrefix', [1, 2]);
    await autocompleteService.getAuthorSuggestions('geertz', 5);
    expect(statements[0].sql).toContain("a.role = 'AUTHOR'");
  });

  test('/search/works forwards an inexact full-text total and does not cache it', async () => {
    const { writes } = recordStatements(() => []);
    stubResolved(worksService, 'getWorks', {
      data: [],
      pagination: { page: 1, limit: 10, total: 31 },
      meta: { match_mode: 'any_publication', pagination_total_exact: false }
    });
    const result = await searchService.searchWorks('the', { page: 1, limit: 10 });
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(writes).toEqual([]);
  });
});
