const { query } = require('express-validator');

const commonValidations = {
  pagination: [
    query('page')
      .optional({ values: 'falsy' })
      .isInt({ min: 1 })
      .withMessage('Page must be a positive integer')
      .toInt(),
    query('limit')
      .optional({ values: 'falsy' })
      .isInt({ min: 1, max: 100 })
      .withMessage('Limit must be between 1 and 100')
      .toInt(),
    query('offset')
      .optional({ values: 'falsy' })
      .isInt({ min: 0 })
      .withMessage('Offset must be a non-negative integer')
      .toInt(),
  ],

  searchQuery: [
    query('q')
      .trim()
      .notEmpty()
      .withMessage('Search query is required')
      .isLength({ min: 2, max: 200 })
      .withMessage('Search query must be between 2 and 200 characters'),
    query('year')
      .optional({ values: 'falsy' })
      .isInt({ min: 1000, max: new Date().getFullYear() + 1 })
      .withMessage('Year must be between 1000 and next year')
      .toInt(),
  ],

  optionalSearchText: (field = 'q') => query(field)
    .optional({ values: 'falsy' })
    .trim()
    .isLength({ min: 2, max: 200 })
    .withMessage(`${field} must be between 2 and 200 characters`),
};

module.exports = {
  commonValidations,
};
