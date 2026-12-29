const express = require('express');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const yaml = require('yaml');
try { require('dotenv').config({ path: '/etc/node-backend.env', quiet: true }); } catch (_) {}

const { globalErrorHandler, notFoundHandler, logger } = require('./middleware/errorHandler');
const { responseFormatter } = require('./middleware/responseFormatter');
const { performanceMonitoring, errorMonitoring } = require('./middleware/monitoring');
const { corsMiddleware } = require('./middleware/cors');
const { generalLimiter, honeypotMiddleware } = require('./middleware/rateLimiting');
const { sanitizationMiddleware } = require('./middleware/sanitization');
const { requestTimeout } = require('./middleware/timeout');
const { redactUrl } = require('./utils/responseBuilder');
const { testConnection, sequelize, closePool } = require('./config/database');
const redis = require('./config/redis');
const manticore = require('./config/manticore');

const homepageStatsService = require('./services/homepageStats.service');

const app = express();

app.set('trust proxy', 'loopback');
app.set('query parser', false);

const querySearchString = (url) => {
  const start = url.indexOf('?');
  if (start === -1) return '';
  const end = url.indexOf('#', start);
  return url.slice(start + 1, end === -1 ? undefined : end);
};

app.use((req, res, next) => {
  Object.defineProperty(req, 'query', {
    value: Object.fromEntries(new URLSearchParams(querySearchString(req.url || '')).entries()),
    writable: true,
    configurable: true,
    enumerable: true
  });
  next();
});

app.use(performanceMonitoring);
app.use(responseFormatter);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "cdnjs.cloudflare.com"],
      styleSrc: ["'self'", "'unsafe-inline'", "fonts.googleapis.com"],
      fontSrc: ["'self'", "fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "*.gravatar.com"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null,
    },
  },

  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },

  frameguard: {
    action: 'deny'
  },

  noSniff: true,

  referrerPolicy: {
    policy: "strict-origin-when-cross-origin"
  },

  dnsPrefetchControl: {
    allow: false
  },

  ieNoOpen: true,

  permittedCrossDomainPolicies: false,

  hidePoweredBy: true
}));

app.use(corsMiddleware);

app.use(honeypotMiddleware);
app.use(generalLimiter);

app.use(compression());

morgan.token('url', (req) => redactUrl(req.originalUrl || req.url));

app.use(morgan('combined', {
  stream: {
    write: (message) => logger.info(message.trim())
  }
}));

