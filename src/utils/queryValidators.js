const { query } = require('express-validator');
const { hasSearchableTerm } = require('./fulltext');

const WORK_TYPES = ['ARTICLE', 'BOOK', 'CHAPTER', 'THESIS', 'CONFERENCE', 'CONFERENCE_PAPER', 'REPORT', 'DATASET', 'PREPRINT', 'REVIEW', 'EDITORIAL', 'OTHER'];
const READING_TYPES = ['REQUIRED', 'RECOMMENDED', 'SUPPLEMENTARY'];
const INSTRUCTOR_ROLES = ['PROFESSOR', 'ASSISTANT', 'TA', 'GUEST'];

const PUBLICATION_MIN_YEAR = 1000;
const COURSE_MIN_YEAR = 1900;

const maxYear = () => new Date().getFullYear() + 1;

const upperCaseEnum = (field, values) => query(field)
  .optional({ values: 'falsy' })
  .customSanitizer((value) => String(value).trim().toUpperCase())
  .isIn(values)
  .withMessage(`${field} must be one of ${values.join(', ')}`);

const yearQuery = (field, minYear) => query(field)
  .optional({ values: 'falsy' })
  .isInt({ min: minYear })
  .custom((value) => Number(value) <= maxYear())
  .withMessage(`${field} must be a year between ${minYear} and next year`)
  .toInt();

const searchableTerm = (field) => query(field)
  .optional({ values: 'falsy' })
  .custom((value) => String(value).length < 2 || hasSearchableTerm(String(value)))
  .withMessage(`${field} has no searchable term: use at least one word of two or more letters or digits`);

module.exports = {
  WORK_TYPES,
  READING_TYPES,
  INSTRUCTOR_ROLES,
  PUBLICATION_MIN_YEAR,
  COURSE_MIN_YEAR,
  maxYear,
  upperCaseEnum,
  yearQuery,
  searchableTerm
};
