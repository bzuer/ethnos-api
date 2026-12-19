const { toOptionalInteger, toOptionalBoolean } = require('./helpers');

function formatCitationWork(row = {}) {
  return {
    citing_work_id: toOptionalInteger(row.citing_work_id),
    cited_work_id: toOptionalInteger(row.cited_work_id),
    title: row.title || null,
    type: row.type || null,
    publication_year: toOptionalInteger(row.year),
    venue_name: row.venue_name || null,
    venue_abbreviated_name: row.venue_abbreviated_name || row.venue_abbrev || null,
    doi: row.doi || null,
    authors_count: toOptionalInteger(row.authors_count) || 0,
    citation: row.citation || null
  };
}

function formatRelatedWork(row = {}) {
  return {
    work_id: toOptionalInteger(row.work_id),
    title: row.title || null,
    type: row.work_type || null,
    publication_year: toOptionalInteger(row.year),
    venue_name: row.venue_name || row.venue_abbrev || null,
    venue_abbreviated_name: row.venue_abbrev || null,
    doi: row.doi || null,
    authors: row.authors || null,
    authors_count: toOptionalInteger(row.authors_count) || 0,
    open_access: toOptionalBoolean(row.open_access),
    shared_count: toOptionalInteger(row.shared_count)
  };
}

module.exports = {
  formatCitationWork,
  formatRelatedWork
};
