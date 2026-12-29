const { pool } = require('../config/database');
const cache = require('./cache.service');
const { createPagination } = require('../utils/pagination');
const { withTimeout, isStatementTimeout, latestPublicationJoin } = require('../utils/db');
const { excludeHiddenPersonSql } = require('../utils/personVisibility');
const { formatSubjectListItem, formatSubjectDetails, formatSubjectWork, formatSubjectCourse } = require('../dto/subjects.dto');

const SUBJECT_HIERARCHY_MAX_DEPTH = 32;

class SubjectsService {

  async getSubjectById(id) {
    const cacheKey = `subject:v2:${id}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const query = `
      SELECT
        s.id,
        s.term,
        s.vocabulary,
        s.subject_type,
        s.term_pt,
        s.term_es,
        s.parent_id,
        s.created_at,
        s.total_works as works_count,
        0 as courses_count,
        (SELECT COUNT(*) FROM subjects c WHERE c.parent_id = s.id) as children_count,
        parent.term as parent_term,
        parent.vocabulary as parent_vocabulary
      FROM subjects s
      LEFT JOIN subjects parent ON s.parent_id = parent.id
      WHERE s.id = ?
    `;

    const [subjects] = await pool.query(withTimeout(query), [id]);
    if (!subjects.length) return null;

    const subject = formatSubjectDetails(subjects[0]);
    await cache.set(cacheKey, subject, 3600);
    return subject;
  }

  async getSubjectChildren(id, filters = {}) {
    const cacheKey = `subject:${id}:children:v3:${JSON.stringify(filters)}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const { limit = 50, offset = 0 } = filters;
    const lim = parseInt(limit, 10);
    const off = parseInt(offset, 10);

    const [childRows] = await pool.execute(
      `SELECT s.id, s.term, s.vocabulary, s.subject_type, s.parent_id, s.created_at, s.total_works AS works_count
       FROM subjects s
       WHERE s.parent_id = ?
       ORDER BY s.total_works DESC, s.term ASC`,
      [id]
    );
    const total = childRows.length;

    const childrenMap = Object.create(null);
    if (childRows.length) {
      const ids = childRows.map(r => r.id);
      const ph = ids.map(() => '?').join(',');
      const [ccRows] = await pool.query(
        `SELECT parent_id, COUNT(*) AS children_count
         FROM subjects WHERE parent_id IN (${ph}) GROUP BY parent_id`,
        ids
      );
      for (const r of ccRows) childrenMap[r.parent_id] = Number.parseInt(r.children_count, 10) || 0;
    }

    const enriched = childRows.map(r => ({
      ...r,
      works_count: Number.parseInt(r.works_count, 10) || 0,
      courses_count: 0,
      children_count: childrenMap[r.id] || 0
    }));
    const pageRows = enriched.slice(off, off + lim);

    const pagination = createPagination(Math.floor(off / Math.max(1, lim)) + 1, lim, total);
    const result = { data: pageRows.map(formatSubjectListItem), pagination };
    await cache.set(cacheKey, result, 1800);
    return result;
  }

  async getSubjectHierarchy(id) {
    const cacheKey = `subject:${id}:hierarchy:v2`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const hierarchy = [];
    const visited = new Set();
    let currentId = id;

    while (currentId && !visited.has(Number(currentId)) && visited.size < SUBJECT_HIERARCHY_MAX_DEPTH) {
      visited.add(Number(currentId));
      const query = `
        SELECT
          s.id,
          s.term,
          s.vocabulary,
          s.parent_id,
          s.total_works as works_count
        FROM subjects s
        WHERE s.id = ?
      `;

      const [subjects] = await pool.query(withTimeout(query), [currentId]);
      if (!subjects.length) break;

      const subject = subjects[0];
      hierarchy.unshift(subject);
      currentId = subject.parent_id;
    }

    if (hierarchy.length === 0) return null;

    await cache.set(cacheKey, hierarchy, 3600);
    return hierarchy;
  }

