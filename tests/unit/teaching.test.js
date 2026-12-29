process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { invokeRouter } = require('../helpers/router-invoke');
const { stubMethod, stubResolved } = require('../helpers/stubs');

const subjectsRouter = require('../../src/routes/subjects');
const coursesRouter = require('../../src/routes/courses');
const subjectsService = require('../../src/services/subjects.service');
const coursesService = require('../../src/services/courses.service');
const instructorsService = require('../../src/services/instructors.service');
const bibliographyService = require('../../src/services/bibliography.service');
const cacheService = require('../../src/services/cache.service');
const { pool, sequelize } = require('../../src/config/database');
const { primaryPublicationId } = require('../../src/utils/db');

const statementTimeout = () => {
  const error = new Error('Query execution was interrupted (max_statement_time exceeded)');
  error.original = { code: 'ER_STATEMENT_TIMEOUT', errno: 1969 };
  return error;
};

const captureStatements = (target, methodName, answer) => {
  const statements = [];
  stubResolved(cacheService, 'get', null);
  stubResolved(cacheService, 'set', true);
  stubMethod(target, methodName, async (sql, params) => {
    statements.push({ sql, params });
    return answer(sql, params);
  });
  return statements;
};

const callRoute = async (router, path, routePath, query = {}, params = {}) => {
  const req = createMockReq({ method: 'GET', path, query, params });
  const res = withResponseFormatter(req, createMockRes());
  await invokeRouter({ router, method: 'get', path: routePath, req, res });
  return res;
};

describe('Teaching domain: errors and validation', () => {
  test('a statement timeout on a subject route is a 503 REQUEST_TIMEOUT, not a 500', async () => {
    stubMethod(subjectsService, 'getSubjectChildren', async () => { throw statementTimeout(); });
    const res = await callRoute(subjectsRouter, '/subjects/5/children', '/:id/children', {}, { id: '5' });
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('REQUEST_TIMEOUT');
  });

  test('an SQL error that only mentions max_statement_time in its SQL text stays a 500', async () => {
    const error = new Error("Unknown column 'x'\nsql: SET STATEMENT max_statement_time=4.5 FOR SELECT x");
    error.original = { code: 'ER_BAD_FIELD_ERROR', errno: 1054 };
    stubMethod(subjectsService, 'getSubjectsStatistics', async () => { throw error; });
    const res = await callRoute(subjectsRouter, '/subjects/statistics', '/statistics');
    expect(res.statusCode).toBe(500);
  });

  test('document_type on subject works must be a publication type, case-insensitive', async () => {
    stubResolved(subjectsService, 'getSubjectWorks', { data: [], pagination: {}, meta: {} });
    const bad = await callRoute(subjectsRouter, '/subjects/5/works', '/:id/works', { document_type: 'bogus' }, { id: '5' });
    expect(bad.statusCode).toBe(400);
    const good = await callRoute(subjectsRouter, '/subjects/5/works', '/:id/works', { document_type: 'book' }, { id: '5' });
    expect(good.statusCode).toBe(200);
  });

  test('course reading weeks start at 1 on every route', async () => {
    stubResolved(coursesService, 'getCourseBibliography', { data: [], pagination: {} });
    const res = await callRoute(coursesRouter, '/courses/1/bibliographies', '/:id/bibliographies', { week_number: '0' }, { id: '1' });
    expect(res.statusCode).toBe(400);
  });
});

