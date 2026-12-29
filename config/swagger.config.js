const swaggerJsdoc = require('swagger-jsdoc');

const options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Ethnos.app Academic Bibliography API',
      version: '2.0.0',
      description: [
        'REST API for academic bibliographic research: works, publications, persons, institutions, venues, courses, citations, collaborations and system health.',
        '',
        '## Conventions',
        '- Open access: data and metrics endpoints need no key. The optional `x-access-key` header (see the `XAccessKey` security scheme) lifts the rate limit. A key is still required for `/dashboard`, `/security/*`, and the internal health probes `/health/readiness` and `/health/metrics`.',
        '- Unauthenticated requests are limited to 120/min per IP; a valid key removes the limit. Requests over the limit are rejected with 429.',
        '- Read-only by design. The only mutating endpoint is `POST /security/unblock/{ip}`.',
        '- Standard response envelope: `{ status, data, pagination?, meta? }`. Errors: `{ status: "error", message, code, timestamp }`.',
        '- Pagination accepts `page/limit` or `offset/limit`; an explicit `offset` is served as given and wins over `page`. Default page size 10, `limit` 1..100, `page` ≥ 1 and `offset` ≥ 0 with no upper bound (full-text routes stop at the first 100,000 matches). `hasNext` is `offset + limit < total` and `hasPrev` is `offset > 0` for the served offset.',
        '- Supported identifier families: DOI, ORCID, ROR, ISSN / eISSN, Scopus, OpenAlex, Wikidata, Handle, PMID, PMCID, arXiv.',
        '- Persons without a public profile (`persons.profile_hidden`: a person who objected to their profile, and the one Anonymous author that anonymous credits go to) are never returned as persons. `/persons/{id}`, its sub-routes and `/instructors/{id}` answer 404, as for an unknown id, and they are left out of every person listing, person search, global search, autocomplete, signature, collaboration ranking, collaborator list, network, top-author list, instructor and course list, and metrics ranking. A work still names them in its byline: `authors[]`, `contributors[]`, `contributors_preview[]`, `authors_preview[]`, `first_author` and `author_string` keep the name, roles, position and printed affiliation, with `person_id` and `first_author_id` null and every person identifier (`orcid`, `scopus_id`, `lattes_id`) null. Render such an entry as plain text, never as a link.'
      ].join('\n'),
      contact: {
        name: 'Bruno Cesar Cunha Cruz, PhD Student'
      },
      license: {
        name: 'MIT License',
        url: 'https://opensource.org/licenses/MIT'
      },
      'x-developer-orcid': '0000-0001-8652-2333',
      'x-institution': 'PPGAS/MN/UFRJ'
    },
    servers: [
      {
        url: 'https://api.ethnos.app',
        description: 'Production'
      },
      {
        url: 'http://localhost:1211',
        description: 'Development'
      }
    ],
    externalDocs: {
      description: 'Ethnos.app Platform',
      url: 'https://ethnos.app'
    },
    components: {
      securitySchemes: {
        XAccessKey: {
          type: 'apiKey',
          in: 'header',
          name: 'x-access-key',
          description: 'Optional on data and metrics endpoints, where it only removes the 120/min per-IP rate limit. Required for `/dashboard`, `/security/*`, `/health/readiness`, and `/health/metrics`. Aliases: `x-access-key`, `x-internal-key`, `x-api-key`.'
        }
      },
      schemas: {
        SuccessEnvelope: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'success' },
            data: { description: 'Response payload. Varies per endpoint.' },
            pagination: { $ref: '#/components/schemas/PaginationMeta' },
            meta: { type: 'object', additionalProperties: true }
          },
          required: ['status', 'data']
        },
        PerformanceMeta: {
          type: 'object',
          properties: {
            engine: { type: 'string', example: 'MariaDB' },
            query_type: { type: 'string', example: 'search' },
            controller_time_ms: { type: 'integer', example: 42 },
            primary_query_ms: { type: 'integer', example: 18, description: 'Time spent selecting and hydrating the page (works listings).' },
            elapsed_ms: { type: 'integer', example: 77 }
          }
        },
        Error: {
          type: 'object',
          required: ['status', 'message', 'code', 'timestamp'],
          properties: {
            status: {
              type: 'string',
              example: 'error'
            },
            message: {
              type: 'string',
              example: 'Resource not found'
            },
            code: {
              type: 'string',
              example: 'NOT_FOUND',
              description: 'Always one of the documented codes (VALIDATION_ERROR, NOT_FOUND, RATE_LIMITED, UNAUTHORIZED, REQUEST_TIMEOUT, INTERNAL_ERROR, ...); a 5xx is answered INTERNAL_ERROR with a generic message outside development.'
            },
            timestamp: {
              type: 'string',
              format: 'date-time'
            },
            errors: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
              description: 'Validation failures (express-validator entries with path, msg and location).'
            },
            meta: {
              type: 'object',
              additionalProperties: true,
              description: 'Request echo (meta.request.method and meta.request.path, access-key query values redacted) and endpoint-specific details.'
            }
          }
        },
        PaginationMeta: {
          type: 'object',
          properties: {
            total: {
              type: 'integer',
              example: 6894,
              description: 'Total number of results'
            },
            page: {
              type: 'integer',
              example: 1,
              description: 'Current page number (floor(offset / limit) + 1 when an offset is sent)'
            },
            limit: {
              type: 'integer',
              example: 20,
              description: 'Number of results per page'
            },
            totalPages: {
              type: 'integer',
              example: 345,
              description: 'Total number of pages'
            },
            hasNext: {
              type: 'boolean',
              example: true,
              description: 'offset + limit < total, computed from the served offset (meta.pagination_extras.offset), so it is exact for an offset that is not a page boundary'
            },
            hasPrev: {
              type: 'boolean',
              example: false,
              description: 'offset > 0 for the served offset'
            }
          },
          required: ['total', 'page', 'limit', 'totalPages', 'hasNext', 'hasPrev']
        },
        HealthMetrics: {
          type: 'object',
          properties: {
            uptime_ms: {
              type: 'integer',
              example: 86400000
            },
            uptime_human: {
              type: 'string',
              example: '1d 0h 0m'
            },
            requests: {
              type: 'object',
              properties: {
                total: {
                  type: 'integer',
                  example: 15420,
                  description: 'Every request since boot, including 429s, honeypot 404s and rejected bodies answered before any route'
                },
                by_status: {
                  type: 'object',
                  description: 'HTTP status -> count over the same requests',
                  additionalProperties: {
                    type: 'integer'
                  },
                  example: {
                    200: 15000,
                    404: 300,
                    500: 120
                  }
                },
                top_endpoints: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      endpoint: {
                        type: 'string',
                        example: 'GET /works'
                      },
                      count: {
                        type: 'integer',
                        example: 2140
                      }
                    }
                  }
                },
                performance: {
                  type: 'object',
                  properties: {
                    avg_response_time_ms: {
                      type: 'integer',
                      example: 63
                    },
                    p95_response_time_ms: {
                      type: 'integer',
                      example: 180
                    },
                    total_samples: {
                      type: 'integer',
                      example: 1000
                    }
                  },
                  required: ['avg_response_time_ms', 'p95_response_time_ms', 'total_samples']
                }
              },
              required: ['total', 'by_status', 'top_endpoints', 'performance']
            },
            errors: {
              type: 'object',
              properties: {
                total: {
                  type: 'integer',
                  example: 120,
                  description: '5xx responses since boot'
                },
                by_type: {
                  type: 'object',
                  description: 'Error constructor name -> count over server errors that reached the error handler; 4xx are left out',
                  additionalProperties: {
                    type: 'integer'
                  }
                },
                recent_count: {
                  type: 'integer',
                  example: 17,
                  description: 'Server errors in the recent ring buffer (max 50)'
                },
                error_rate: {
                  type: 'number',
                  format: 'float',
                  example: 0.78,
                  description: '5xx responses / all requests, in percent'
                }
              },
              required: ['total', 'by_type', 'recent_count', 'error_rate']
            },
            system: {
              type: 'object',
              properties: {
                memory: {
                  type: 'object',
                  additionalProperties: {
                    type: 'integer'
                  }
                },
                cpu_cores: {
                  type: 'integer',
                  example: 8
                },
                load_average: {
                  type: 'array',
                  items: {
                    type: 'number'
                  },
                  example: [0.42, 0.56, 0.61]
                },
                free_memory_mb: {
                  type: 'integer',
                  example: 6144
                },
                total_memory_mb: {
                  type: 'integer',
                  example: 16384
                }
              },
              required: ['memory', 'cpu_cores', 'load_average', 'free_memory_mb', 'total_memory_mb']
            }
          },
          required: ['uptime_ms', 'uptime_human', 'requests', 'errors', 'system']
        }
      },
      parameters: {
        limitParam: {
          name: 'limit',
          in: 'query',
          description: 'Number of items to return per page (works with both page and offset formats)',
          required: false,
          schema: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 10
          }
        },
        offsetParam: {
          name: 'offset',
          in: 'query',
          description: 'Number of items to skip, served as given (not rounded to a page boundary). Takes precedence over page; the response echoes it in meta.pagination_extras.offset.',
          required: false,
          schema: {
            type: 'integer',
            minimum: 0,
            default: 0
          },
          example: 20
        },
        pageParam: {
          name: 'page',
          in: 'query',
          description: 'Page number (1-based). Use with limit parameter for traditional pagination',
          required: false,
          schema: {
            type: 'integer',
            minimum: 1,
            default: 1
          },
          example: 2
        },
        autocorrectParam: {
          name: 'autocorrect',
          in: 'query',
          description: 'Full-text query revision (default on). When the literal query matches nothing, misspelled terms are corrected and, failing that, the conflicting q term is dropped; the response then serves the revised query and describes it in query_revision. false serves the literal query and only suggests the revision (query_revision.applied = false). Boolean-like (1/0/true/false); 400 otherwise.',
          required: false,
          schema: {
            type: 'string',
            enum: ['1', '0', 'true', 'false'],
            default: 'true'
          },
          example: 'false'
        }
      },
      responses: {
        HealthMetricsSuccess: {
          description: 'Detailed health metrics retrieved successfully',
          content: {
            'application/json': {
              schema: {
                allOf: [
                  { $ref: '#/components/schemas/SuccessEnvelope' },
                  {
                    type: 'object',
                    properties: {
                      data: { $ref: '#/components/schemas/HealthMetrics' }
                    }
                  }
                ]
              }
            }
          }
        },
        BadRequest: {
          description: 'Bad request - Invalid input parameters',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Invalid venue ID',
                code: 'VALIDATION_ERROR'
              }
            }
          }
        },
        NotFound: {
          description: 'Resource not found',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Resource not found',
                code: 'NOT_FOUND'
              }
            }
          }
        },
        InternalError: {
          description: 'Internal server error',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Internal server error',
                code: 'INTERNAL_ERROR'
              }
            }
          }
        },
        RateLimitExceeded: {
          description: 'Too many requests from this client IP in the current window (code RATE_LIMITED). The RateLimit-Limit, RateLimit-Remaining and RateLimit-Reset headers describe the window; a valid X-Access-Key lifts the limit.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Too many requests',
                code: 'RATE_LIMITED'
              }
            }
          }
        },
        RequestTimeout: {
          description: 'A database or search query exceeded its time budget, no database connection became free in time, or the request reached REQUEST_TIMEOUT_MS (code REQUEST_TIMEOUT); narrow the filters, request a shallower page or retry',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'The query exceeded its time budget; narrow the filters or request a shallower page',
                code: 'REQUEST_TIMEOUT'
              }
            }
          }
        },
        ServiceUnavailable: {
          description: 'Service unavailable - Required dependencies are unavailable',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Service dependencies are not available',
                code: 'INTERNAL_ERROR'
              }
            }
          }
        },
        Unauthorized: {
          description: 'Missing or invalid X-Access-Key on a gated endpoint.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Error'
              },
              example: {
                status: 'error',
                message: 'Invalid or missing access key',
                code: 'UNAUTHORIZED'
              }
            }
          }
        }
      }
    },
    security: [
      {},
      { XAccessKey: [] }
    ],
    tags: [
      { name: 'System', description: 'API root: service metadata, version, and endpoint catalogue.' },
      { name: 'Health', description: 'Liveness, readiness, and runtime metrics probes.' },
      { name: 'Security', description: 'Security headers, rate-limit stats, and IP management. Requires `x-access-key`.' },
      { name: 'Search', description: 'Full-text search across works, publications and persons served by Manticore Search, plus autocomplete and popular-terms helpers.' },
      { name: 'Works', description: 'Canonical academic works (articles, books, chapters, theses, conferences). Listings surface the latest matching publication per work.' },
      { name: 'Publications', description: 'Per-publication view over the `publications` + `works` + `venues` base tables, including DOI resolution and sibling navigation.' },
      { name: 'Persons', description: 'Researcher profiles: preferred name, identifiers, affiliations, publication history, collaborators. A person without a public profile is answered 404 and is never listed (see the API description).' },
      { name: 'Institutions', description: 'Institutional entities (universities, institutes, companies, government, NGOs) exposed at `/institutions`.' },
      { name: 'Venues', description: 'Journals, conferences, repositories, and book series. Backed by the `venues` base table with ranking and bibliometric surface.' },
      { name: 'Citations', description: 'Citation and reference relationships, per-work metrics, and citation-network traversal.' },
      { name: 'Collaborations', description: 'Co-authorship analysis, collaborator lookup, collaboration networks, and top-collaborator rankings.' },
      { name: 'Courses', description: 'Academic courses with instructors, bibliography, and subject coverage.' },
      { name: 'Instructors', description: 'Instructors with course history, bibliography usage, and subject expertise.' },
      { name: 'Bibliography', description: 'Course bibliographies and their usage analysis.' },
      { name: 'Subjects', description: 'Subject taxonomy and subject-linked listings (works, courses).' },
      { name: 'Signatures', description: 'Name signatures and author-identity linkage.' },
      { name: 'Metrics', description: 'Bibliometric analytics and aggregate metrics. Dashboard routes require `x-access-key`.' },
      { name: 'Dashboard', description: 'Real-time dashboards for search, performance, trends, and alerts. Requires `x-access-key`.' }
    ]
  },
  apis: [
    './src/routes/*.js',
    './src/app.js'
  ]
};

const specs = swaggerJsdoc(options);

const documentedSchemas = require('./openapi.schemas');
specs.components = specs.components || {};
specs.components.schemas = Object.assign({}, specs.components.schemas, documentedSchemas);

module.exports = specs;
