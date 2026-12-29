const organizationsService = require('../services/organizations.service');
const { logger } = require('../middleware/errorHandler');
const { validationResult } = require('express-validator');
const { ERROR_CODES } = require('../utils/responseBuilder');
const { pickParam } = require('../utils/queryParams');

const PAGINATION_PARAMS = ['page', 'limit', 'offset'];

const LIST_PARAMS = [
  ...PAGINATION_PARAMS, 'type', 'openalex_type', 'status', 'has_ror', 'works_min', 'works_max', 'researchers_min',
  'h_index_min'
];

const WORK_PARAMS = [...PAGINATION_PARAMS, 'type', 'year_from', 'year_to', 'language', 'open_access', 'peer_reviewed'];

const DETAIL_PARAMS = ['include_production', 'include_authors', 'include_works', 'include_relationships'];

const pickParams = (query, names) => Object.fromEntries(names.map((name) => [name, pickParam(query, name)]));

const parseOrganizationId = (value) => parseInt(value, 10);

class OrganizationsController {
  validate(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.fail('Validation failed', {
        statusCode: 400,
        code: ERROR_CODES.VALIDATION,
        errors: errors.array()
      });
      return false;
    }
    return true;
  }

  buildWorkFilters(req) {
    return {
      ...pickParams(req.query, WORK_PARAMS),
      cited_by_min: pickParam(req.query, 'cited_by_min', 'citation_count_min'),
      cited_by_max: pickParam(req.query, 'cited_by_max', 'citation_count_max'),
      sort_by: pickParam(req.query, 'sort_by', 'sortBy'),
      sort_order: pickParam(req.query, 'sort_order', 'sortOrder')
    };
  }

  async getOrganizations(req, res) {
    try {
      if (!this.validate(req, res)) return;

      const filters = {
        ...pickParams(req.query, LIST_PARAMS),
        search: pickParam(req.query, 'search', 'q'),
        country: pickParam(req.query, 'country', 'country_code'),
        cited_by_min: pickParam(req.query, 'cited_by_min', 'citation_count_min'),
        cited_by_max: pickParam(req.query, 'cited_by_max', 'citation_count_max'),
        sort_by: pickParam(req.query, 'sort_by', 'sortBy'),
        sort_order: pickParam(req.query, 'sort_order', 'sortOrder')
      };

      const result = await organizationsService.getOrganizations(filters);

      logger.info(`Institutions list retrieved: ${result.data.length} items, page ${result.pagination.page}`);

      const meta = { ...(result.performance || {}), ...(result.meta || {}) };
      return res.success(result.data, {
        pagination: result.pagination,
        meta: Object.keys(meta).length ? meta : undefined
      });
    } catch (error) {
      logger.error('Error retrieving organizations list:', { error: error.message });
      return res.error(error);
    }
  }

  async getOrganization(req, res) {
    try {
      if (!this.validate(req, res)) return;

      const id = parseOrganizationId(req.params.id);
      const result = await organizationsService.getOrganizationById(id, pickParams(req.query, DETAIL_PARAMS));
      if (!result) {
        return res.fail(`Institution with ID ${id} not found`, {
          statusCode: 404,
          code: ERROR_CODES.NOT_FOUND,
          meta: { id }
        });
      }

      logger.info(`Institution ${id} retrieved successfully`);
      return res.success(result.data, { meta: result.meta });
    } catch (error) {
      logger.error(`Error retrieving institution ${req.params.id}:`, error);
      return res.error(error);
    }
  }

  async getOrganizationWorks(req, res) {
    try {
      if (!this.validate(req, res)) return;

      const id = parseOrganizationId(req.params.id);
      const result = await organizationsService.getOrganizationWorks(id, this.buildWorkFilters(req));

      if (!result) {
        return res.fail(`Institution with ID ${id} not found`, {
          statusCode: 404,
          code: ERROR_CODES.NOT_FOUND,
          meta: { id }
        });
      }

      logger.info(`Institution ${id} works retrieved: ${result.data.length} items`);
      const meta = { ...(result.performance || {}), ...(result.meta || {}) };
      return res.success(result.data, {
        pagination: result.pagination,
        meta: Object.keys(meta).length ? meta : undefined
      });
    } catch (error) {
      logger.error(`Error retrieving works for institution ${req.params.id}:`, error);
      return res.error(error);
    }
  }

  async getOrganizationFundedWorks(req, res) {
    try {
      if (!this.validate(req, res)) return;

      const id = parseOrganizationId(req.params.id);
      const result = await organizationsService.getOrganizationFundedWorks(id, this.buildWorkFilters(req));

      if (!result) {
        return res.fail(`Institution with ID ${id} not found`, {
          statusCode: 404,
          code: ERROR_CODES.NOT_FOUND,
          meta: { id }
        });
      }

      logger.info(`Institution ${id} funded works retrieved: ${result.data.length} items`);
      const meta = { ...(result.performance || {}), ...(result.meta || {}) };
      return res.success(result.data, {
        pagination: result.pagination,
        meta: Object.keys(meta).length ? meta : undefined
      });
    } catch (error) {
      logger.error(`Error retrieving funded works for institution ${req.params.id}:`, error);
      return res.error(error);
    }
  }
}

const controller = new OrganizationsController();

module.exports = {
  getOrganizations: controller.getOrganizations.bind(controller),
  getOrganization: controller.getOrganization.bind(controller),
  getOrganizationWorks: controller.getOrganizationWorks.bind(controller),
  getOrganizationFundedWorks: controller.getOrganizationFundedWorks.bind(controller)
};
