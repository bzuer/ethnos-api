process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { invokeRouter } = require('../helpers/router-invoke');
const { stubMethod, stubResolved, pageMeta } = require('../helpers/stubs');

const { sequelize } = require('../../src/models');
const cacheService = require('../../src/services/cache.service');
const worksService = require('../../src/services/works.service');
const citationsService = require('../../src/services/citations.service');
const publicationsService = require('../../src/services/publications.service');
const worksRouter = require('../../src/routes/works');
const citationsRouter = require('../../src/routes/citations');
const { formatWorkDetails, formatWorkListItem } = require('../../src/dto/work.dto');
const { fetchCitingRows, fetchCitationBlocks } = require('../../src/utils/citations');

const statementTimeout = () => Object.assign(
  new Error('Query execution was interrupted (max_statement_time exceeded)'),
  { errno: 1969 }
);

const statementBudget = (sql) => Number((/max_statement_time=([\d.]+)/.exec(sql) || [])[1]);

const withoutCache = () => {
  const writes = [];
  stubResolved(cacheService, 'get', null);
  stubMethod(cacheService, 'set', async (key) => { writes.push(key); return true; });
  stubMethod(cacheService, 'rememberCount', async (prefix, sql, params, produce) => produce());
  return writes;
};

const recordQueries = (answer) => {
  const statements = [];
  stubMethod(sequelize, 'query', async (sql, options = {}) => {
    statements.push({ sql, replacements: options.replacements });
    return answer(sql, options.replacements);
  });
  return statements;
};

const isSelection = (sql) => /SELECT (DISTINCT work_id|w\.id AS work_id|p\.work_id) FROM/.test(sql);

