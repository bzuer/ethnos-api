process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'silent';
process.env.INTERNAL_ACCESS_KEY = process.env.INTERNAL_ACCESS_KEY || 'test-internal-key';

const { before, after } = require('node:test');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Transport = require('winston-transport');
const yaml = require('yaml');
const { validationResult } = require('express-validator');

const { createMockReq, createMockRes, withResponseFormatter } = require('../helpers/mock-express');
const { stubMethod } = require('../helpers/stubs');

const app = require('../../src/app');
const swaggerSpecs = require('../../config/swagger.config');
const { createPagination } = require('../../src/utils/pagination');
const { ERROR_CODES, sanitizePagination } = require('../../src/utils/responseBuilder');
const { commonValidations } = require('../../src/middleware/validation');
const { requestTimeout } = require('../../src/middleware/timeout');
const { getMetrics, errorMonitoring } = require('../../src/middleware/monitoring');
const { getViolationStats, unblockIP } = require('../../src/middleware/rateLimiting');
const { logger, createLogThrottle, globalErrorHandler, AppError } = require('../../src/middleware/errorHandler');
const { HomepageStatsService } = require('../../src/services/homepageStats.service');
const cacheService = require('../../src/services/cache.service');
const { DEFAULT_MS, REQUEST_TIMEOUT_MS } = require('../../src/utils/db');
const { config: sequelizeConfig } = require('../../src/config/database');

const SRC = path.resolve(__dirname, '../../src');
const MESSAGE = Symbol.for('message');

let server;
let port;

const listen = (target) => new Promise((resolve) => {
  const instance = target.listen(0, '127.0.0.1', () => resolve(instance));
});

