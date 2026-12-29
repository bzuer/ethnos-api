const mongoSanitize = require('express-mongo-sanitize');
const { createLogThrottle } = require('./errorHandler');

const warnInjection = createLogThrottle();

const sanitizationMiddleware = [
  mongoSanitize({
    replaceWith: '_',
    onSanitize: ({ req, key }) => {
      warnInjection(req.ip, 'MongoDB injection attempt detected', {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        path: req.path,
        sanitizedKey: key
      });
    }
  })
];

module.exports = {
  sanitizationMiddleware
};
