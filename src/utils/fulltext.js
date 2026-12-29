const MATCH_MIN_WORD_LENGTH = 2;
const INNODB_MIN_TOKEN_LENGTH = 3;
const INNODB_MAX_TOKEN_LENGTH = 84;
const INNODB_DEFAULT_STOPWORDS = new Set([
  'a', 'about', 'an', 'are', 'as', 'at', 'be', 'by', 'com', 'de', 'en', 'for', 'from', 'how', 'i', 'in', 'is', 'it',
  'la', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'und', 'was', 'what', 'when', 'where', 'who', 'will', 'with', 'www'
]);

const foldToken = (token) => token.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const characterCount = (token) => [...foldToken(token)].length;

function sanitizeMatchValue(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[^\p{L}\p{M}\p{N}_\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function matchTerms(value) {
  const cleaned = sanitizeMatchValue(value);
  return cleaned ? cleaned.split(' ') : [];
}

function hasSearchableTerm(value) {
  return matchTerms(value).some((term) => characterCount(term) >= MATCH_MIN_WORD_LENGTH);
}

function booleanModeTokens(value) {
  if (typeof value !== 'string') return [];
  return value
    .normalize('NFC')
    .split(/[^\p{L}\p{M}\p{N}_]+/u)
    .filter((token) => {
      const length = characterCount(token);
      return length >= INNODB_MIN_TOKEN_LENGTH
        && length <= INNODB_MAX_TOKEN_LENGTH
        && !INNODB_DEFAULT_STOPWORDS.has(foldToken(token));
    });
}

function buildRequiredBooleanQuery(value, { prefix = false } = {}) {
  const tokens = booleanModeTokens(value);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `+${token}${prefix ? '*' : ''}`).join(' ');
}

module.exports = {
  MATCH_MIN_WORD_LENGTH,
  INNODB_DEFAULT_STOPWORDS,
  sanitizeMatchValue,
  matchTerms,
  hasSearchableTerm,
  booleanModeTokens,
  buildRequiredBooleanQuery
};
