const cors = require('cors');
const { createLogThrottle } = require('./errorHandler');
const { DEFAULT_HEADER_NAMES } = require('./accessKey');

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:1211', 'http://localhost:3001', 'https://ethnos.app'];
const TEST_ALLOWED_ORIGINS = ['http://localhost:3000'];
const CORS_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
const CORS_ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'X-Requested-With', ...DEFAULT_HEADER_NAMES];
const CORS_MAX_AGE_SECONDS = 86400;

const warnDeniedOrigin = createLogThrottle();

const allowedOrigins = () => {
  if (process.env.CORS_ORIGINS) {
    return process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  }
  const isTest = (process.env.NODE_ENV || '').toLowerCase() === 'test';
  return isTest ? [...TEST_ALLOWED_ORIGINS, ...DEFAULT_ALLOWED_ORIGINS] : DEFAULT_ALLOWED_ORIGINS;
};

const corsPolicy = () => ({
  allowed_origins: allowedOrigins(),
  allowed_methods: CORS_METHODS,
  allowed_headers: CORS_ALLOWED_HEADERS,
  credentials: true
});

const corsMiddleware = cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins().includes(origin)) return callback(null, true);
    warnDeniedOrigin(origin, 'CORS origin not allowed', { origin });
    return callback(null, false);
  },
  methods: CORS_METHODS,
  allowedHeaders: CORS_ALLOWED_HEADERS,
  credentials: true,
  maxAge: CORS_MAX_AGE_SECONDS
});

module.exports = {
  corsMiddleware,
  corsPolicy
};
