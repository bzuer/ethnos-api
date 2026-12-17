const venuesService = require('../services/venues.service');
const { validationResult } = require('express-validator');
const { logger } = require('../middleware/errorHandler');
const { normalizePagination } = require('../utils/pagination');
const { ERROR_CODES } = require('../utils/responseBuilder');

const parseBooleanParam = (value, defaultValue = false) => {
  if (value === undefined || value === null) {
    return defaultValue;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes'].includes(normalized)) {
      return true;
    }
    if (['0', 'false', 'no'].includes(normalized)) {
      return false;
    }
  }

  return defaultValue;
};

const parseIntegerParam = (value, defaultValue = undefined) => {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
};

class VenuesController {
  
  async getAllVenues(req, res, next) {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.fail('Validation failed', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          errors: errors.array()
        });
      }

      const pagination = normalizePagination({
        page: req.query.page,
        limit: req.query.limit !== undefined ? req.query.limit : 20,
        offset: req.query.offset
      });
      const minId = parseIntegerParam(req.query.min_id);

      const options = {
        ...pagination,
        type: req.query.type,
        search: req.query.search ?? req.query.q,
        sortBy: req.query.sortBy ?? req.query.sort_by,
        sortOrder: req.query.sortOrder ?? req.query.sort_order,
        min_id: minId,
        coverage_from: req.query.coverage_from,
        coverage_to: req.query.coverage_to,
        coverage_start_from: req.query.coverage_start_from,
        coverage_start_to: req.query.coverage_start_to,
        coverage_end_from: req.query.coverage_end_from,
        coverage_end_to: req.query.coverage_end_to,
        active_in_year: req.query.active_in_year,
        country: req.query.country ?? req.query.country_code,
        language: req.query.language ?? req.query.lang,
        aggregation_type: req.query.aggregation_type,
        publisher_id: req.query.publisher_id,
        sjr_best_quartile: req.query.sjr_best_quartile ?? req.query.quartile,
        validation_status: req.query.validation_status,
        open_access: req.query.open_access,
        is_in_doaj: req.query.is_in_doaj,
        is_in_scielo: req.query.is_in_scielo,
        is_indexed_in_scopus: req.query.is_indexed_in_scopus,
        is_oa_diamond: req.query.is_oa_diamond,
        has_issn: req.query.has_issn,
        has_isbn13: req.query.has_isbn13,
        has_summary: req.query.has_summary,
        works_min: req.query.works_min,
        works_max: req.query.works_max,
        cited_by_min: req.query.cited_by_min,
        cited_by_max: req.query.cited_by_max,
        impact_factor_min: req.query.impact_factor_min,
        impact_factor_max: req.query.impact_factor_max,
        h_index_min: req.query.h_index_min,
        score_min: req.query.score_min
      };

      const result = await venuesService.getVenues(options);

      const includes = {
        ...(result.meta?.includes || {}),
        identifiers: true,
        indexing: true,
        metrics: true,
        ranking: true,
        subjects: true
      };

      const meta = {
        ...(result.meta || {}),
        includes
      };

      logger.info('Retrieved venues list', {
        total: result.pagination?.total,
        limit: result.pagination?.limit,
        type: options.type,
        search: options.search
      });

      return res.success(result.data, {
        pagination: result.pagination,
        meta
      });
    } catch (error) {
      logger.error('Error in getAllVenues', { error: error.message });
      next(error);
    }
  }

  
  async getVenueById(req, res, next) {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.fail('Validation failed', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          errors: errors.array()
        });
      }

      const id = parseIntegerParam(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.fail('Invalid venue ID', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          meta: { id: req.params.id }
        });
      }

      const includeSubjects = parseBooleanParam(req.query.include_subjects, true);
      const includeYearly = parseBooleanParam(req.query.include_yearly, true);
      const includeTopAuthors = parseBooleanParam(req.query.include_top_authors, true);
      const includeRecentWorks = parseBooleanParam(req.query.include_recent_works, true);

      const result = await venuesService.getVenueById(id, {
        includeSubjects,
        includeYearly,
        includeTopAuthors,
        includeRecentWorks
      });

      if (!result) {
        return res.fail(`Venue with ID ${id} not found`, {
          statusCode: 404,
          code: ERROR_CODES.NOT_FOUND,
          meta: { id }
        });
      }

      const meta = {
        ...(result.meta || {}),
        includes: {
          identifiers: true,
          indexing: true,
          metrics: true,
          ranking: true,
          subjects: includeSubjects,
          yearly_stats: includeYearly,
          top_authors: includeTopAuthors,
          recent_works: includeRecentWorks
        }
      };

      logger.info('Retrieved venue detail', {
        id,
        includes: meta.includes
      });

      return res.success(result.data, {
        meta
      });
    } catch (error) {
      logger.error(`Error in getVenueById for ID ${req.params.id}:`, { error: error.message });
      next(error);
    }
  }

  
  async getVenueWorks(req, res, next) {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.fail('Validation failed', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          errors: errors.array()
        });
      }

      const id = parseIntegerParam(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.fail('Invalid venue ID', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          meta: { id: req.params.id }
        });
      }

      const pagination = normalizePagination({
        page: req.query.page,
        limit: req.query.limit !== undefined ? req.query.limit : 20,
        offset: req.query.offset
      });
      const year = parseIntegerParam(req.query.year, null);

      const result = await venuesService.getVenueWorks(id, {
        ...pagination,
        year,
        year_from: req.query.year_from,
        year_to: req.query.year_to,
        cited_by_min: req.query.cited_by_min ?? req.query.citation_count_min,
        cited_by_max: req.query.cited_by_max ?? req.query.citation_count_max,
        sort_by: req.query.sort_by ?? req.query.sortBy,
        sort_order: req.query.sort_order ?? req.query.sortOrder
      });

      if (!result) {
        return res.fail(`Venue with ID ${id} not found`, {
          statusCode: 404,
          code: ERROR_CODES.NOT_FOUND,
          meta: { request: { method: req.method, path: req.originalUrl } }
        });
      }

      const meta = { ...(result.meta || {}) };
      if (year !== null) {
        meta.filters = { year };
      }

      logger.info('Retrieved venue works', {
        venueId: id,
        count: result.data.length,
        total: result.pagination.total,
        year
      });

      return res.success(result.data, {
        pagination: result.pagination,
        meta: Object.keys(meta).length ? meta : undefined
      });
    } catch (error) {
      logger.error(`Error in getVenueWorks for venue ${req.params.id}:`, { error: error.message });
      next(error);
    }
  }

  
  async getVenueStatistics(req, res, next) {
    try {
      const stats = await venuesService.getVenueStatistics();
      
      logger.info('Retrieved venue statistics', {
        endpoint: '/venues/statistics',
        totalVenues: stats.total_venues
      });

      return res.success(stats);
    } catch (error) {
      logger.error('Error in getVenueStatistics:', { error: error.message });
      next(error);
    }
  }

  
  async searchVenues(req, res, next) {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.fail('Validation failed', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION,
          errors: errors.array()
        });
      }

      const rawQuery = typeof req.query.q === 'string' ? req.query.q : '';
      const trimmedQuery = rawQuery.trim();

      if (!trimmedQuery) {
        return res.fail('Search query (q) parameter is required', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION
        });
      }

      if (trimmedQuery.length > 256) {
        return res.fail('Search query (q) must be 256 characters or fewer', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION
        });
      }

      const pagination = normalizePagination({
        page: req.query.page,
        limit: req.query.limit !== undefined ? req.query.limit : 20,
        offset: req.query.offset
      });

      const options = {
        ...pagination,
        type: req.query.type
      };

      const result = await venuesService.searchVenues(trimmedQuery, options);

      const searchIncludes = {
        ...(result.meta?.includes || {}),
        identifiers: true,
        indexing: true,
        metrics: true,
        ranking: true,
        subjects: true
      };

      const meta = {
        ...(result.meta || {}),
        includes: searchIncludes
      };

      logger.info('Search venues executed', {
        query: trimmedQuery,
        type: options.type,
        count: result.data.length,
        total: result.pagination.total
      });

      return res.success(result.data, {
        pagination: result.pagination,
        meta
      });
    } catch (error) {
      logger.error(`Error in searchVenues for query "${req.query.q}":`, { error: error.message });
      next(error);
    }
  }
}



module.exports = new VenuesController();
