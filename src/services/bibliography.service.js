const { pool } = require('../config/database');
const cache = require('./cache.service');
const { formatBibliographyItem } = require('../dto/bibliography.dto');
const { hydrateAuthorNamesForWorks, hydrateAuthorCountsByWork } = require('../utils/hydration');
const { latestPublicationJoin, primaryPublicationId, likeContains } = require('../utils/db');
const { visiblePersonSql, excludeHiddenPersonSql } = require('../utils/personVisibility');

class BibliographyService {
  
  async getBibliography(filters = {}) {
    const cacheKey = `bibliography:list:v5:${JSON.stringify(filters)}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const {
      course_id,
      work_id,
      instructor_id,
      reading_type,
      week_number,
      year_from,
      year_to,
      program_id,
      search,
      light,
      limit = 20,
      offset = 0
    } = filters;

    const limitValue = Math.min(100, Number.parseInt(limit, 10) || 20);
    const offsetValue = Math.max(0, Number.parseInt(offset, 10) || 0);
    const lightMode = ['true', '1'].includes(String(light || 'false').toLowerCase())
      || (!course_id && !instructor_id && !search);

    const conditions = [];
    const params = [];
    if (course_id) { conditions.push('cb.course_id = ?'); params.push(course_id); }
    if (work_id) { conditions.push('cb.work_id = ?'); params.push(work_id); }
    if (instructor_id) {
      conditions.push(`EXISTS (SELECT 1 FROM course_instructors ci2 WHERE ci2.course_id = cb.course_id AND ci2.canonical_person_id = ? AND ${excludeHiddenPersonSql('ci2.canonical_person_id')})`);
      params.push(instructor_id);
    }
    if (reading_type) { conditions.push('cb.reading_type = ?'); params.push(reading_type); }
    if (week_number) { conditions.push('cb.week_number = ?'); params.push(week_number); }
    if (year_from) { conditions.push('c.year >= ?'); params.push(year_from); }
    if (year_to) { conditions.push('c.year <= ?'); params.push(year_to); }
    if (program_id) { conditions.push('c.program_id = ?'); params.push(program_id); }
    if (search) {
      conditions.push('(w.title LIKE ? OR c.name LIKE ? OR c.code LIKE ?)');
      params.push(likeContains(search), likeContains(search), likeContains(search));
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const fromClause = `
      FROM course_bibliography cb
      JOIN courses c ON cb.course_id = c.id
      JOIN works w ON cb.work_id = w.id`;

    const [[pageRows], [countRows]] = await Promise.all([
      pool.execute(`
        SELECT cb.course_id, cb.work_id
        ${fromClause}
        ${whereClause}
        ORDER BY c.year DESC, c.semester, cb.week_number, cb.reading_type, w.title, cb.course_id, cb.work_id
        LIMIT ? OFFSET ?`, [...params, limitValue, offsetValue]),
      pool.execute(`SELECT COUNT(*) AS total ${fromClause} ${whereClause}`, params)
    ]);

    let bibliography = [];
    if (pageRows.length > 0) {
      const pairs = pageRows.map(() => '(?, ?)').join(', ');
      const [rows] = await pool.execute(`
        SELECT
          cb.course_id,
          cb.work_id,
          cb.reading_type,
          cb.week_number,
          cb.notes,
          c.code AS course_code,
          c.name AS course_name,
          c.year AS course_year,
          c.semester,
          c.program_id,
          w.title,
          w.language,
          pm.year AS publication_year,
          pm.open_access,
          pm.type AS document_type
        FROM course_bibliography cb
        JOIN courses c ON cb.course_id = c.id
        JOIN works w ON cb.work_id = w.id
        ${latestPublicationJoin('pm', 'LEFT')}
        WHERE (cb.course_id, cb.work_id) IN (${pairs})`,
      pageRows.flatMap((row) => [row.course_id, row.work_id]));
      const byKey = new Map(rows.map((row) => [`${row.course_id}:${row.work_id}`, row]));
      bibliography = pageRows.map((row) => byKey.get(`${row.course_id}:${row.work_id}`)).filter(Boolean);

      const workIds = Array.from(new Set(bibliography.map((item) => item.work_id)));
      const courseIds = Array.from(new Set(bibliography.map((item) => item.course_id)));
      const [authorsByWork, countsByWork, instructorsByCourse] = await Promise.all([
        hydrateAuthorNamesForWorks(workIds),
        lightMode ? new Map() : hydrateAuthorCountsByWork(workIds),
        lightMode ? new Map() : this._instructorNamesByCourse(courseIds)
      ]);
      for (const item of bibliography) {
        const names = authorsByWork[item.work_id] || [];
        item.authors = names;
        item.first_author_name = names[0] || null;
        if (!lightMode) {
          item.author_count = countsByWork.get(item.work_id) || 0;
          item.instructors = instructorsByCourse.get(item.course_id) || '';
        }
      }
    }

    const total = Number.parseInt(countRows[0]?.total ?? 0, 10);
    const result = {
      bibliography: bibliography.map(formatBibliographyItem),
      pagination: {
        total,
        limit: limitValue,
        offset: offsetValue,
        has_next: (offsetValue + limitValue) < total
      }
    };

    await cache.set(cacheKey, result, 1800);
    return result;
  }

  async _instructorNamesByCourse(courseIds) {
    const names = new Map();
    if (courseIds.length === 0) return names;
    const [rows] = await pool.execute(`
      SELECT ci.course_id, GROUP_CONCAT(DISTINCT p.preferred_name ORDER BY p.preferred_name SEPARATOR '; ') AS instructors
      FROM course_instructors ci
      JOIN persons p ON p.id = ci.canonical_person_id AND ${visiblePersonSql('p')}
      WHERE ci.course_id IN (${courseIds.map(() => '?').join(', ')})
      GROUP BY ci.course_id`, courseIds);
    for (const row of rows) names.set(row.course_id, row.instructors);
    return names;
  }

  async getBibliographyAnalysis(filters = {}) {
    const cacheKey = `bibliography:analysis:v3:${JSON.stringify(filters)}`;
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const { year_from, year_to, program_id, reading_type, limit = 20 } = filters;

    let baseWhere = 'WHERE 1=1';
    const params = [];

    if (year_from) {
      baseWhere += ' AND c.year >= ?';
      params.push(year_from);
    }

    if (year_to) {
      baseWhere += ' AND c.year <= ?';
      params.push(year_to);
    }

    if (program_id) {
      baseWhere += ' AND c.program_id = ?';
      params.push(program_id);
    }

    if (reading_type) {
      baseWhere += ' AND cb.reading_type = ?';
      params.push(reading_type);
    }

    const [
      [mostUsedWorks],
      [trends], 
      [readingTypeDist],
      [documentTypeDist]
    ] = await Promise.all([
      pool.execute(`
        SELECT 
          w.id,
          w.title,
          latest_pub.year AS publication_year,
          latest_pub.open_access,
          latest_pub.type AS document_type,
          COUNT(DISTINCT cb.course_id) as used_in_courses,
          COUNT(DISTINCT c.program_id) as used_in_programs,
          GROUP_CONCAT(DISTINCT cb.reading_type ORDER BY cb.reading_type) as reading_types
        FROM works w
        JOIN course_bibliography cb ON w.id = cb.work_id
        JOIN courses c ON cb.course_id = c.id
        ${latestPublicationJoin('latest_pub', 'LEFT')}
        ${baseWhere}
        GROUP BY w.id, w.title, latest_pub.type, latest_pub.year, latest_pub.open_access
        ORDER BY used_in_courses DESC, used_in_programs DESC, w.id
        LIMIT ?
      `, [...params, parseInt(limit)]),

      pool.execute(`
        SELECT 
          c.year,
          COUNT(DISTINCT cb.work_id) as works_count,
          COUNT(DISTINCT cb.course_id) as courses_count,
          COUNT(DISTINCT c.program_id) as programs_count,
          AVG(pub.year) as avg_publication_year
        FROM course_bibliography cb
        JOIN courses c ON cb.course_id = c.id
        LEFT JOIN publications pub ON pub.id = (${primaryPublicationId('cb.work_id')})
        ${baseWhere}
        GROUP BY c.year
        ORDER BY c.year DESC
        LIMIT 10
      `, params),

      pool.execute(`
        SELECT 
          cb.reading_type,
          COUNT(*) as count,
          COUNT(DISTINCT cb.work_id) as unique_works,
          COUNT(DISTINCT cb.course_id) as courses
        FROM course_bibliography cb
        JOIN courses c ON cb.course_id = c.id
        ${baseWhere}
        GROUP BY cb.reading_type
        ORDER BY count DESC
      `, params),

      pool.execute(`
        SELECT
          latest_pub.type AS document_type,
          COUNT(*) as usage_count,
          COUNT(DISTINCT w.id) as unique_works,
          COUNT(DISTINCT cb.course_id) as courses_count
        FROM works w
        JOIN course_bibliography cb ON w.id = cb.work_id
        JOIN courses c ON cb.course_id = c.id
        ${latestPublicationJoin('latest_pub', 'LEFT')}
        ${baseWhere}
        GROUP BY latest_pub.type
        ORDER BY usage_count DESC
        LIMIT 10
      `, params)
    ]);

    for (const work of mostUsedWorks) {
      if (work.reading_types) {
        work.reading_types = work.reading_types.split(',');
      }
      if (work.open_access !== undefined) {
        work.open_access = work.open_access === 1 || work.open_access === true;
      }
    }

    const result = {
      most_used_works: mostUsedWorks,
      trends_by_year: trends,
      reading_type_distribution: readingTypeDist,
      document_type_distribution: documentTypeDist
    };

    await cache.set(cacheKey, result, 3600);
    return result;
  }

  async getBibliographyStatistics() {
    const cacheKey = 'bibliography:statistics:v3';
    const cached = await cache.get(cacheKey);
    if (cached) return cached;

    const query = `
      SELECT
        COUNT(*) as total_bibliography_entries,
        COUNT(DISTINCT cb.work_id) as unique_works,
        COUNT(DISTINCT cb.course_id) as courses_with_bibliography,
        COUNT(DISTINCT c.program_id) as programs_with_bibliography
      FROM course_bibliography cb
      JOIN courses c ON cb.course_id = c.id
    `;
    const perCourseQuery = `
      SELECT
        AVG(per_course.work_count) as avg_works_per_course,
        MAX(per_course.work_count) as max_works_per_course
      FROM (
        SELECT cb.course_id, COUNT(*) as work_count
        FROM course_bibliography cb
        JOIN courses c ON cb.course_id = c.id
        GROUP BY cb.course_id
      ) per_course
    `;

    const [[stats], [perCourse]] = await Promise.all([pool.execute(query), pool.execute(perCourseQuery)]);

    const readingTypeQuery = `
      SELECT 
        reading_type,
        COUNT(*) as count,
        ROUND(COUNT(*) * 100.0 / (SELECT COUNT(*) FROM course_bibliography), 2) as percentage
      FROM course_bibliography
      GROUP BY reading_type
      ORDER BY count DESC
    `;

    const [readingTypes] = await pool.execute(readingTypeQuery);

    const yearRangeQuery = `
      SELECT 
        MIN(c.year) as earliest_course_year,
        MAX(c.year) as latest_course_year,
        MIN(pub.year) as earliest_publication_year,
        MAX(pub.year) as latest_publication_year,
        AVG(pub.year) as avg_publication_year
      FROM course_bibliography cb
      JOIN courses c ON cb.course_id = c.id
      JOIN works w ON cb.work_id = w.id
      ${latestPublicationJoin('pub', 'LEFT')}
    `;

    const [yearRange] = await pool.execute(yearRangeQuery);

    const result = {
      ...stats[0],
      ...perCourse[0],
      reading_type_distribution: readingTypes,
      year_range: yearRange[0]
    };

    await cache.set(cacheKey, result, 3600);
    return result;
  }
}

module.exports = new BibliographyService();
