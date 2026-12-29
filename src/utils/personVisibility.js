const { sequelize } = require('../models');
const { withTimeout } = require('./db');

const visiblePersonSql = (alias) => `${alias}.profile_hidden = 0`;

const HIDDEN_PERSON_IDS_SQL = 'SELECT hp.id FROM persons hp WHERE hp.profile_hidden = 1';

const excludeHiddenPersonSql = (idExpression) => `${idExpression} NOT IN (${HIDDEN_PERSON_IDS_SQL})`;

const publicPersonValueSql = (alias, expression) => `IF(${visiblePersonSql(alias)}, ${expression}, NULL)`;

const isVisiblePerson = async (id) => {
  const personId = Number.parseInt(id, 10);
  if (!Number.isSafeInteger(personId) || personId <= 0) return false;
  const rows = await sequelize.query(
    withTimeout(`SELECT 1 AS ok FROM persons p WHERE p.id = ? AND ${visiblePersonSql('p')} LIMIT 1`),
    { replacements: [personId], type: sequelize.QueryTypes.SELECT }
  );
  return rows.length > 0;
};

module.exports = {
  visiblePersonSql,
  excludeHiddenPersonSql,
  publicPersonValueSql,
  isVisiblePerson
};