const request = ({ method = 'GET', path: target, headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: target, headers }, (res) => {
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { raw += chunk; });
    res.on('end', () => {
      let json = null;
      try { json = JSON.parse(raw); } catch (_) {}
      resolve({ status: res.statusCode, headers: res.headers, raw, json });
    });
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

const rawRequest = (requestLine) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => {
    socket.write(`${requestLine}\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  });
  let raw = '';
  socket.on('data', (chunk) => { raw += chunk; });
  socket.on('end', () => {
    const [head, ...rest] = raw.split('\r\n\r\n');
    resolve({ status: parseInt(head.split(' ')[1], 10), body: rest.join('\r\n\r\n') });
  });
});

const captureLogs = (level = 'debug') => {
  const lines = [];
  class Capture extends Transport {
    log(info, callback) {
      lines.push(info[MESSAGE]);
      callback();
    }
  }
  const transport = new Capture();
  const previous = { level: logger.level, silent: logger.silent };
  logger.add(transport);
  logger.level = level;
  logger.silent = false;
  return {
    lines,
    stop() {
      logger.remove(transport);
      logger.level = previous.level;
      logger.silent = previous.silent;
    }
  };
};

const withNodeEnv = async (value, task) => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  try {
    return await task();
  } finally {
    process.env.NODE_ENV = previous;
  }
};

const freshModule = (relativePath, env) => {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    process.env[key] = env[key];
  }
  const resolved = [...new Set([require.resolve(path.join(SRC, 'utils/db')), require.resolve(path.join(SRC, relativePath))])];
  const cached = resolved.map((file) => require.cache[file]);
  resolved.forEach((file) => { delete require.cache[file]; });
  try {
    return require(path.join(SRC, relativePath));
  } finally {
    resolved.forEach((file, index) => {
      if (cached[index]) require.cache[file] = cached[index];
      else delete require.cache[file];
    });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const fakeTcpServer = async (onData = () => {}) => {
  const sockets = new Set();
  const instance = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', (chunk) => onData(socket, chunk.toString()));
  });
  await listen(instance);
  return {
    port: instance.address().port,
    connections: () => sockets.size,
    close: () => new Promise((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      instance.close(() => resolve());
    })
  };
};

before(async () => {
  server = await listen(http.createServer(app));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('Request parsing and envelopes', () => {
  test('a malformed URL never reaches a 500 and the query is always published', async () => {
    const malformed = await rawRequest('GET //[?x=1 HTTP/1.1');
    expect(malformed.status).toBe(404);
    expect(JSON.parse(malformed.body).code).toBe('NOT_FOUND');

    const badPercent = await request({
      path: '/dashboard/performance?hours=%E0%A4%A',
      headers: { 'x-access-key': process.env.INTERNAL_ACCESS_KEY }
    });
    expect(badPercent.status).toBe(400);
    expect(badPercent.json.errors[0].path).toBe('hours');
  });

  test('an access key in the query string is never echoed back', async () => {
    const notFound = await request({ path: '/nope?access_key=S3CRET&q=1' });
    expect(notFound.raw).not.toContain('S3CRET');
    const unauthorized = await request({ path: '/dashboard/overview?api_key=S3CRET' });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.json.code).toBe('UNAUTHORIZED');
    expect(unauthorized.json.meta.request.path).toBe('/dashboard/overview?api_key=REDACTED');
  });

  test('CSP neither upgrades plain-HTTP docs requests nor contradicts X-Frame-Options', async () => {
    const res = await request({ path: '/health/liveness' });
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  test('/docs.yaml is the live specification, not a generated file', async () => {
    const res = await request({ path: '/docs.yaml' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/yaml');
    const parsed = yaml.parse(res.raw);
    expect(Object.keys(parsed.paths).length).toBe(Object.keys(swaggerSpecs.paths).length);
  });
});

describe('Pagination flags follow the served offset', () => {
  test('createPagination and the envelope agree off a page boundary', async () => {
    expect(createPagination(undefined, 10, 1349, 1339)).toMatchObject({ page: 134, hasNext: false, hasPrev: true, offset: 1339 });
    expect(createPagination(1, 10, 1349, 1)).toMatchObject({ page: 1, hasNext: true, hasPrev: true });
    expect(createPagination(135, 10, 1349)).toMatchObject({ hasNext: false, hasPrev: true, offset: 1340 });
    expect(createPagination(1, 10, 0)).toMatchObject({ hasNext: false, hasPrev: false });

    const last = createMockReq({ path: '/venues/1012121/works?limit=10&offset=1339', query: { limit: '10', offset: '1339' } });
    const lastRes = withResponseFormatter(last, createMockRes());
    lastRes.success([], { pagination: createPagination(134, 10, 1349) });
    expect(lastRes.body.pagination).toMatchObject({ hasNext: false, hasPrev: true });
    expect(lastRes.body.meta.pagination_extras.offset).toBe(1339);

    const second = createMockReq({ path: '/venues/1012121/works?offset=1', query: { offset: '1' } });
    const secondRes = withResponseFormatter(second, createMockRes());
    secondRes.success([], { pagination: createPagination(1, 10, 1349) });
    expect(secondRes.body.pagination).toMatchObject({ page: 1, hasNext: true, hasPrev: true });

    expect(sanitizePagination({ page: 2, limit: 10, total: 25, offset: 15 }).sanitized).toMatchObject({ hasNext: false, hasPrev: true });
  });

  test('page has no upper bound; limit keeps 1..100', async () => {
    const run = async (query) => {
      const req = createMockReq({ query });
      await Promise.all(commonValidations.pagination.map((chain) => chain.run(req)));
      return validationResult(req);
    };
    expect((await run({ page: '1001' })).isEmpty()).toBe(true);
    expect((await run({ page: '0' })).isEmpty()).toBe(false);
    expect((await run({ limit: '101' })).isEmpty()).toBe(false);
  });
});

describe('Error codes, masking and budgets', () => {
  const formatted = () => {
    const req = createMockReq({ path: '/security/audit' });
    return withResponseFormatter(req, createMockRes());
  };

  test('res.error emits only known codes and masks 5xx outside development', async () => {
    const clientError = formatted();
    clientError.error(Object.assign(new Error('bad input'), { statusCode: 400, code: 'NOT_A_CODE' }));
    expect(clientError.statusCode).toBe(400);
    expect(clientError.body.code).toBe('VALIDATION_ERROR');

    const masked = formatted();
    masked.error(new Error('boom'), { code: ERROR_CODES.SECURITY_AUDIT_FAILED });
    expect(masked.body).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' });

    await withNodeEnv('development', () => {
      const exposed = formatted();
      exposed.error(new Error('boom'), { code: ERROR_CODES.SECURITY_AUDIT_FAILED });
      expect(exposed.body).toMatchObject({ code: 'SECURITY_AUDIT_FAILED', message: 'boom' });
      const unknown = formatted();
      unknown.error(new Error('boom'), { code: 'UNBLOCK_ERROR' });
      expect(unknown.body.code).toBe('INTERNAL_ERROR');
    });
  });

  test('a pool that cannot hand out a connection in time is a 503 REQUEST_TIMEOUT on both paths', async () => {
    for (const error of [
      Object.assign(new Error('acquire'), { name: 'SequelizeConnectionAcquireTimeoutError' }),
      Object.assign(new Error('queue'), { code: 'POOL_QUEUE_FULL' })
    ]) {
      const viaController = formatted();
      viaController.error(error);
      expect(viaController.statusCode).toBe(503);
      expect(viaController.body).toMatchObject({ code: 'REQUEST_TIMEOUT', message: 'The database is busy; retry shortly' });

      const req = createMockReq({ path: '/works' });
      req.ip = '127.0.0.1';
      const viaHandler = withResponseFormatter(req, createMockRes());
      globalErrorHandler(error, req, viaHandler, () => {});
      expect(viaHandler.statusCode).toBe(503);
      expect(viaHandler.body.code).toBe('REQUEST_TIMEOUT');
    }
    expect(sequelizeConfig.pool.acquire).toBe(DEFAULT_MS);
  });

  test('the mysql2 pool gives up at the statement budget and bounds its queue', async () => {
    const blackhole = await fakeTcpServer();
    const database = freshModule('config/database', {
      REQUEST_TIMEOUT_MS: '1500',
      DB_HOST: '127.0.0.1',
      DB_PORT: String(blackhole.port)
    });
    try {
      const started = Date.now();
      const outcomes = await Promise.allSettled(Array.from({ length: 106 }, () => database.pool.query('SELECT 1')));
      const codes = outcomes.map((outcome) => outcome.reason?.code);
      expect(codes.filter((code) => code === 'POOL_QUEUE_FULL').length).toBe(1);
      expect(codes.filter((code) => code === 'POOL_ACQUIRE_TIMEOUT').length).toBe(105);
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      await blackhole.close();
      await database.closePool();
    }
  });

  test('timing values parse strictly and the request ceiling stays above the query budget', () => {
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(DEFAULT_MS);
    const typo = freshModule('utils/db', { REQUEST_TIMEOUT_MS: '5s' });
    expect(typo.REQUEST_TIMEOUT_MS).toBe(5000);
    const tight = freshModule('utils/db', { REQUEST_TIMEOUT_MS: '800' });
    expect(tight.REQUEST_TIMEOUT_MS).toBeGreaterThan(tight.DEFAULT_MS);
  });

  test('the request timeout answers 503 REQUEST_TIMEOUT through the envelope', async () => {
    const req = createMockReq({ path: '/slow' });
    const res = withResponseFormatter(req, createMockRes());
    res.on = () => {};
    requestTimeout(20)(req, res, () => {});
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('REQUEST_TIMEOUT');
    expect(res.body.meta.request.path).toBe('/slow');
  });
});

describe('Telemetry and rate limiting', () => {
  test('429s, honeypot 404s and body errors are counted; client errors stay out of errors.by_type', async () => {
    const before = getMetrics();
    const count = (metrics, status) => metrics.requests.by_status[status] || 0;
    const honeypot = await request({ path: '/admin' });
    expect(honeypot.status).toBe(404);
    const badBody = await request({
      method: 'POST',
      path: '/security/unblock/192.0.2.1',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken"'
    });
    expect(badBody.status).toBe(400);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = getMetrics();
    expect(count(after, 404)).toBe(count(before, 404) + 1);
    expect(count(after, 400)).toBe(count(before, 400) + 1);
    expect(after.errors.by_type).toEqual(before.errors.by_type);

    const req = createMockReq({ path: '/x' });
    errorMonitoring(new AppError('missing', 404), req, {}, () => {});
    errorMonitoring(new Error('crash'), req, {}, () => {});
    expect(getMetrics().errors.by_type.Error).toBe((before.errors.by_type.Error || 0) + 1);
    expect(getMetrics().errors.by_type.AppError).toBe(before.errors.by_type.AppError);
  });

  test('the 429 body is the documented RateLimitExceeded response', async (t) => {
    const stats = getViolationStats();
    if (stats.disabled) return t.skip('rate limiting disabled by configuration');
    expect('slowDown' in stats).toBe(false);
    const client = '203.0.113.77';
    let limited = null;
    try {
      for (let i = 0; i <= stats.general && !limited; i += 1) {
        const res = await request({ path: '/health/liveness', headers: { 'X-Forwarded-For': client } });
        if (res.status === 429) limited = res;
      }
    } finally {
      await unblockIP(client);
    }
    const documented = swaggerSpecs.components.responses.RateLimitExceeded.content['application/json'].example;
    expect(limited.json.code).toBe(documented.code);
    expect(limited.json.message).toBe(documented.message);
    expect(getMetrics().requests.by_status[429] >= 1).toBe(true);
  });
});

describe('Redis is bounded on every request path', () => {
  const freshRedis = (redisPort) => freshModule('config/redis', {
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(redisPort),
    REDIS_PASSWORD: ''
  });

  test('a connect that stalls costs one bounded attempt and starts the cooldown', async () => {
    const stalled = await fakeTcpServer();
    const redis = freshRedis(stalled.port);
    try {
      await withNodeEnv('development', async () => {
        const started = Date.now();
        expect(await redis.execute((client) => client.get('k'))).toEqual({ available: false });
        expect(Date.now() - started).toBeLessThan(1000);
        expect(await redis.execute((client) => client.get('k'))).toEqual({ available: false });
        expect(stalled.connections()).toBe(1);
      });
    } finally {
      await redis.quit();
      await stalled.close();
    }
  });

  test('a command that stalls is cut short and the client is discarded', async () => {
    const answering = await fakeTcpServer((socket, text) => {
      for (const [, command] of text.matchAll(/\*\d+\r\n\$\d+\r\n([A-Za-z_]+)\r\n/g)) {
        if (command.toUpperCase() !== 'GET') socket.write('+OK\r\n');
      }
    });
    const redis = freshRedis(answering.port);
    try {
      await withNodeEnv('development', async () => {
        const started = Date.now();
        let failure = null;
        await redis.execute((client) => client.get('k')).catch((error) => { failure = error; });
        expect(failure.name).toBe('RedisTimeoutError');
        expect(Date.now() - started).toBeLessThan(1000);
        expect(redis.connected).toBe(false);
        expect(await redis.execute((client) => client.get('k'))).toEqual({ available: false });
        expect(answering.connections()).toBe(1);
      });
    } finally {
      await redis.quit();
      await answering.close();
    }
  });

  test('the cache falls back to memory when Redis is unavailable', async () => {
    expect(await cacheService.set('infra:test:key', { ok: true }, 60)).toBe(true);
    expect(await cacheService.get('infra:test:key')).toEqual({ ok: true });
  });
});

describe('Logging', () => {
  test('redaction keeps cache keys and ORCIDs and hides real secrets', () => {
    const capture = captureLogs();
    try {
      logger.warn('Cache get error', {
        key: 'works:list:v11:abc',
        orcid: '0000-0001-8652-2333',
        'x-access-key': 'S3CRET-HEADER',
        url: '/works?access_key=S3CRET-QUERY&q=ritual',
        password: 'S3CRET-PASSWORD'
      });
    } finally {
      capture.stop();
    }
    const line = capture.lines.join('\n');
    expect(line).toContain('works:list:v11:abc');
    expect(line).toContain('0000-0001-8652-2333');
    expect(line).toContain('q=ritual');
    expect(line).not.toContain('S3CRET');
  });

  test('a throttled warning is written once per key and window, with the suppressed count', async () => {
    const capture = captureLogs();
    try {
      const warn = createLogThrottle({ windowMs: 30 });
      expect(warn('198.51.100.1', 'Honeypot triggered', { ip: '198.51.100.1' })).toBe(true);
      expect(warn('198.51.100.1', 'Honeypot triggered', { ip: '198.51.100.1' })).toBe(false);
      expect(warn('198.51.100.2', 'Honeypot triggered', { ip: '198.51.100.2' })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(warn('198.51.100.1', 'Honeypot triggered', { ip: '198.51.100.1' })).toBe(true);
    } finally {
      capture.stop();
    }
    expect(capture.lines.length).toBe(3);
    expect(/"suppressed_since_last":\s*1/.test(capture.lines[2])).toBe(true);
  });
});

describe('Lifecycle', () => {
  test('stopping the root stats leaves the remaining tables uncounted', async () => {
    stubMethod(cacheService, 'set', async () => true);
    const service = new HomepageStatsService();
    const counted = [];
    service.countTable = async (table) => {
      counted.push(table);
      service.stop();
      return 1;
    };
    const outcome = await service.refresh();
    expect(counted).toEqual(['works']);
    expect(outcome.complete).toBe(false);
  });

  test('SIGTERM and a second signal shut down cleanly with exit code 0', async () => {
    const probe = await listen(net.createServer());
    const childPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(process.execPath, [path.join(SRC, 'app.js')], {
      cwd: path.resolve(__dirname, '../..'),
      env: {
        ...process.env,
        PORT: String(childPort),
        API_BIND_HOST: '127.0.0.1',
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        REDIS_DISABLED: 'true',
        DB_HOST: '127.0.0.1',
        DB_PORT: '1',
        MANTICORE_PORT: '1'
      },
      stdio: 'ignore'
    });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    const alive = () => new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: childPort, path: '/health/liveness' }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }).on('error', () => resolve(false));
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(await alive())) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill('SIGTERM');
    child.kill('SIGINT');
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
