const venuesService = require('../services/venues.service');
const { validationResult } = require('express-validator');
const { logger } = require('../middleware/errorHandler');
const { normalizePagination } = require('../utils/pagination');
const { ERROR_CODES } = require('../utils/responseBuilder');
const { pickParam } = require('../utils/queryParams');

const DEFAULT_VENUE_PAGE_SIZE = 20;

const LIST_PARAMS = [
  'type', 'coverage_from', 'coverage_to', 'coverage_start_from', 'coverage_start_to', 'coverage_end_from',
  'coverage_end_to', 'active_in_year', 'aggregation_type', 'publisher_id', 'validation_status', 'open_access',
  'is_in_doaj', 'is_in_scielo', 'is_indexed_in_scopus', 'is_oa_diamond', 'has_issn', 'has_isbn13', 'has_summary',
  'works_min', 'works_max', 'cited_by_min', 'cited_by_max', 'impact_factor_min', 'impact_factor_max', 'h_index_min',
  'score_min'
];

const LIST_ALIASED_PARAMS = {
  search: ['search', 'q'],
  sortBy: ['sortBy', 'sort_by'],
  sortOrder: ['sortOrder', 'sort_order'],
  country: ['country', 'country_code'],
  language: ['language', 'lang'],
  sjr_best_quartile: ['sjr_best_quartile', 'quartile']
};

const venuePagination = (query) => normalizePagination({
  page: pickParam(query, 'page'),
  limit: pickParam(query, 'limit') ?? DEFAULT_VENUE_PAGE_SIZE,
  offset: pickParam(query, 'offset')
});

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

      const options = {
        ...venuePagination(req.query),
        min_id: parseIntegerParam(pickParam(req.query, 'min_id')),
        ...Object.fromEntries(LIST_PARAMS.map((name) => [name, pickParam(req.query, name)])),
        ...Object.fromEntries(Object.entries(LIST_ALIASED_PARAMS)
          .map(([option, names]) => [option, pickParam(req.query, ...names)]))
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

      const year = parseIntegerParam(pickParam(req.query, 'year'), null);

      const result = await venuesService.getVenueWorks(id, {
        ...venuePagination(req.query),
        year,
        year_from: pickParam(req.query, 'year_from'),
        year_to: pickParam(req.query, 'year_to'),
        cited_by_min: pickParam(req.query, 'cited_by_min', 'citation_count_min'),
        cited_by_max: pickParam(req.query, 'cited_by_max', 'citation_count_max'),
        sort_by: pickParam(req.query, 'sort_by', 'sortBy'),
        sort_order: pickParam(req.query, 'sort_order', 'sortOrder')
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

      const trimmedQuery = pickParam(req.query, 'q');
      if (typeof trimmedQuery !== 'string') {
        return res.fail('Search query (q) parameter is required', {
          statusCode: 400,
          code: ERROR_CODES.VALIDATION
        });
      }

      const options = {
        ...venuePagination(req.query),
        type: pickParam(req.query, 'type')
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
