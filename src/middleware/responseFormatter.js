const {
  buildSuccessResponse,
  buildErrorResponse,
  ERROR_CODES,
  normalizeData,
  resolveErrorCode,
  redactUrl
} = require('../utils/responseBuilder');
const { logger, exposesInternalErrors, budgetExceededMessage } = require('./errorHandler');

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

const mergeMeta = (baseMeta, extraMeta) => {
  if (!baseMeta && !extraMeta) {
    return undefined;
  }

  const normalizedBase = normalizeData(baseMeta) || {};
  const normalizedExtra = normalizeData(extraMeta) || {};

  return {
    ...normalizedBase,
    ...normalizedExtra
  };
};

const responseFormatter = (req, res, next) => {
  const originalJson = res.json.bind(res);
  const requestMeta = () => ({
    request: {
      method: req.method,
      path: redactUrl(req.originalUrl)
    }
  });

  res.success = (data = null, options = {}) => {
    if (res.headersSent) return undefined;
    const {
      statusCode = 200,
      pagination,
      meta,
      status = 'success',
    } = options;

    const requestedOffset = parseInt(req.query?.offset, 10);
    const servedPagination = pagination && typeof pagination === 'object' && Number.isFinite(requestedOffset)
      ? { ...pagination, offset: Math.max(0, requestedOffset) }
      : pagination;

    const payload = buildSuccessResponse({
      status,
      data,
      pagination: servedPagination,
      meta: mergeMeta(meta, requestMeta())
    });

    res.status(statusCode);
    return originalJson(payload);
  };

  res.fail = (message, options = {}) => {
    if (res.headersSent) return undefined;
    const {
      statusCode = 400,
      code,
      errors,
      meta,
      status
    } = options;

    const normalizedStatus = status || 'error';
    const resolvedCode = resolveErrorCode([code], statusCode);
    const payload = buildErrorResponse({
      status: normalizedStatus,
      message,
      code: resolvedCode,
      errors,
      meta: mergeMeta(meta, requestMeta())
    });

    if (statusCode >= 500) {
      logger.error('Request failed', {
        statusCode,
        code: resolvedCode,
        message,
        errors,
        path: redactUrl(req.originalUrl)
      });
    } else {
      logger.debug('Request rejected', {
        statusCode,
        code: resolvedCode,
        message,
        path: redactUrl(req.originalUrl)
      });
    }

    res.status(statusCode);
    return originalJson(payload);
  };

  res.error = (err, options = {}) => {
    if (res.headersSent) return undefined;
    if (!err) {
      return res.fail('Unexpected error', {
        statusCode: 500,
        code: ERROR_CODES.INTERNAL,
        meta: options.meta
      });
    }

    const budgetMessage = budgetExceededMessage(err);
    if (budgetMessage) {
      return res.fail(budgetMessage, {
        statusCode: 503,
        code: ERROR_CODES.TIMEOUT,
        meta: options.meta
      });
    }

    const statusCode = Number.isInteger(err.statusCode) ? err.statusCode
      : (Number.isInteger(err.status) ? err.status : (options.statusCode || 500));
    let code = resolveErrorCode([err.code, options.code], statusCode);
    let message = err.message || options.message || 'Unexpected error';
    let errors = err.errors || options.errors;
    let meta = mergeMeta(options.meta, err.meta);

    if (statusCode >= 500 && !exposesInternalErrors()) {
      logger.error('Masked internal error before client response', {
        path: redactUrl(req.originalUrl),
        original_code: err.code || options.code,
        original_message: err.message,
        sqlState: err.sqlState
      });
      message = 'Internal server error';
      code = ERROR_CODES.INTERNAL;
      errors = undefined;
      meta = options.meta ? mergeMeta(options.meta, undefined) : undefined;
    }

    return res.fail(message, {
      statusCode,
      code,
      errors,
      status: 'error',
      meta
    });
  };

  res.json = (body) => {
    if (res.headersSent) return undefined;
    const statusCode = res.statusCode || 200;

    if (body && body.__skipEnvelope) {
      return originalJson(body.payload);
    }

    if (body === null || typeof body !== 'object') {
      if (statusCode >= 400) {
        return res.fail(String(body || 'Request failed'), { statusCode });
      }
      return res.success(body, { statusCode });
    }

    if (body.status && (body.status === 'success' || body.status === 'error' || body.status === 'fail')) {
      if (body.status === 'success') {
        const { data, pagination, meta, ...rest } = body;
        const extraMeta = Object.keys(rest || {}).length ? rest : undefined;
        const payload = buildSuccessResponse({
          status: body.status,
          data,
          pagination,
          meta: mergeMeta(meta, extraMeta)
        });
        res.status(statusCode);
        return originalJson(payload);
      }

      const errorStatus = statusCode >= 400 ? statusCode : 400;
      const errorPayload = buildErrorResponse({
        status: 'error',
        message: body.message || body.error || 'Request failed',
        code: resolveErrorCode([body.code], errorStatus),
        errors: body.errors,
        meta: body.meta
      });
      res.status(errorStatus);
      return originalJson(errorPayload);
    }

    if (statusCode >= 400) {
      const errorPayload = buildErrorResponse({
        status: 'error',
        message: body.message || body.error || 'Request failed',
        code: resolveErrorCode([body.code], statusCode),
        errors: body.errors,
        meta: body.meta
      });
      res.status(statusCode);
      return originalJson(errorPayload);
    }

    if (isObject(body)) {
      const hasDataProp = Object.prototype.hasOwnProperty.call(body, 'data');
      const pagination = body.pagination;
      const metaFromBody = body.meta;
      const restKeys = Object.keys(body).filter((key) => !['data', 'pagination', 'meta'].includes(key));
      const rest = restKeys.reduce((acc, key) => {
        acc[key] = body[key];
        return acc;
      }, {});

      let payloadData;
      let extraMeta;

      if (hasDataProp) {
        payloadData = body.data;
        extraMeta = Object.keys(rest).length ? rest : undefined;
      } else if (pagination && restKeys.length) {
        const arrayCandidates = restKeys.filter((key) => Array.isArray(body[key]));
        if (arrayCandidates.length === 1) {
          const collectionKey = arrayCandidates[0];
          payloadData = body[collectionKey];
          const metaExtras = { collection_key: collectionKey };
          restKeys.forEach((key) => {
            if (key === collectionKey) {
              return;
            }
            metaExtras[key] = body[key];
          });
          extraMeta = Object.keys(metaExtras).length ? metaExtras : undefined;
        } else {
          payloadData = body;
          extraMeta = undefined;
        }
      } else {
        payloadData = body;
        extraMeta = undefined;
      }

      const payload = buildSuccessResponse({
        status: 'success',
        data: payloadData,
        pagination,
        meta: mergeMeta(metaFromBody, extraMeta)
      });
      res.status(statusCode);
      return originalJson(payload);
    }

    const payload = buildSuccessResponse({
      status: 'success',
      data: body
    });
    res.status(statusCode);
    return originalJson(payload);
  };

  next();
};

module.exports = {
  responseFormatter
};
