const { toOptionalInteger, toOptionalBoolean } = require('./helpers');

function formatSignatureListItem(row = {}) {
  return {
    id: toOptionalInteger(row.id),
    signature: row.signature || null,
    created_at: row.created_at || null,
    persons_count: toOptionalInteger(row.persons_count),
    _links: { self: toOptionalInteger(row.id) === null ? null : `/signatures/${toOptionalInteger(row.id)}` }
  };
}

function formatSignatureDetails(row = {}) {
  return formatSignatureListItem(row);
}

function formatSignatureWork(row = {}) {
  return {
    id: toOptionalInteger(row.id),
    title: row.title || null,
    subtitle: row.subtitle || null,
    type: row.type || row.work_type || null,
    language: row.language || null,
    doi: row.doi || null,
    open_access: toOptionalBoolean(row.open_access),
    authorship: row.authorship || null,
    publication: row.publication || null,
    authors: row.authors || null,
    created_at: row.created_at || null
  };
}

module.exports = {
  formatSignatureListItem,
  formatSignatureDetails,
  formatSignatureWork
};
