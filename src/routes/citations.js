const express = require('express');
const router = express.Router();
const { param, query } = require('express-validator');
const citationsController = require('../controllers/citations.controller');

const validateWorkId = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Work ID must be a positive integer')
];

const validatePagination = [
  query('page')
    .optional({ values: 'falsy' })
    .isInt({ min: 1 })
    .withMessage('Page must be a positive integer'),
  
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100'),

  query('offset')
    .optional({ values: 'falsy' })
    .isInt({ min: 0 })
    .withMessage('Offset must be a non-negative integer')
];

const validateCitationType = [
  query('type')
    .optional({ values: 'falsy' })
    .customSanitizer(value => {
      if (typeof value !== 'string') return value;
      return value.toLowerCase() === 'all' ? 'all' : value.toUpperCase();
    })
    .isIn(['all', 'POSITIVE', 'NEUTRAL', 'NEGATIVE', 'SELF'])
    .withMessage('Type must be one of: all, POSITIVE, NEUTRAL, NEGATIVE, SELF')
];

const validateRelatedLimit = [
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 20 })
    .withMessage('Limit must be between 1 and 20')
];

const validateNetworkDepth = [
  query('depth')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 3 })
    .withMessage('Depth must be between 1 and 3')
];

/**
 * @swagger
 * /works/{id}/citations:
 *   get:
 *     summary: Get works that cite this work
 *     tags: [Citations]
 *     description: >-
 *       Works that cite the target, matched by direct work link (`cited_work_id`) or by any DOI of the target's
 *       publications (`cited_doi`), one row per citing work, newest edge first. Each entry carries
 *       `citation.type` and `citation.status`; a reference stored without a type is reported, filtered and
 *       counted as `NEUTRAL`. `pagination.total` counts distinct citing works; when that count exceeds its
 *       2 s budget it is the number of matching reference rows and `meta.pagination_total_exact` is false.
 *       A page that cannot be assembled inside its budget answers 503 `REQUEST_TIMEOUT`.
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Work ID
 *         schema:
 *           type: integer
 *           example: 1
 *       - name: type
 *         in: query
 *         description: Filter by citation type (case-insensitive; `all` disables the filter). `NEUTRAL` includes references stored without a type.
 *         schema:
 *           type: string
 *           enum: [all, POSITIVE, NEUTRAL, NEGATIVE, SELF]
 *           default: all
 *       - $ref: '#/components/parameters/pageParam'
 *       - $ref: '#/components/parameters/limitParam'
 *       - $ref: '#/components/parameters/offsetParam'
 *     responses:
 *       200:
 *         description: Citing works retrieved successfully. `total` counts distinct citing works; `meta.pagination_total_exact` is false when the count exceeded its budget.
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         work_id:
 *                           type: integer
 *                           description: Echoes the path id.
 *                         citing_works:
 *                           type: array
 *                           items:
 *                             $ref: '#/components/schemas/CitationRow'
 *                         filters:
 *                           type: object
 *                           properties:
 *                             type:
 *                               type: string
 *                               description: Echoes the requested citation-type filter.
 *                               example: all
 *                     pagination:
 *                       $ref: '#/components/schemas/PaginationMeta'
 *                     meta:
 *                       type: object
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
router.get('/works/:id/citations', [...validateWorkId, ...validatePagination, ...validateCitationType], citationsController.getWorkCitations);

/**
 * @swagger
 * /works/{id}/references:
 *   get:
 *     summary: Get works referenced by this work
 *     tags: [Citations]
 *     description: >-
 *       Retrieve resolved references and unresolved DOI references (`unresolved_references`, alias `unsolved`)
 *       for the specified work. A reference stored without a type is reported as `NEUTRAL`.
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Work ID
 *         schema:
 *           type: integer
 *           example: 1
 *       - $ref: '#/components/parameters/pageParam'
 *       - $ref: '#/components/parameters/limitParam'
 *       - $ref: '#/components/parameters/offsetParam'
 *     responses:
 *       200:
 *         description: >-
 *           References retrieved successfully. `referenced_works` and `unresolved_references` are
 *           page-scoped (filtered from the current page's rows); `counts` is corpus-wide, so drive
 *           summary badges off `counts`, not the array lengths. `unsolved` is an exact alias of
 *           `unresolved_references`.
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/ReferenceRow'
 *                     pagination:
 *                       $ref: '#/components/schemas/PaginationMeta'
 *                     meta:
 *                       type: object
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
router.get('/works/:id/references', [...validateWorkId, ...validatePagination], citationsController.getWorkReferences);

/**
 * @swagger
 * /works/{id}/metrics:
 *   get:
 *     summary: Get bibliometric metrics for a work
 *     tags: [Citations]
 *     description: >-
 *       Citation/reference counts, citation-type breakdown, temporal span and impact indicators for a
 *       work. `total_citations_received` counts RESOLVED `work_references` rows by `cited_work_id` and can
 *       differ from the denormalized `works.citation_count` surfaced as `cited_by_count` on `/works`.
 *       References stored without a type count as `NEUTRAL`, so `citation_types` adds up to that total.
 *       `impact_indicators.citation_velocity` is null when no citing work has a usable year.
 *       `temporal_metrics` date each citing work by its earliest publication and leave out those without
 *       a year or dated before this work; `citations_by_year` is the resulting series. When a heavily cited
 *       work exceeds the budget, the total is kept, the other citation statistics are null and
 *       `meta.degraded_blocks` names them; that response is not cached.
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Work ID
 *         schema:
 *           type: integer
 *           example: 1
 *     responses:
 *       200:
 *         description: Bibliometric metrics retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/WorkMetricsReport'
 *                     meta:
 *                       type: object
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
router.get('/works/:id/metrics', validateWorkId, citationsController.getWorkMetrics);

/**
 * @swagger
 * /works/{id}/related:
 *   get:
 *     summary: Get works related to this work
 *     tags: [Citations]
 *     description: >-
 *       A short ranking drawn from the citation graph under one of two rules, named in `basis`.
 *       `co_citation`: works cited together with this one by at least 2 of its 500 newest citing works,
 *       weighted against works that are cited everywhere. `shared_references`: works that cite at least 2 of
 *       the same works, ignoring references cited more than 500 times. The second rule runs only when the
 *       first finds fewer than 3 works; the two are never mixed, and `basis` is null with an empty list when
 *       neither finds 3. There is no pagination. Over the statement budget `related_works` is null,
 *       `meta.degraded_blocks` names it and the response is not cached.
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Work ID
 *         schema:
 *           type: integer
 *           example: 2724973
 *       - name: limit
 *         in: query
 *         description: Maximum works to return (400 outside 1-20). It never changes `basis`.
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 20
 *           default: 10
 *     responses:
 *       200:
 *         description: Related works retrieved successfully, best match first.
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/RelatedWorks'
 *                     meta:
 *                       type: object
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
router.get('/works/:id/related', [...validateWorkId, ...validateRelatedLimit], citationsController.getRelatedWorks);

/**
 * @swagger
 * /works/{id}/network:
 *   get:
 *     summary: Get citation network for a work
 *     tags: [Citations]
 *     description: >-
 *       BFS-expanded citation network (nodes + directed edges, `source` cites `target`) around a central
 *       work over RESOLVED `work_references`. The graph is a bounded sample: at most 100 edges and ~120
 *       nodes. A work with 100 or more resolved edges fills the cap at depth 1, so deeper levels add
 *       nothing; `network_depth` echoes the requested depth and `network_stats.max_depth` the deepest level
 *       reached. `nodes` is an object keyed by work-id string, not an array. Failures are not masked: a
 *       statement-budget overrun returns 503 `REQUEST_TIMEOUT`, other errors 500.
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Work ID
 *         schema:
 *           type: integer
 *           example: 1
 *       - name: depth
 *         in: query
 *         description: Network depth (1-3 levels)
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 3
 *           default: 1
 *     responses:
 *       200:
 *         description: Citation network retrieved successfully.
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/WorkCitationNetwork'
 *                     meta:
 *                       type: object
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
router.get('/works/:id/network', [...validateWorkId, ...validateNetworkDepth], citationsController.getCitationNetwork);

module.exports = router;
