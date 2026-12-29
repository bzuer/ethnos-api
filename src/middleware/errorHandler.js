const path = require('path');
const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const { buildErrorResponse, ERROR_CODES, redactUrl, resolveErrorCode } = require('../utils/responseBuilder');
const { isStatementTimeout } = require('../utils/db');

const escapeRegExp = (str) => str.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const NORMALIZED_ROOTS = Array.from(new Set([
  PROJECT_ROOT,
  PROJECT_ROOT.replace(/\\/g, '/'),
  PROJECT_ROOT.replace(/\\/g, '/').replace(/^\//, ''),
  PROJECT_ROOT.replace(/^\//, '')
])).filter(Boolean);

const sanitizePathString = (value) => {
  if (typeof value !== 'string') {
    return value;
  }

  return NORMALIZED_ROOTS.reduce((acc, root) => {
    const normalized = root.replace(/\\/g, '/');
    if (!normalized) {
      return acc;
    }

    const variants = [normalized, normalized.replace(/^\//, ''), normalized.replace(/\//g, path.sep)];

    return variants.reduce((innerAcc, variant) => {
      if (!variant) {
        return innerAcc;
      }

      const pattern = new RegExp(escapeRegExp(variant), 'gi');
      return innerAcc.replace(pattern, '[APP_ROOT]');
    }, acc);
  }, value);
};

const sanitizePaths = (input) => {
  if (!input) {
    return input;
  }

  if (typeof input === 'string') {
    return sanitizePathString(input);
  }

  if (Array.isArray(input)) {
    return input.map(sanitizePaths);
  }

  if (input instanceof Error) {
    return {
      message: sanitizePaths(input.message),
      stack: sanitizePaths(input.stack),
      code: input.code,
      name: input.name,
    };
  }

  if (typeof input === 'object') {
    return Object.entries(input).reduce((acc, [key, value]) => {
      acc[key] = sanitizePaths(value);
      return acc;
    }, {});
  }

  return input;
};

const SENSITIVE_PATTERNS = [
  /\b(?:password|passwd|secret|token|authorization|access[_-]?key|api[_-]?key|internal[_-]?key)\b\s*[:=]\s*[^\s,}&"']+/gi,
  /\bbearer\s+[a-zA-Z0-9.\-_]+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

const SENSITIVE_LOG_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'cookie',
  'x-access-key',
  'x-internal-key',
  'x-api-key',
  'access_key',
  'accesskey',
  'api_key',
  'apikey',
]);

const sanitizeLogData = (obj) => {
  if (typeof obj !== 'object' || obj === null) {
    if (typeof obj === 'string') {
      return maskSensitiveString(obj);
    }
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map(sanitizeLogData);
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_LOG_KEYS.has(key.toLowerCase())) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = sanitizeLogData(value);
    }
  }

  return sanitized;
};

const maskSensitiveString = (str) => {
  let masked = str;
  for (const pattern of SENSITIVE_PATTERNS) {
    masked = masked.replace(pattern, (match) => {
      const parts = match.split(/[:=]/);
      if (parts.length > 1) {
        return `${parts[0].trimEnd()}:***`;
      }
      return '***';
    });
  }
  return masked;
};

const productionFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const sanitizedMeta = sanitizeLogData(meta);

    if (sanitizedMeta.stack && process.env.NODE_ENV === 'production') {
      const stackLines = sanitizedMeta.stack.split('\n');
      sanitizedMeta.stack = stackLines.slice(0, 3).join('\n') + '\n... [truncated for security]';
    }

    const metaString = Object.keys(sanitizedMeta).length ? JSON.stringify(sanitizedMeta) : '';
    return `${timestamp} [${level}]: ${sanitizeLogData(message)} ${metaString}`;
  })
);

const developmentFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.colorize(),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const sanitizedMeta = sanitizeLogData(meta);
    const metaString = Object.keys(sanitizedMeta).length ? JSON.stringify(sanitizedMeta, null, 2) : '';
    return `${timestamp} [${level}]: ${sanitizeLogData(message)}\n${metaString}`;
  })
);

const configuredLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
const buildFileTransports = () => [
  new DailyRotateFile({
    filename: 'logs/error-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    level: 'error',
    maxSize: '20m',
    maxFiles: '14d',
    zippedArchive: true
  }),
  new DailyRotateFile({
    filename: 'logs/combined-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    maxSize: '20m',
    maxFiles: '7d',
    zippedArchive: true
  }),
  new DailyRotateFile({
    filename: 'logs/performance-%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    level: 'info',
    maxSize: '10m',
    maxFiles: '3d',
    zippedArchive: true,
    format: winston.format.combine(
      winston.format((info) => (info.response_time_ms || info.query_time_ms ? info : false))(),
      winston.format.timestamp(),
      winston.format.printf(({ timestamp, level, message, ...meta }) => `${timestamp} [${level}] ${message} ${JSON.stringify(sanitizeLogData(meta))}`)
    )
  })
];

const logger = winston.createLogger({
  level: configuredLevel,
  format: process.env.NODE_ENV === 'production' ? productionFormat : developmentFormat,
  defaultMeta: { service: 'ethnos.app' },
  transports: process.env.NODE_ENV === 'test' ? [] : buildFileTransports(),
});

if (process.env.NODE_ENV !== 'production' && configuredLevel !== 'silent') {
  logger.add(new winston.transports.Console({
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.simple()
    )
  }));
}

if (configuredLevel === 'silent') {
  try {
    for (const t of [...logger.transports]) {
      logger.remove(t);
    }
  } catch (_) {}
  logger.silent = true;
}

class AppError extends Error {
  constructor(message, statusCode, code = null) {
    super(message);
    this.statusCode = statusCode;
    this.status = `${statusCode}`.startsWith('4') ? 'fail' : 'error';
    this.isOperational = true;
    this.code = code;

    Error.captureStackTrace(this, this.constructor);
  }
}

const LOG_THROTTLE_WINDOW_MS = 60000;
const LOG_THROTTLE_MAX_KEYS = 1000;

const createLogThrottle = ({ level = 'warn', windowMs = LOG_THROTTLE_WINDOW_MS, maxKeys = LOG_THROTTLE_MAX_KEYS } = {}) => {
  const seen = new Map();
  return (key, message, meta = {}) => {
    const now = Date.now();
    const entry = seen.get(key);
    if (entry && now - entry.loggedAt < windowMs) {
      entry.suppressed += 1;
      return false;
    }
    if (!entry && seen.size >= maxKeys) {
      for (const [seenKey, seenEntry] of seen) {
        if (now - seenEntry.loggedAt >= windowMs) seen.delete(seenKey);
      }
      if (seen.size >= maxKeys) return false;
    }
    const suppressed = entry ? entry.suppressed : 0;
    seen.set(key, { loggedAt: now, suppressed: 0 });
    logger.log(level, message, suppressed > 0 ? { ...meta, suppressed_since_last: suppressed } : meta);
    return true;
  };
};

const exposesInternalErrors = () => (process.env.NODE_ENV || '').toLowerCase() === 'development';

const POOL_EXHAUSTED_CODES = Object.freeze({
  ACQUIRE_TIMEOUT: 'POOL_ACQUIRE_TIMEOUT',
  QUEUE_FULL: 'POOL_QUEUE_FULL'
});
const POOL_EXHAUSTED_CODE_SET = new Set(Object.values(POOL_EXHAUSTED_CODES));

const isPoolExhausted = (err) => Boolean(err) && (
  err.name === 'SequelizeConnectionAcquireTimeoutError'
  || POOL_EXHAUSTED_CODE_SET.has(err.code)
  || POOL_EXHAUSTED_CODE_SET.has(err.original?.code)
);

const BUDGET_EXCEEDED_MESSAGES = Object.freeze({
  statement: 'The query exceeded its time budget; narrow the filters or request a shallower page',
  pool: 'The database is busy; retry shortly'
});

const budgetExceededMessage = (err) => {
  if (isStatementTimeout(err)) return BUDGET_EXCEEDED_MESSAGES.statement;
  if (isPoolExhausted(err)) return BUDGET_EXCEEDED_MESSAGES.pool;
  return null;
};