describe('Works listings only surface works with a publication', () => {
  const listAnswer = ({ upperBound = 10, publishedTotal = 4 } = {}) => (sql) => {
    if (sql.includes('COUNT(*) AS total FROM works w') && sql.includes('hasp.work_id')) return [{ total: publishedTotal }];
    if (sql.includes('COUNT(*) AS total FROM works w')) return [{ total: upperBound }];
    if (isSelection(sql)) return [{ work_id: 7 }];
    if (sql.includes('WHERE w.id IN')) return [{ id: 7, title: 'Seven', publication_id: 70, work_type: 'BOOK' }];
    return [];
  };

  test('a works-index walk checks every work for a publication', async () => {
    withoutCache();
    for (const filters of [{ language: 'ru' }, { sort_by: 'cited_by_count', sort_order: 'asc' }, { sort_by: 'publication_year' }]) {
      const statements = recordQueries(listAnswer());
      const result = await worksService.getWorks({ ...filters, limit: 100 });
      const selection = statements.find(({ sql }) => isSelection(sql)).sql;
      expect(selection).toContain('FROM works w WHERE');
      expect(selection).toContain('(SELECT 1 FROM publications hasp WHERE hasp.work_id = w.id LIMIT 1) IS NOT NULL');
      expect(result.data.map((work) => work.id)).toEqual([7]);
    }
  });

  test('the id order without filters pages the publications index in the requested direction', async () => {
    withoutCache();
    for (const [sortOrder, direction] of [['asc', 'ASC'], [undefined, 'DESC']]) {
      const statements = recordQueries(listAnswer());
      await worksService.getWorks({ sort_by: 'id', sort_order: sortOrder, limit: 100 });
      expect(statements.find(({ sql }) => isSelection(sql)).sql)
        .toContain(`SELECT DISTINCT work_id FROM publications ORDER BY work_id ${direction} LIMIT ? OFFSET ?`);
    }
  });

  test('a works-only filter counts the works that have a publication', async () => {
    withoutCache();
    recordQueries(listAnswer({ upperBound: 4157, publishedTotal: 563 }));
    const result = await worksService.getWorks({ language: 'ru' });
    expect(result.pagination.total).toBe(563);
    expect(result.meta.pagination_total_exact).toBe(true);
  });

  test('a works-only filter over the exact-count ceiling reports the works count as inexact', async () => {
    withoutCache();
    const statements = recordQueries(listAnswer({ upperBound: 6379739 }));
    const result = await worksService.getWorks({ language: 'en' });
    expect(result.pagination.total).toBe(6379739);
    expect(result.meta.pagination_total_exact).toBe(false);
    expect(statements.some(({ sql }) => sql.includes('COUNT(*)') && sql.includes('hasp.work_id'))).toBe(false);
  });

  test('a published-works count over its budget falls back to the works count', async () => {
    withoutCache();
    recordQueries((sql) => {
      if (sql.includes('COUNT(*)') && sql.includes('hasp.work_id')) throw statementTimeout();
      return listAnswer({ upperBound: 288534 })(sql);
    });
    const result = await worksService.getWorks({ language: 'pt' });
    expect(result.pagination.total).toBe(288534);
    expect(result.meta.pagination_total_exact).toBe(false);
  });

  test('the list and showcase cache keys carry the served offset', async () => {
    const writes = withoutCache();
    recordQueries(listAnswer());
    await worksService.getWorks({ offset: 5, limit: 10 });
    await worksService.getWorks({ page: 1, limit: 10 });
    await worksService.getWorksVitrine({ offset: 5, limit: 10 });
    expect(writes[0].startsWith('works:list:v12:p1:l10:o5:')).toBe(true);
    expect(writes[1].startsWith('works:list:v12:p1:l10:o0:')).toBe(true);
    expect(writes[2].startsWith('works:vitrine:v10:p1:l10:o5:')).toBe(true);
  });

  test('a sorted page that waits for the count only gets what is left of the page budget', async () => {
    withoutCache();
    let clock = 1000000;
    stubMethod(Date, 'now', () => clock);
    const statements = recordQueries((sql) => {
      if (sql.includes('COUNT(DISTINCT p.work_id)')) {
        clock += 2000;
        throw statementTimeout();
      }
      if (isSelection(sql)) throw statementTimeout();
      return [];
    });
    const result = await worksService.getWorks({ type: 'ARTICLE', sort_by: 'cited_by_count', page: 500000 });
    expect(statementBudget(statements.find(({ sql }) => isSelection(sql)).sql)).toBe(1.5);
    expect(result.data).toEqual([]);
    expect(result.meta.page_degraded).toBe(true);
    expect(result.meta.pagination_total_exact).toBe(false);
  });

  test('list items no longer carry the always-null first_author_identifiers', () => {
    expect('first_author_identifiers' in formatWorkListItem({ id: 1, first_author_identifiers: { orcid: 'x' } })).toBe(false);
  });
});

