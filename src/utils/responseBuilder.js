const isPlainObject = (value) => {
  if (!value || typeof value !== 'object') {
    return false;
  }

  return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
};

const BOOLEAN_KEY_PATTERNS = [
  /^is_[a-z]/,
  /^has_[a-z]/,
  /_flag$/,
  /_enabled$/,
  /_available$/,
  /_visible$/,
  /^include_[a-z]/,
  /^allow_[a-z]/,
  /_present$/,
  /^open_access$/,
  /^peer_reviewed$/,
  /^is_in_doaj$/,
  /^is_in_scielo$/,
  /^is_indexed_in_scopus$/,
  /^active$/,
  /^enabled$/,
  /^deprecated$/,
  /^private$/
];

const BOOLEAN_EXCEPTIONS = new Set([
  'count',
  'total',
  'total_count',
  'works_count',
  'citations_count',
  'publications_count',
  'year',
  'publication_year',
  'start_year',
  'end_year',
  'limit',
  'offset'
]);

const ERROR_CODES = {
  VALIDATION: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMIT: 'RATE_LIMITED',
  INTERNAL: 'INTERNAL_ERROR',
  CONFLICT: 'CONFLICT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  TIMEOUT: 'REQUEST_TIMEOUT',
  ACCESS_KEY_MISSING: 'ACCESS_KEY_MISSING',

  COURSES_LIST_FAILED: 'COURSES_LIST_FAILED',
  COURSE_NOT_FOUND: 'COURSE_NOT_FOUND',
  COURSE_DETAILS_FAILED: 'COURSE_DETAILS_FAILED',
  COURSE_INSTRUCTORS_FAILED: 'COURSE_INSTRUCTORS_FAILED',
  COURSE_BIBLIOGRAPHY_FAILED: 'COURSE_BIBLIOGRAPHY_FAILED',
  COURSE_SUBJECTS_FAILED: 'COURSE_SUBJECTS_FAILED',
  COURSES_STATISTICS_FAILED: 'COURSES_STATISTICS_FAILED',
  
  INSTRUCTORS_LIST_FAILED: 'INSTRUCTORS_LIST_FAILED',
  INSTRUCTOR_NOT_FOUND: 'INSTRUCTOR_NOT_FOUND',
  INSTRUCTOR_DETAILS_FAILED: 'INSTRUCTOR_DETAILS_FAILED',
  INSTRUCTOR_COURSES_FAILED: 'INSTRUCTOR_COURSES_FAILED',
  INSTRUCTOR_SUBJECTS_FAILED: 'INSTRUCTOR_SUBJECTS_FAILED',
  INSTRUCTOR_BIBLIOGRAPHY_FAILED: 'INSTRUCTOR_BIBLIOGRAPHY_FAILED',
  INSTRUCTOR_STATISTICS_FAILED: 'INSTRUCTOR_STATISTICS_FAILED',
  INSTRUCTORS_STATISTICS_FAILED: 'INSTRUCTORS_STATISTICS_FAILED',
  
  METRICS_ANNUAL_FAILED: 'METRICS_ANNUAL_FAILED',
  METRICS_VENUES_FAILED: 'METRICS_VENUES_FAILED',
  METRICS_INSTITUTIONS_FAILED: 'METRICS_INSTITUTIONS_FAILED',
  METRICS_PERSONS_FAILED: 'METRICS_PERSONS_FAILED',
  METRICS_COLLABORATIONS_FAILED: 'METRICS_COLLABORATIONS_FAILED',

  DASHBOARD_OVERVIEW_FAILED: 'DASHBOARD_OVERVIEW_FAILED',
  DASHBOARD_PERFORMANCE_FAILED: 'DASHBOARD_PERFORMANCE_FAILED',
  DASHBOARD_TRENDS_FAILED: 'DASHBOARD_TRENDS_FAILED',
  DASHBOARD_ALERTS_FAILED: 'DASHBOARD_ALERTS_FAILED',

  SECURITY_AUDIT_FAILED: 'SECURITY_AUDIT_FAILED',
  SECURITY_STATS_FAILED: 'SECURITY_STATS_FAILED',
  SECURITY_UNBLOCK_FAILED: 'SECURITY_UNBLOCK_FAILED'
};