const handleDatabaseError = (err) => {
  if (err.name === 'SequelizeValidationError') {
    return new AppError('Validation failed', 400, ERROR_CODES.VALIDATION);
  }

  if (err.name === 'SequelizeUniqueConstraintError') {
    return new AppError('Resource already exists', 409, ERROR_CODES.CONFLICT);
  }

  if (err.name === 'SequelizeForeignKeyConstraintError') {
    return new AppError('Referenced resource not found', 400, ERROR_CODES.NOT_FOUND);
  }

  if (err.name === 'SequelizeDatabaseError') {
    return new AppError('Database operation failed', 500, ERROR_CODES.INTERNAL);
  }

  return err;
};

const sendErrorDev = (err, res) => {
  const statusCode = err.statusCode || 500;
  const meta = {};

  if (err.details) {
    meta.details = sanitizePaths(err.details);
  }

  if (err.stack) {
    meta.stack = sanitizePathString(err.stack);
  }

  const payload = buildErrorResponse({
    status: 'error',
    message: sanitizePathString(err.message || 'Unexpected error'),
    code: resolveErrorCode([err.code], statusCode),
    errors: err.errors ? sanitizePaths(err.errors) : undefined,
    meta
  });

  res.status(statusCode).json(payload);
};

const sendErrorProd = (err, res) => {
  const statusCode = err.statusCode || 500;
  if (err.isOperational) {
    const payload = buildErrorResponse({
      status: 'error',
      message: sanitizePathString(err.message),
      code: resolveErrorCode([err.code], statusCode)
    });
    res.status(statusCode).json(payload);
  } else {
    const payload = buildErrorResponse({
      status: 'error',
      message: 'Internal server error',
      code: ERROR_CODES.INTERNAL
    });
    res.status(500).json(payload);
  }
};

const httpStatusOf = (err) => {
  if (Number.isInteger(err.statusCode)) return err.statusCode;
  if (Number.isInteger(err.status)) return err.status;
  return null;
};

const normalizeError = (err) => {
  if (err.isOperational) return err;
  const budgetMessage = budgetExceededMessage(err);
  if (budgetMessage) {
    return new AppError(budgetMessage, 503, ERROR_CODES.TIMEOUT);
  }
  const status = httpStatusOf(err);
  if (status && status >= 400 && status < 500) {
    if (err.type === 'entity.too.large') return new AppError('Request body too large', 413, ERROR_CODES.VALIDATION);
    if (typeof err.type === 'string' && err.type.startsWith('entity.')) return new AppError('Malformed request body', 400, ERROR_CODES.VALIDATION);
    if (err instanceof URIError) return new AppError('Malformed request path', 400, ERROR_CODES.VALIDATION);
    return new AppError('Bad request', status, ERROR_CODES.VALIDATION);
  }
  return handleDatabaseError(err);
};

const globalErrorHandler = (err, req, res, next) => {
  const error = normalizeError(err);
  const statusCode = error.statusCode || 500;
  const context = {
    error: err.message,
    status: statusCode,
    url: redactUrl(req.originalUrl),
    method: req.method,
    ip: req.ip
  };

  if (statusCode >= 500) {
    logger.error('Request failed', { ...context, stack: err.stack, userAgent: req.get('User-Agent') });
  } else if (statusCode !== 404) {
    logger.warn('Request rejected', context);
  }

  if (res.headersSent) return next(err);

  if (exposesInternalErrors()) {
    sendErrorDev(error, res);
  } else {
    sendErrorProd(error, res);
  }
};

const catchAsync = (fn) => {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
};

const notFoundHandler = (req, res, next) => {
  const err = new AppError(`Can't find ${redactUrl(req.originalUrl)} on this server!`, 404, ERROR_CODES.NOT_FOUND);
  next(err);
};

module.exports = {
  AppError,
  globalErrorHandler,
  catchAsync,
  notFoundHandler,
  logger,
  createLogThrottle,
  exposesInternalErrors,
  budgetExceededMessage,
  POOL_EXHAUSTED_CODES,
};