app.use(express.json({ limit: '16kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));
app.use(sanitizationMiddleware);
app.use(requestTimeout());

/**
 * @swagger
 * /:
 *   get:
 *     summary: API root and service metadata
 *     description: Returns service metadata — name, version, environment, documentation links, live totals, and the catalogue of available endpoint groups. Public; no access key required.
 *     tags: [System]
 *     responses:
 *       200:
 *         description: Service metadata and live corpus totals
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/SystemRoot'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
app.get('/', (req, res) => {
  const homepageStats = homepageStatsService.getSnapshot();
  const totals = homepageStats?.totals || {};
  const formatNumber = (value) => {
    if (!Number.isFinite(value)) return null;
    return value.toLocaleString('en-US');
  };
  const totalWorksLabel = formatNumber(totals.total_works);
  const totalResearchersLabel = formatNumber(totals.total_researchers);
  const totalOrganizationsLabel = formatNumber(totals.total_organizations);
  const totalPublicationsLabel = formatNumber(totals.total_publications);
  const totalVenuesLabel = formatNumber(totals.total_venues);
  const totalCoursesLabel = formatNumber(totals.total_courses);

  res.success({
    name: 'Ethnos.app Academic Bibliography API',
    version: '2.0.0',
    description: totalWorksLabel && totalPublicationsLabel && totalResearchersLabel
      ? `Public RESTful API for academic bibliographic research with ${totalWorksLabel} works, ${totalPublicationsLabel} publications, ${totalResearchersLabel} researchers`
      : 'Public RESTful API for academic bibliographic research',
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
    documentation: {
      swagger_ui: '/docs',
      openapi_spec: '/docs.json'
    },
    system_status: {
      database: totalWorksLabel && totalPublicationsLabel ? `${totalWorksLabel} works, ${totalPublicationsLabel} publications` : 'Database connected',
      search_engine: 'Manticore Search (SphinxQL) full-text for works and persons, including the works venue filter; MariaDB FULLTEXT for organizations (ft_organizations_name) and the /publications venue filter (ft_venues_search)',
      cache: 'Redis; per-endpoint TTLs from 1 minute to 48 hours',
      rate_limiting: 'Public requests limited to 120/min per IP; a valid X-Access-Key removes the limit',
      authentication: 'No key required for data and metrics endpoints; X-Access-Key still gates /dashboard, /security/* and the internal health probes (/health/readiness, /health/metrics)'
    },
    main_categories: {
      search_discovery: {
        description: 'Search across works, persons, and publications backed by Manticore Search (SphinxQL) full-text for works and persons; MariaDB FULLTEXT for organizations and the /publications venue filter',
        endpoints: ['/search/works', '/search/persons', '/search/advanced', '/search/autocomplete', '/search/global']
      },
      academic_works: {
        description: 'Publications and citations analysis',
        endpoints: ['/works', '/works/{id}', '/works/{id}/citations', '/works/{id}/references']
      },
      researchers_authors: {
        description: 'Researcher profiles and collaboration networks',
        endpoints: ['/persons', '/persons/{id}', '/persons/{id}/collaborators', '/persons/{id}/works']
      },
      institutions: {
        description: 'Academic institutions, publishers and funders',
        endpoints: ['/institutions', '/institutions/{id}', '/institutions/{id}/works', '/institutions/{id}/funded-works']
      },
      academic_venues: {
        description: 'Journals, conferences, and publication venues',
        endpoints: ['/venues', '/venues/{id}', '/venues/search', '/venues/statistics']
      },
      courses_teaching: {
        description: 'Academic courses and instructor profiles',
        endpoints: ['/courses', '/courses/{id}', '/instructors', '/instructors/{id}/statistics']
      },
      bibliography_analysis: {
        description: 'Academic bibliography and reading analysis',
        endpoints: ['/bibliographies', '/bibliographies/analyses']
      },
      metrics_analytics: {
        description: 'Research metrics and institutional analytics',
        endpoints: ['/metrics/venues', '/metrics/institutions', '/metrics/persons', '/metrics/collaborations', '/dashboard/overview']
      }
    },
    data_statistics: {
      total_works: totalWorksLabel,
      total_publications: totalPublicationsLabel,
      total_researchers: totalResearchersLabel,
      total_organizations: totalOrganizationsLabel,
      total_venues: totalVenuesLabel,
      total_courses: totalCoursesLabel,
      collected_at: homepageStats?.collected_at || null
    },
    technical_features: {
      search_performance: 'Manticore Search (SphinxQL) full-text for works and persons; MariaDB FULLTEXT for organizations (ft_organizations_name) and the /publications venue filter (ft_venues_search)',
      authentication: 'Open access: data and metrics endpoints need no key. An optional X-Access-Key (header: x-access-key | x-internal-key | x-api-key) lifts the rate limit and unlocks /dashboard, /security/* and the internal health probes (/health/readiness, /health/metrics).',
      rate_limits: 'Unauthenticated requests: 120/min per IP. No limit when a valid X-Access-Key is supplied.',
      response_format: 'JSON with pagination {page, limit, total, totalPages, hasNext, hasPrev}',
      cache_ttl: 'per endpoint, 1 minute to 48 hours',
      security: 'Parameterized SQL, whitelisted full-text input, CSP and nosniff headers, per-IP rate limiting'
    },
    quick_examples: {
      search_works: 'GET /search/works?q=machine+learning&limit=10',
      get_work_details: 'GET /works/22519667',
      search_authors: 'GET /persons?search=silva&limit=5',
      venue_metrics: 'GET /venues/statistics',
      system_health: 'GET /health/liveness'
    },
    support: {
      license: 'MIT License',
      website: 'https://ethnos.app',
      technical_contact: 'Bruno Cesar Cunha Cruz - PPGAS/MN/UFRJ'
    }
  });
});

const healthRoutes = require('./routes/health');
const securityRoutes = require('./routes/security');
const worksRoutes = require('./routes/works');
const personsRoutes = require('./routes/persons');
const organizationsRoutes = require('./routes/organizations');
const venuesRoutes = require('./routes/venues');
const searchRoutes = require('./routes/search');
const metricsRoutes = require('./routes/metrics');
const citationsRoutes = require('./routes/citations');
const collaborationsRoutes = require('./routes/collaborations');
const signaturesRoutes = require('./routes/signatures');
const dashboardRoutes = require('./routes/dashboard');
const subjectsRoutes = require('./routes/subjects');

const coursesRoutes = require('./routes/courses');
const instructorsRoutes = require('./routes/instructors');
const bibliographyRoutes = require('./routes/bibliography');
const publicationsRoutes = require('./routes/publications');

const swaggerUi = require('swagger-ui-express');
const swaggerSpecs = require('../config/swagger.config');

app.get('/docs.json', (req, res) => {
  res.set({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.json({ __skipEnvelope: true, payload: swaggerSpecs });
});

const swaggerOptions = {
  explorer: true,
  customCss: '.swagger-ui .topbar { display: none }',
  customSiteTitle: "ethnos.app API - Documentation",
  swaggerOptions: {
    url: `/docs.json?v=${Date.now()}`,
    validatorUrl: null,
  }
};

app.use('/docs', (req, res, next) => {
  res.set({
    'Cache-Control': 'no-cache, no-store, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store'
  });
  next();
});

app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpecs, swaggerOptions));

let swaggerYaml = null;

app.get(['/docs.yaml', '/openapi.yaml', '/openapi.yml'], (req, res) => {
  swaggerYaml = swaggerYaml || yaml.stringify(swaggerSpecs);
  res.set({
    'Content-Type': 'application/yaml',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.send(swaggerYaml);
});

app.use('/health', healthRoutes);

app.use('/security', securityRoutes);

app.use('/search', searchRoutes);
app.use('/publications', publicationsRoutes);
app.use('/works', worksRoutes);
app.use('/persons', personsRoutes);
app.use('/institutions', organizationsRoutes);
app.use('/venues', venuesRoutes);
app.use('/metrics', metricsRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/', citationsRoutes);
app.use('/', collaborationsRoutes);
app.use('/signatures', signaturesRoutes);
app.use('/subjects', subjectsRoutes);

app.use('/courses', coursesRoutes);
app.use('/instructors', instructorsRoutes);
app.use('/bibliographies', bibliographyRoutes);

const publicationsController = require('./controllers/publications.controller');

/**
 * @swagger
 * /{doi}:
 *   get:
 *     summary: Resolve a publication by DOI
 *     description: |
 *       Look up a publication by its DOI. Accepts multiple URL formats:
 *       - `/{doi}` (e.g. `/10.4324/9781003371694`)
 *       - `/doi.org/{doi}` (e.g. `/doi.org/10.4324/9781003371694`)
 *       - `/https://doi.org/{doi}` (e.g. `/https://doi.org/10.4324/9781003371694`)
 *
 *       Resolves to the exact publication that owns the DOI (lookup on the
 *       unique `publications.doi`; prefixes stripped, case ignored) and returns the same payload as `GET /publications/{id}`,
 *       including its `type`, the parent `work` block, `siblings`,
 *       `review_relations`, `citations` and `references`. The `https://` form
 *       needs its double slash intact; `/https:/doi.org/...` is a 404.
 *     tags: [Publications]
 *     parameters:
 *       - in: path
 *         name: doi
 *         required: true
 *         schema:
 *           type: string
 *         description: DOI identifier (with or without doi.org prefix); slashes need no encoding
 *         example: 10.4324/9781003371694
 *       - in: query
 *         name: include_citations
 *         schema:
 *           type: boolean
 *           default: true
 *         description: "`false`, `0` or `no` set `data.citations` to null (the key stays). Independent of `include_references`."
 *       - in: query
 *         name: include_references
 *         schema:
 *           type: boolean
 *           default: true
 *         description: "`false`, `0` or `no` set `data.references` to null (the key stays). Independent of `include_citations`."
 *     responses:
 *       200:
 *         description: Publication resolved from the DOI, with the parent work embedded
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessEnvelope'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       $ref: '#/components/schemas/PublicationDetail'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       429:
 *         $ref: '#/components/responses/RateLimitExceeded'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         $ref: '#/components/responses/RequestTimeout'
 */
app.get(/^\/((?:https?:\/\/)?doi\.org\/)?(\d{2}\..+)$/, (req, res, next) => {
  req.params.doi = req.params[1];
  next();
}, publicationsController.getPublicationByDoi);

app.use(notFoundHandler);

app.use(errorMonitoring);
app.use(globalErrorHandler);

const PORT = parseInt(process.env.PORT, 10) || ((process.env.NODE_ENV || '').toLowerCase() === 'test' ? 3000 : 1201);
const BIND_HOST = process.env.API_BIND_HOST || '127.0.0.1';
const SHUTDOWN_STEP_MS = 3000;
const SHUTDOWN_FORCE_EXIT_MS = 10000;

let server = null;
let shuttingDown = false;

const startServer = async () => {
  try {
    const dbConnected = await testConnection();
    const redisConnected = await redis.testRedisConnection();

    if (!dbConnected) {
      logger.warn('Database connection failed - some features may not work');
    }

    if (!redisConnected) {
      logger.warn('Redis connection failed - caching falls back to memory');
    }

    homepageStatsService.start();

    server = app.listen(PORT, BIND_HOST, () => {
      logger.info(`Server running on ${BIND_HOST}:${PORT} (public entry point is nginx)`);
      logger.info(`API Bibliografica ${process.env.NODE_ENV || 'development'} mode`);
      logger.info(`Health check: http://${BIND_HOST}:${PORT}/health/liveness`);
      logger.info('Search engine: Manticore Search (SphinxQL) for works and persons; MariaDB FULLTEXT for organizations and the /publications venue filter');
    });

    server.on('error', (error) => {
      if (error.syscall !== 'listen') throw error;

      switch (error.code) {
        case 'EACCES':
          logger.error(`Port ${PORT} requires elevated privileges`);
          process.exit(1);
          break;
        case 'EADDRINUSE':
          logger.error(`Port ${PORT} is already in use`);
          process.exit(1);
          break;
        default:
          logger.error('Server error', { error: error.stack || String(error) });
          throw error;
      }
    });
  } catch (error) {
    logger.error('Failed to start server', { error: error.stack || String(error) });
    process.exit(1);
  }
};

const runShutdownStep = async (step, task) => {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, SHUTDOWN_STEP_MS, 'timeout');
  });
  try {
    const outcome = await Promise.race([Promise.resolve().then(task).then(() => 'closed'), timeout]);
    if (outcome === 'timeout') {
      logger.warn('Shutdown step timed out', { step, timeout_ms: SHUTDOWN_STEP_MS });
    }
    return outcome === 'closed';
  } catch (error) {
    logger.warn('Shutdown step failed', { step, error: error.message });
    return false;
  } finally {
    clearTimeout(timer);
  }
};

