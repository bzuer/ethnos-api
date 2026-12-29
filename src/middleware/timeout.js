const { ERROR_CODES } = require('../utils/responseBuilder');
const { REQUEST_TIMEOUT_MS } = require('../utils/db');

function requestTimeout(timeoutMs = REQUEST_TIMEOUT_MS) {
  return function (req, res, next) {
    const timer = setTimeout(() => {
      if (res.headersSent) return;
      res.fail(`Request timed out after ${timeoutMs}ms`, {
        statusCode: 503,
        code: ERROR_CODES.TIMEOUT
      });
    }, timeoutMs);

    const clear = () => clearTimeout(timer);
    res.on('finish', clear);
    res.on('close', clear);

    next();
  };
}

module.exports = { requestTimeout };