describe('Citation rows of a work and of its publications', () => {
  const citationAnswer = (sql) => {
    if (sql.includes('SELECT doi') && sql.includes('FROM publications')) return [{ doi: '10.1/a' }, { doi: '10.1/b' }];
    if (sql.includes(') recent')) return [{ citing_work_id: 11 }];
    if (sql.includes('GROUP BY wr.citing_work_id')) return [{ citing_work_id: 11, citation_type: 'NEUTRAL', citation_status: 'RESOLVED' }];
    if (sql.includes('GROUP BY wr.cited_work_id')) return [{ cited_work_id: 22, citation_type: 'NEUTRAL', cited_doi: '10.9/ref' }];
    if (sql.includes("wr.status IN ('PENDING', 'FAILED')")) return [{ cited_doi: '10.9/pending', status: 'PENDING', citation_type: 'NEUTRAL' }];
    if (sql.includes('FROM authorships a')) return [];
    if (sql.includes('COUNT(DISTINCT person_id)')) return [{ work_id: 11, total: 4 }, { work_id: 22, total: 1 }];
    if (sql.includes('WHERE w.id IN')) {
      return [
        { work_id: 11, title: 'Citing', type: 'ARTICLE', publication_year: 2024, doi: '10.2/citing', open_access: 1, venue_name: null, venue_abbreviated_name: 'Abbr.' },
        { work_id: 22, title: 'Cited', type: 'BOOK', publication_year: 1990, doi: null, open_access: 0, venue_name: 'Press', venue_abbreviated_name: null }
      ];
    }
    return [];
  };

  test('one helper matches every DOI of the work and returns the full row shape', async () => {
    const statements = recordQueries(citationAnswer);
    const blocks = await fetchCitationBlocks({ workId: 5 });
    const window = statements.find(({ sql }) => sql.includes(') recent'));
    expect(window.replacements).toContain('10.1/a');
    expect(window.replacements).toContain('10.1/b');
    expect(blocks.cited_by).toEqual([{
      work_id: 11, title: 'Citing', type: 'ARTICLE', publication_year: 2024, venue_name: 'Abbr.', venue_abbreviated_name: 'Abbr.',
      doi: '10.2/citing', authors: null, authors_count: 4, open_access: true,
      citation_type: 'NEUTRAL', citation_status: 'RESOLVED', citation_context: null
    }]);
    expect(blocks.references[0]).toMatchObject({ work_id: 22, type: 'BOOK', doi: '10.9/ref', authors_count: 1, citation_status: 'RESOLVED' });
    expect(blocks.unresolved_references).toEqual([{ cited_doi: '10.9/pending', status: 'PENDING', citation_type: 'NEUTRAL', created_at: null, resolved_at: null }]);
  });

  test('the work page and the publication page carry the same rows', async () => {
    withoutCache();
    recordQueries(citationAnswer);
    const fromPublication = await publicationsService._fetchCitationsForWork(5, { includeCitations: true, includeReferences: true });
    const work = formatWorkDetails({ id: 5, citations: fromPublication });
    expect(work.citations.cited_by).toEqual(fromPublication.cited_by);
    expect(work.citations.references).toEqual(fromPublication.references);
    expect(work.citations.unsolved).toEqual(fromPublication.unresolved_references);
  });

  test('excluded blocks stay null and skip their queries', async () => {
    const statements = recordQueries(citationAnswer);
    const blocks = await fetchCitationBlocks({ workId: 5, includeCitations: false, includeReferences: false });
    expect(blocks).toEqual({ cited_by: [], references: [], unresolved_references: [] });
    expect(statements).toEqual([]);
    const work = formatWorkDetails({ id: 5, citations: { cited_by: null, references: null, unresolved_references: null } });
    expect(work.citations).toEqual({ cited_by: null, references: null, unresolved_references: null, unsolved: null });
  });

  test('the work detail cache key moved to v10', async () => {
    const writes = withoutCache();
    stubMethod(worksService, '_getCompleteWorkData', async (id) => ({ id }));
    await worksService.getWorkById(5);
    expect(writes).toEqual(['work:v10:5:c1:r1']);
  });

  test('a citing window that never fills stops after its rounds and degrades the block', async () => {
    let rounds = 0;
    recordQueries((sql, replacements) => {
      if (sql.includes(') recent')) {
        rounds += 1;
        return Array.from({ length: replacements.at(-1) }, () => ({ citing_work_id: 9 }));
      }
      return [];
    });
    let error = null;
    await fetchCitingRows({ workId: 1, limit: 10 }).catch((caught) => { error = caught; });
    expect(error && error.code).toBe('ER_STATEMENT_TIMEOUT');
    expect(rounds).toBe(8);
  });
});