const closeHttpServer = () => new Promise((resolve, reject) => {
  server.close((error) => (error ? reject(error) : resolve()));
  server.closeIdleConnections();
});

const gracefulShutdown = async (signal) => {
  if (shuttingDown) {
    logger.info(`Received ${signal}; shutdown already in progress`);
    return;
  }
  shuttingDown = true;
  logger.info(`Received ${signal}. Starting graceful shutdown...`);

  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown did not finish in time; forcing exit');
    process.exit(1);
  }, SHUTDOWN_FORCE_EXIT_MS);
  forceExit.unref();

  homepageStatsService.stop();

  if (server && server.listening) {
    const closed = await runShutdownStep('http', closeHttpServer);
    if (!closed) server.closeAllConnections();
  }

  await Promise.all([
    runShutdownStep('sequelize', () => sequelize.close()),
    runShutdownStep('mysql2', closePool),
    runShutdownStep('manticore', () => manticore.close()),
    runShutdownStep('redis', () => redis.quit())
  ]);

  logger.info('Graceful shutdown completed');
  process.exit(0);
};

const registerProcessHandlers = () => {
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', { error: error?.stack || String(error) });
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { error: reason?.stack || String(reason) });
    process.exit(1);
  });

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGQUIT', () => gracefulShutdown('SIGQUIT'));
};

if (require.main === module) {
  registerProcessHandlers();
  startServer();
}

module.exports = app;
