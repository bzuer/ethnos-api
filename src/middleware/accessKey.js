const { createLogThrottle } = require('./errorHandler');
const { ERROR_CODES, ACCESS_KEY_QUERY_PARAMS, redactUrl } = require('../utils/responseBuilder');

const DEFAULT_HEADER_NAMES = ['x-access-key', 'x-internal-key', 'x-api-key'];
const DEFAULT_QUERY_KEYS = ACCESS_KEY_QUERY_PARAMS;

const warnDenied = createLogThrottle();
const reportUnconfigured = createLogThrottle({ level: 'error' });

const DEFAULT_ACCEPTED_ENV_VARS = [
  'API_KEY',
  'INTERNAL_ACCESS_KEY',
  'SECURITY_ACCESS_KEY',
  'API_ACCESS_KEY',
  'ETHNOS_API_KEY',
  'ETHNOS_API_ACCESS_KEY',
  'API_SECRET_KEY',
  'ETHNOS_API_KEY_2',
];

const collectAcceptedKeys = (envVars = []) => {
  const keys = new Set();
  for (const envVar of envVars) {
    const value = process.env[envVar];
    if (value && typeof value === 'string') {
      keys.add(value);
    }
  }
  return keys;
};

const extractProvidedKey = (req, headerNames, queryParamNames) => {
  for (const header of headerNames) {
    const value = req.get(header);
    if (value) return value;
  }
  for (const queryKey of queryParamNames) {
    const value = req.query?.[queryKey];
    if (value) return value;
  }
  return null;
};

const hasValidAccessKey = (req, options = {}) => {
  const {
    envVars = DEFAULT_ACCEPTED_ENV_VARS,
    headerNames = DEFAULT_HEADER_NAMES,
    queryParamNames = DEFAULT_QUERY_KEYS,
  } = options;
  const accepted = collectAcceptedKeys(envVars);
  if (accepted.size === 0) return false;
  const provided = extractProvidedKey(req, headerNames, queryParamNames);
  return Boolean(provided) && accepted.has(provided);
};

const createAccessKeyGuard = (options = {}) => {
  const {
    envVars = DEFAULT_ACCEPTED_ENV_VARS,
    context = 'internal endpoint',
    headerNames = DEFAULT_HEADER_NAMES,
    queryParamNames = DEFAULT_QUERY_KEYS,
  } = options;

  if (!Array.isArray(envVars) || envVars.length === 0) {
    throw new Error('createAccessKeyGuard requires at least one env var name');
  }

  const guard = (req, res, next) => {
    const acceptedKeys = collectAcceptedKeys(envVars);

    if (acceptedKeys.size === 0) {
      reportUnconfigured(context, `${context} access denied: no access keys configured`, { checked: envVars });
      return res.fail('Access key not configured', {
        statusCode: 503,
        code: ERROR_CODES.ACCESS_KEY_MISSING
      });
    }

    const providedKey = extractProvidedKey(req, headerNames, queryParamNames);

    if (!providedKey || !acceptedKeys.has(providedKey)) {
      warnDenied(`${context}:${req.ip}`, `${context} access denied: invalid or missing key`, {
        ip: req.ip,
        path: redactUrl(req.originalUrl),
        method: req.method,
      });

      return res.fail('Invalid or missing access key', {
        statusCode: 401,
        code: ERROR_CODES.UNAUTHORIZED
      });
    }

    return next();
  };

  guard.isAccessKeyGuard = true;
  return guard;
};

const requireInternalAccessKey = createAccessKeyGuard({
  envVars: DEFAULT_ACCEPTED_ENV_VARS,
  context: 'internal API',
});

module.exports = {
  createAccessKeyGuard,
  requireInternalAccessKey,
  hasValidAccessKey,
  DEFAULT_ACCEPTED_ENV_VARS,
  DEFAULT_HEADER_NAMES,
  DEFAULT_QUERY_KEYS,
};