  async getSubjectWorks(id, filters = {}) {
    const cacheKey = `subject:${id}:works:v5:${JSON.stringify(filters)}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const { 
      min_relevance,
      year_from,
      year_to,
      document_type,
      language,
      limit = 20, 
      offset = 0 
    } = filters;

    const pageLimit = Math.max(1, parseInt(limit, 10) || 20);
    const pageOffset = Math.max(0, parseInt(offset, 10) || 0);

    const conditions = ['ws.subject_id = ?'];
    const conditionParams = [id];
    const relevanceFloor = min_relevance !== undefined && min_relevance !== null && min_relevance !== ''
      ? parseFloat(min_relevance)
      : null;
    if (Number.isFinite(relevanceFloor) && relevanceFloor > 0) {
      conditions.push('(SELECT r.relevance_score FROM work_subjects r WHERE r.work_id = ws.work_id AND r.subject_id = ws.subject_id) >= ?');
      conditionParams.push(relevanceFloor);
    }
    if (language) {
      conditions.push('(SELECT lw.language FROM works lw WHERE lw.id = ws.work_id) = ?');
      conditionParams.push(language);
    }
    const publicationConditions = [];
    if (year_from) { publicationConditions.push('fp.year >= ?'); conditionParams.push(parseInt(year_from, 10)); }
    if (year_to) { publicationConditions.push('fp.year <= ?'); conditionParams.push(parseInt(year_to, 10)); }
    if (document_type) { publicationConditions.push('fp.type = ?'); conditionParams.push(document_type); }
    if (publicationConditions.length > 0) {
      conditions.push(`(SELECT 1 FROM publications fp WHERE fp.work_id = ws.work_id AND ${publicationConditions.join(' AND ')} LIMIT 1) IS NOT NULL`);
    }
    const filtered = conditions.length > 1;
    const whereClause = conditions.join(' AND ');
    const pageNumber = Math.floor(pageOffset / pageLimit) + 1;

    const [subjectRows] = await pool.query(
      withTimeout('SELECT total_works AS total FROM subjects WHERE id = ?'),
      [id]
    );
    const storedTotal = subjectRows?.[0]?.total ? Number.parseInt(subjectRows[0].total, 10) : 0;

    const countSql = `SELECT COUNT(*) AS total FROM work_subjects ws WHERE ${whereClause}`;
    const countFiltered = async () => {
      if (!filtered) return { total: storedTotal, exact: true };
      return cache.rememberCount('subject:count:v1', countSql, conditionParams, async () => {
        try {
          const [rows] = await pool.query(withTimeout(countSql, 2000), conditionParams);
          return { total: Number.parseInt(rows?.[0]?.total ?? 0, 10), exact: true };
        } catch (error) {
          if (isStatementTimeout(error)) return { total: storedTotal, exact: false };
          throw error;
        }
      });
    };

    try {
      const idQuery = `
        SELECT ws.work_id AS work_id
        FROM work_subjects ws
        WHERE ${whereClause}
        ORDER BY ws.work_id DESC
        LIMIT ? OFFSET ?
      `;
      const [[idRows], counted] = await Promise.all([
        pool.query(withTimeout(idQuery), [...conditionParams, pageLimit, pageOffset]),
        countFiltered()
      ]);
      const workIds = (idRows || []).map((row) => row.work_id);

      let works = [];
      if (workIds.length > 0) {
        const placeholders = workIds.map(() => '?').join(', ');
        const matchConditions = [];
        const matchParams = [];
        if (year_from) { matchConditions.push('p2.year >= ?'); matchParams.push(parseInt(year_from, 10)); }
        if (year_to) { matchConditions.push('p2.year <= ?'); matchParams.push(parseInt(year_to, 10)); }
        if (document_type) { matchConditions.push('p2.type = ?'); matchParams.push(document_type); }
        const hydrateQuery = `
          SELECT
            w.id,
            w.title,
            pub.year AS publication_year,
            w.language,
            pub.type AS document_type,
            pub.open_access,
            CAST(ws.relevance_score AS DOUBLE) AS relevance_score,
            ws.assigned_by,
            0 AS used_in_courses
          FROM works w
          JOIN work_subjects ws ON w.id = ws.work_id AND ws.subject_id = ?
          ${latestPublicationJoin('pub', 'LEFT', matchConditions.join(' AND '))}
          WHERE w.id IN (${placeholders})
          ORDER BY w.id DESC
        `;
        const hydrateParams = [id, ...matchParams, ...workIds];
        const [hydrateRows] = await pool.query(withTimeout(hydrateQuery), hydrateParams);
        works = hydrateRows || [];
      }

      for (const w of works) {
        if (w.relevance_score !== undefined) {
          w.relevance_score = parseFloat(w.relevance_score);
        }
        if (w.open_access !== undefined) {
          w.open_access = w.open_access === 1 || w.open_access === true;
        }
      }

      const result = {
        data: works.map(formatSubjectWork),
        pagination: createPagination(pageNumber, pageLimit, counted.total),
        meta: { pagination_total_exact: counted.exact }
      };
      await cache.set(cacheKey, result, 1800);
      return result;
    } catch (error) {
      if (isStatementTimeout(error)) {
        return {
          data: [],
          pagination: createPagination(pageNumber, pageLimit, storedTotal),
          meta: {
            pagination_total_exact: false,
            page_degraded: true,
            note: 'These filters exceeded the statement budget on this subject; narrow them or page less deep.'
          }
        };
      }
      throw error;
    }
  }

  async getSubjectCourses(id, filters = {}) {
    const cacheKey = `subject:${id}:courses:v3:${JSON.stringify(filters)}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const { 
      year_from,
      year_to,
      program_id,
      reading_type,
      limit = 20, 
      offset = 0 
    } = filters;

    let query = `
      SELECT
        c.id,
        c.program_id,
        c.code,
        c.name,
        c.credits,
        c.semester,
        c.year,
        SUBSTRING_INDEX(GROUP_CONCAT(DISTINCT cb.reading_type ORDER BY FIELD(cb.reading_type, 'REQUIRED', 'RECOMMENDED', 'SUPPLEMENTARY')), ',', 1) AS reading_type,
        GROUP_CONCAT(DISTINCT cb.reading_type ORDER BY FIELD(cb.reading_type, 'REQUIRED', 'RECOMMENDED', 'SUPPLEMENTARY')) AS reading_types,
        COUNT(DISTINCT cb.work_id) as works_with_subject,
        COUNT(DISTINCT ci.canonical_person_id) as instructor_count
      FROM courses c
      JOIN course_bibliography cb ON c.id = cb.course_id
      JOIN work_subjects ws ON cb.work_id = ws.work_id
      LEFT JOIN course_instructors ci ON c.id = ci.course_id AND ${excludeHiddenPersonSql('ci.canonical_person_id')}
      WHERE ws.subject_id = ?
    `;

    const params = [id];

    if (year_from) {
      query += ' AND c.year >= ?';
      params.push(year_from);
    }

    if (year_to) {
      query += ' AND c.year <= ?';
      params.push(year_to);
    }

    if (program_id) {
      query += ' AND c.program_id = ?';
      params.push(program_id);
    }

    if (reading_type) {
      query += ' AND cb.reading_type = ?';
      params.push(reading_type);
    }

    query += `
      GROUP BY c.id, c.program_id, c.code, c.name, c.credits, c.semester, c.year
      ORDER BY works_with_subject DESC, c.year DESC, c.id ASC
      LIMIT ? OFFSET ?
    `;
    params.push(parseInt(limit), parseInt(offset));

    const [coursesResult, countResult] = await Promise.all([
      pool.execute(query, params),
      pool.execute(
        `
          SELECT COUNT(DISTINCT c.id) AS total
          FROM courses c
          JOIN course_bibliography cb ON c.id = cb.course_id
          JOIN work_subjects ws ON cb.work_id = ws.work_id
          WHERE ws.subject_id = ?
          ${year_from ? ' AND c.year >= ?' : ''}
          ${year_to ? ' AND c.year <= ?' : ''}
          ${program_id ? ' AND c.program_id = ?' : ''}
          ${reading_type ? ' AND cb.reading_type = ?' : ''}
        `,
        params.slice(0, params.length - 2)
      )
    ]);
    const courses = coursesResult[0];
    const countRows = countResult[0];
    const total = countRows?.[0]?.total ? Number.parseInt(countRows[0].total, 10) : 0;
    const pagination = createPagination(
      Math.floor(parseInt(offset, 10) / Math.max(1, parseInt(limit, 10))) + 1,
      parseInt(limit, 10),
      total
    );
    const result = { data: courses.map(formatSubjectCourse), pagination };
    await cache.set(cacheKey, result, 1800);
    return result;
  }

