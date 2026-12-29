const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { logger, createLogThrottle } = require('./errorHandler');
const { ERROR_CODES } = require('../utils/responseBuilder');
const { hasValidAccessKey } = require('./accessKey');

try { require('dotenv').config({ path: '/etc/node-backend.env', quiet: true }); } catch (_) {}

const parseIntSafe = (val, def) => {
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : def;
};

const windowMs = parseIntSafe(process.env.RATE_LIMIT_WINDOW_MS, 60000);
const maxGeneral = parseIntSafe(process.env.RATE_LIMIT_GENERAL, parseIntSafe(process.env.RATE_LIMIT_MAX_REQUESTS, 0) || 120);
const MAX_TRACKED_LIMITED_CLIENTS = 1000;
const HONEYPOT_PATHS = ['/admin', '/user', '/config', '/internal'];

const disableRateLimiting = (process.env.RATE_LIMIT_DISABLED || 'false').toLowerCase() === 'true';
const noopLimiter = (_req, _res, next) => next();

const FORWARDING_HEADERS = ['x-forwarded-for', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip', 'forwarded'];

const isLocalRequest = (req) => {
  for (const header of FORWARDING_HEADERS) {
    if (req.headers[header]) return false;
  }
  const ip = (req.socket && req.socket.remoteAddress)
    || (req.connection && req.connection.remoteAddress)
    || '';
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.replace('::ffff:', '');
    return mapped.startsWith('127.');
  }
  return ip.startsWith('127.');
};

const shouldSkipRateLimit = (req) => (
  disableRateLimiting
  || hasValidAccessKey(req)
  || isLocalRequest(req)
);

const limitedClients = new Map();
const warnHoneypot = createLogThrottle();

const pruneLimitedClients = () => {
  const now = Date.now();
  for (const [ip, entry] of limitedClients.entries()) {
    if (entry.resetAt <= now) limitedClients.delete(ip);
  }
};

const handler = (req, res) => {
  const remaining = (res.getHeader('RateLimit-Remaining') || '').toString();
  const limit = (res.getHeader('RateLimit-Limit') || '').toString();
  const reset = (res.getHeader('RateLimit-Reset') || '').toString();

  pruneLimitedClients();
  if (limitedClients.has(req.ip) || limitedClients.size < MAX_TRACKED_LIMITED_CLIENTS) {
    const resetAt = Date.now() + (parseIntSafe(reset, Math.ceil(windowMs / 1000)) * 1000);
    if (!limitedClients.has(req.ip)) {
      logger.warn('Rate limit exceeded', { ip: req.ip, path: req.path, limit });
    }
    limitedClients.set(req.ip, { since: limitedClients.get(req.ip)?.since || new Date().toISOString(), resetAt });
  }

  return res.fail('Too many requests', {
    statusCode: 429,
    code: ERROR_CODES.RATE_LIMIT,
    meta: { ip: req.ip, path: req.path, remaining, limit, reset }
  });
};

const generalLimiter = disableRateLimiting
  ? noopLimiter
  : rateLimit({
      windowMs,
      limit: maxGeneral,
      skip: shouldSkipRateLimit,
      standardHeaders: true,
      legacyHeaders: false,
      handler,
    });

const honeypotMiddleware = (req, res, next) => {
  if (!HONEYPOT_PATHS.some((path) => req.path.startsWith(path))) return next();
  warnHoneypot(req.ip, 'Honeypot triggered', {
    ip: req.ip,
    userAgent: req.get('User-Agent'),
    path: req.path
  });
  return res.fail('Not found', {
    statusCode: 404,
    code: ERROR_CODES.NOT_FOUND
  });
};

const getViolationStats = () => ({
  disabled: disableRateLimiting,
  windowMs,
  general: maxGeneral,
});

const getBlockedIPs = () => {
  pruneLimitedClients();
  return Array.from(limitedClients.entries()).map(([ip, entry]) => ({
    ip,
    limited_since: entry.since,
    resets_at: new Date(entry.resetAt).toISOString()
  }));
};

const unblockIP = async (ip) => {
  const wasLimited = limitedClients.delete(ip);
  if (!disableRateLimiting) {
    await generalLimiter.resetKey(ipKeyGenerator(ip));
  }
  return wasLimited;
};

module.exports = {
  generalLimiter,
  honeypotMiddleware,
  getViolationStats,
  getBlockedIPs,
  unblockIP,
};