describe('Teaching domain: query shapes', () => {
  test('subject works show the one shown publication among the matching ones', async () => {
    const statements = captureStatements(pool, 'query', (sql) => {
      if (sql.includes('total_works AS total')) return [[{ total: 3 }]];
      if (sql.includes('ORDER BY ws.work_id DESC')) return [[{ work_id: 10 }]];
      return [[{ id: 10, publication_year: 2011, document_type: 'BOOK', open_access: 1 }]];
    });
    stubResolved(cacheService, 'rememberCount', { total: 1, exact: true });
    await subjectsService.getSubjectWorks(2, { year_from: 2010, document_type: 'BOOK' });
    const hydrate = statements.find(({ sql }) => sql.includes('JOIN work_subjects ws ON w.id = ws.work_id'));
    expect(hydrate.sql).toContain(primaryPublicationId('w.id', 'p2.year >= ? AND p2.type = ?'));
    expect(hydrate.sql).not.toContain('MAX(pub.year)');
    expect(hydrate.params).toEqual([2, 2010, 'BOOK', 10]);
  });

  test('a subject whose parents loop ends the hierarchy walk', async () => {
    let calls = 0;
    captureStatements(pool, 'query', (sql, params) => {
      calls += 1;
      const id = params[0];
      return [[{ id, term: `t${id}`, vocabulary: 'Keyword', parent_id: id === 1 ? 2 : 1, works_count: 0 }]];
    });
    const hierarchy = await subjectsService.getSubjectHierarchy(1);
    expect(hierarchy.map((node) => node.id)).toEqual([2, 1]);
    expect(calls).toBe(2);
  });

  test('course lists count through subqueries and order by a unique key', async () => {
    const statements = captureStatements(pool, 'execute', (sql) => [sql.includes('COUNT(*) as total') ? [{ total: 1 }] : []]);
    await coursesService.getCourses({ search: '50%_off', limit: 10, offset: 0 });
    const page = statements[0];
    expect(page.sql.includes('LEFT JOIN course_bibliography')).toBe(false);
    expect(page.sql).toContain('ORDER BY c.year DESC, c.semester, c.name, c.id');
    expect(page.params).toContain('%50\\%\\_off%');
  });

  test('course instructors are one row per person and the total counts persons', async () => {
    const statements = captureStatements(pool, 'execute', (sql) => {
      if (sql.includes('SELECT id FROM courses')) return [[{ id: 1 }]];
      return [sql.includes('as total') ? [{ total: 1 }] : []];
    });
    await coursesService.getCourseInstructors(1, {});
    expect(statements.some(({ sql }) => sql.includes('GROUP BY ci.canonical_person_id'))).toBe(true);
    expect(statements.some(({ sql }) => sql.includes('COUNT(DISTINCT ci.canonical_person_id) as total'))).toBe(true);
  });

  test('instructor statistics leave out persons without a public profile', async () => {
    const statements = captureStatements(pool, 'execute', () => [[{ total_instructors: 0 }]]);
    await instructorsService.getInstructorsStatistics();
    const hiddenFilters = statements.filter(({ sql }) => sql.includes('profile_hidden = 1') || sql.includes('profile_hidden = 0'));
    expect(hiddenFilters.length).toBe(statements.length);
  });

  test('instructor courses exclude hidden co-instructors and count each course and role once', async () => {
    stubResolved(sequelize, 'query', [{ ok: 1 }]);
    const statements = captureStatements(pool, 'execute', (sql) => [sql.includes('as total') ? [{ total: 0 }] : []]);
    await instructorsService.getInstructorCourses(7, {});
    expect(statements[0].sql).toContain('hp.profile_hidden = 1');
    expect(statements[1].sql).toContain('COUNT(DISTINCT c.id, ci.role)');
  });

  test('the bibliography list selects its page before hydrating it', async () => {
    const statements = captureStatements(pool, 'execute', (sql) => {
      if (sql.includes('COUNT(*) AS total')) return [[{ total: 1 }]];
      if (sql.includes('LIMIT ? OFFSET ?')) return [[{ course_id: 1, work_id: 10 }]];
      if (sql.includes('GROUP_CONCAT')) return [[{ course_id: 1, instructors: 'A' }]];
      return [[{ course_id: 1, work_id: 10, title: 'T' }]];
    });
    stubResolved(sequelize, 'query', []);
    const result = await bibliographyService.getBibliography({ course_id: 1 });
    const page = statements.find(({ sql }) => sql.includes('LIMIT ? OFFSET ?'));
    expect(page.sql).not.toContain('publications');
    expect(statements.some(({ sql }) => sql.includes('(cb.course_id, cb.work_id) IN ((?, ?))'))).toBe(true);
    expect(result.bibliography[0]).toEqual(expect.objectContaining({ work_id: 10, instructors: 'A', author_count: 0 }));
  });
});