  async getSubjectsStatistics() {
    const cacheKey = 'subjects:statistics:v3';
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const [stats] = await pool.query(withTimeout(`
      SELECT
        COUNT(*) as total_subjects,
        COUNT(CASE WHEN parent_id IS NULL THEN 1 END) as root_subjects,
        COUNT(CASE WHEN parent_id IS NOT NULL THEN 1 END) as child_subjects,
        COUNT(DISTINCT vocabulary) as vocabularies_count,
        COUNT(CASE WHEN subject_type IS NOT NULL AND subject_type <> '' THEN 1 END) as typed_subjects,
        COUNT(CASE WHEN total_works > 0 THEN 1 END) as subjects_with_works,
        COALESCE(SUM(total_works), 0) as total_work_subject_relations
      FROM subjects
    `));

    const [vocabularyDist] = await pool.query(withTimeout(`
      SELECT
        vocabulary,
        COUNT(*) as subject_count,
        COUNT(CASE WHEN parent_id IS NULL THEN 1 END) as root_count,
        COALESCE(SUM(total_works), 0) as works_count
      FROM subjects
      GROUP BY vocabulary
      ORDER BY subject_count DESC
    `));

    const [topSubjects] = await pool.query(withTimeout(`
      SELECT id, term, vocabulary, subject_type, total_works AS works_count
      FROM subjects
      WHERE total_works > 0
      ORDER BY total_works DESC, term ASC
      LIMIT 20
    `));

    const base = stats[0];
    const result = {
      total_subjects: Number(base.total_subjects) || 0,
      root_subjects: Number(base.root_subjects) || 0,
      child_subjects: Number(base.child_subjects) || 0,
      vocabularies_count: Number(base.vocabularies_count) || 0,
      typed_subjects: Number(base.typed_subjects) || 0,
      subjects_with_works: Number(base.subjects_with_works) || 0,
      total_work_subject_relations: Number(base.total_work_subject_relations) || 0,
      vocabulary_distribution: vocabularyDist.map(v => ({
        vocabulary: v.vocabulary,
        subject_count: Number(v.subject_count) || 0,
        root_count: Number(v.root_count) || 0,
        works_count: Number(v.works_count) || 0
      })),
      top_subjects: topSubjects.map(s => ({
        id: Number(s.id),
        term: s.term || null,
        vocabulary: s.vocabulary || null,
        subject_type: s.subject_type || null,
        works_count: Number(s.works_count) || 0
      })),
      meta: {
        work_linkage_available: true,
        source: 'subjects.total_works (operator-maintained denormalized aggregate)'
      }
    };

    await cache.set(cacheKey, result, 3600);
    return result;
  }
}

module.exports = new SubjectsService();