const KNOWN_ERROR_CODES = new Set(Object.values(ERROR_CODES));

const STATUS_ERROR_CODES = {
  401: ERROR_CODES.UNAUTHORIZED,
  403: ERROR_CODES.FORBIDDEN,
  404: ERROR_CODES.NOT_FOUND,
  409: ERROR_CODES.CONFLICT,
  429: ERROR_CODES.RATE_LIMIT
};

const resolveErrorCode = (candidates, statusCode) => {
  const known = candidates.find((code) => typeof code === 'string' && KNOWN_ERROR_CODES.has(code));
  if (known) return known;
  if (STATUS_ERROR_CODES[statusCode]) return STATUS_ERROR_CODES[statusCode];
  return statusCode >= 400 && statusCode < 500 ? ERROR_CODES.VALIDATION : ERROR_CODES.INTERNAL;
};

const ACCESS_KEY_QUERY_PARAMS = Object.freeze(['access_key', 'accessKey', 'api_key']);
const SENSITIVE_QUERY_PARAMS = new Set(ACCESS_KEY_QUERY_PARAMS.map((key) => key.toLowerCase()));

const redactUrl = (url) => {
  if (typeof url !== 'string') return url;
  const qi = url.indexOf('?');
  if (qi === -1) return url;
  const params = new URLSearchParams(url.slice(qi + 1));
  let changed = false;
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      params.set(key, 'REDACTED');
      changed = true;
    }
  }
  return changed ? `${url.slice(0, qi)}?${params.toString()}` : url;
};

const normalizeBoolean = (key, value) => {
  if (value === null || value === undefined) {
    return null;
  }

  const normalizedKey = (key || '').replace(/\[\d+\]/g, '').toLowerCase();
  if (!normalizedKey || BOOLEAN_EXCEPTIONS.has(normalizedKey)) {
    return value;
  }

  const matchesPattern = BOOLEAN_KEY_PATTERNS.some((pattern) => pattern.test(normalizedKey));
  if (!matchesPattern) {
    return value;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (value === 0) {
      return false;
    }
    if (value === 1) {
      return true;
    }
    return value;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'true') {
      return true;
    }
    if (trimmed === '0' || trimmed === 'false') {
      return false;
    }
  }

  return value;
};

const DATE_KEY_PATTERNS = [
  /(^|_)date$/i,
  /(^|_)datetime$/i,
  /(^|_)timestamp$/i,
  /(^|_)at$/i,
  /^created_at$/i,
  /^updated_at$/i,
  /^last_validated_at$/i,
  /^publication_date$/i
];

const isDateLikeKey = (key) => {
  if (!key) return false;
  const normalizedKey = String(key).replace(/\[\d+\]/g, '');
  return DATE_KEY_PATTERNS.some((re) => re.test(normalizedKey));
};

const normalizeDate = (value) => {
  if (value === null || value === undefined) {
    return null;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(trimmed)) {
      return trimmed;
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return `${trimmed}T00:00:00.000Z`;
    }

  }

  return value;
};

const normalizeValue = (key, value) => {
  if (value === undefined) {
    return null;
  }

  if (value === null) {
    return null;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => normalizeValue(`${key || ''}[${index}]`, item));
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (isPlainObject(value)) {
    const normalized = {};
    for (const [innerKey, innerValue] of Object.entries(value)) {
      normalized[innerKey] = normalizeValue(innerKey, innerValue);
    }
    return normalized;
  }

  if (typeof value === 'string' || value instanceof String) {
    const stringValue = value.toString();
    if (isDateLikeKey(key)) {
      const normalizedDate = normalizeDate(stringValue);
      if (normalizedDate !== stringValue) {
        return normalizedDate;
      }
    }

  }

  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    return normalizeBoolean(key, value);
  }

  return value;
};