describe('A citation without a type is NEUTRAL everywhere', () => {
  const COALESCED = "COALESCE(wr.citation_type, 'NEUTRAL')";

  test('the NEUTRAL filter, the rows and the count include untyped references', async () => {
    withoutCache();
    const statements = recordQueries((sql) => {
      if (sql.includes('SELECT id FROM works')) return [{ id: 1 }];
      if (sql.includes(') recent')) return [{ citing_work_id: 11 }];
      if (sql.includes('GROUP BY wr.citing_work_id')) return [{ citing_work_id: 11, citation_type: 'NEUTRAL', citation_status: 'RESOLVED' }];
      if (sql.includes('COUNT(*) AS total')) return [{ total: 1 }];
      return [];
    });
    const result = await citationsService.getWorkCitations(1, { page: 1, limit: 20, offset: 0, type: 'NEUTRAL' });
    expect(result.citing_works[0].citation.type).toBe('NEUTRAL');
    for (const marker of [') recent', 'GROUP BY wr.citing_work_id', ') citing']) {
      expect(statements.find(({ sql }) => sql.includes(marker)).sql).toContain(`${COALESCED} = ?`);
    }
  });

  test('metrics count untyped references as neutral and an uncited work has no velocity', async () => {
    withoutCache();
    const statements = recordQueries((sql) => {
      if (sql.includes('incoming')) return [];
      if (sql.includes('FROM works WHERE')) return [{ id: 1, title: 'Uncited' }];
      return [{ type: 'BOOK', year: 2020, references_made: 0 }];
    });
    const { data } = await citationsService.getWorkMetrics(1);
    expect(statements.find(({ sql }) => sql.includes('incoming')).sql).toContain(`${COALESCED} AS citation_type`);
    expect(data.impact_indicators.citation_velocity).toBeNull();
    expect(data.temporal_metrics.latest_citation_year).toBeNull();
  });

  test('references and network edges report untyped references as neutral', async () => {
    withoutCache();
    const statements = recordQueries((sql) => (sql.includes('SELECT id FROM works') ? [{ id: 1 }] : []));
    await citationsService.getWorkReferences(1, { page: 1, limit: 20, offset: 0 });
    await citationsService.getCitationNetwork(1, 1);
    expect(statements.find(({ sql }) => sql.includes('LIMIT :limit OFFSET :offset')).sql).toContain(`${COALESCED} AS citation_type`);
    expect(statements.filter(({ sql }) => sql.includes('source_work_id')).every(({ sql }) => sql.includes(`${COALESCED} AS citation_type`))).toBe(true);
  });
});

describe('Works and citations validation', () => {
  const request = async (router, path, url, query, params = {}) => {
    const req = createMockReq({ method: 'GET', path: url, query, params });
    const res = withResponseFormatter(req, createMockRes());
    await invokeRouter({ router, method: 'get', path, req, res });
    return { req, res };
  };

  test('long metadata terms and invalid aliases are a 400 on /works', async () => {
    stubResolved(worksService, 'getWorks', { data: [], pagination: pageMeta(1, 10, 0), meta: {} });
    for (const query of [
      { author: 'a'.repeat(2000) },
      { subject: 'x' },
      { venue: 'v'.repeat(201) },
      { sortBy: 'bogus' },
      { sortOrder: 'sideways' },
      { citation_count_min: '-1' }
    ]) {
      const { res } = await request(worksRouter, '/', '/works', query);
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    const { res } = await request(worksRouter, '/', '/works', { sortBy: 'cited_by_count', sortOrder: 'asc', author: '  silva  ' });
    expect(res.statusCode).toBe(200);
  });

  test('type=ALL lists every citation on /works/{id}/citations', async () => {
    const seen = [];
    stubMethod(citationsService, 'getWorkCitations', async (id, filters) => {
      seen.push(filters.type);
      return { work_id: 5, citing_works: [], pagination: pageMeta(1, 10, 0), filters: { type: filters.type }, meta: {} };
    });
    for (const type of ['ALL', 'neutral']) {
      const { res } = await request(citationsRouter, '/works/:id/citations', '/works/5/citations', { type }, { id: '5' });
      expect(res.statusCode).toBe(200);
    }
    expect(seen).toEqual(['all', 'NEUTRAL']);
  });

  test('a work bibliography is read with bounded statements', async () => {
    withoutCache();
    const statements = recordQueries((sql) => (sql.includes('SELECT 1 AS ok') ? [{ ok: 1 }] : sql.includes('COUNT(*) AS total') ? [{ total: 0 }] : []));
    const result = await worksService.getWorkBibliography(5, { page: 1, limit: 10 });
    expect(result.pagination.total).toBe(0);
    const reads = statements.filter(({ sql }) => sql.includes('course_bibliography'));
    expect(reads).toHaveLength(2);
    for (const { sql } of reads) expect(sql.startsWith('SET STATEMENT max_statement_time=')).toBe(true);
  });
});