const normalizeData = (data) => {
  if (data === undefined) {
    return null;
  }

  if (data === null) {
    return null;
  }

  if (Array.isArray(data)) {
    return data.map((item, index) => normalizeValue(String(index), item));
  }

  if (isPlainObject(data)) {
    const normalized = {};
    for (const [key, value] of Object.entries(data)) {
      normalized[key] = normalizeValue(key, value);
    }
    return normalized;
  }

  return normalizeValue(null, data);
};

const sanitizePagination = (pagination) => {
  if (!pagination || typeof pagination !== 'object') {
    return {
      sanitized: undefined,
      extras: {}
    };
  }

  const rawPage = pagination.page ?? pagination.currentPage;
  const rawLimit = pagination.limit ?? pagination.pageSize ?? pagination.perPage;
  const rawTotal = pagination.total ?? pagination.totalItems ?? pagination.count ?? pagination.total_count ?? 0;
  const limit = Math.max(1, parseInt(rawLimit, 10) || 10);
  const parsedOffset = parseInt(pagination.offset, 10);
  const hasOffset = Number.isFinite(parsedOffset);
  const offset = hasOffset ? Math.max(0, parsedOffset) : null;
  let page = parseInt(rawPage, 10);
  if (!page && hasOffset) {
    page = Math.floor(offset / limit) + 1;
  }
  page = Math.max(1, page || 1);
  const total = Math.max(0, parseInt(rawTotal, 10) || 0);
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const servedOffset = hasOffset ? offset : (page - 1) * limit;

  const rawHasNext = pagination.hasNext ?? pagination.has_next ?? pagination.has_more;
  const rawHasPrev = pagination.hasPrev ?? pagination.has_prev ?? pagination.has_previous ?? pagination.previous;

  const hasNext = !hasOffset && typeof rawHasNext === 'boolean'
    ? rawHasNext
    : servedOffset + limit < total;

  const hasPrev = !hasOffset && typeof rawHasPrev === 'boolean'
    ? rawHasPrev
    : servedOffset > 0;

  const sanitized = {
    page,
    limit,
    total,
    totalPages,
    hasNext,
    hasPrev
  };

  const extras = {};
  if (hasOffset) {
    extras.offset = offset;
  }
  if (pagination.cursor !== undefined) {
    extras.cursor = pagination.cursor;
  }
  if (pagination.pages !== undefined && pagination.pages !== totalPages) {
    extras.pages = pagination.pages;
  }
  if (pagination.total_pages !== undefined && pagination.total_pages !== totalPages) {
    extras.total_pages_raw = pagination.total_pages;
  }
  if (pagination.remaining !== undefined) {
    extras.remaining = pagination.remaining;
  }
  if (pagination.returned !== undefined) {
    extras.returned = pagination.returned;
  }

  return {
    sanitized,
    extras
  };
};

const buildSuccessResponse = ({ status = 'success', data = null, pagination, meta } = {}) => {
  const normalizedData = normalizeData(data);
  const response = {
    status,
    data: normalizedData,
  };

  let normalizedMeta = normalizeData(meta);

  if (pagination) {
    const { sanitized, extras } = sanitizePagination(pagination);
    if (sanitized) {
      response.pagination = sanitized;
    }
    if (extras && Object.keys(extras).length > 0) {
      normalizedMeta = {
        ...(normalizedMeta || {}),
        pagination_extras: normalizeData(extras)
      };
    }
  }

  if (normalizedMeta && Object.keys(normalizedMeta).length > 0) {
    response.meta = normalizedMeta;
  }

  return response;
};

const buildErrorResponse = ({ status = 'error', message = 'Unexpected error', code, errors, meta } = {}) => {
  const response = {
    status,
    message,
    timestamp: new Date().toISOString()
  };

  if (code) {
    response.code = code;
  }

  if (errors) {
    response.errors = normalizeData(errors);
  }

  const normalizedMeta = normalizeData(meta);
  if (normalizedMeta && Object.keys(normalizedMeta).length > 0) {
    response.meta = normalizedMeta;
  }

  return response;
};

module.exports = {
  buildSuccessResponse,
  buildErrorResponse,
  normalizeData,
  sanitizePagination,
  resolveErrorCode,
  redactUrl,
  ACCESS_KEY_QUERY_PARAMS,
  ERROR_CODES
};
