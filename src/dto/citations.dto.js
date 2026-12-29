const { toOptionalInteger, toOptionalBoolean, normalizeType } = require('./helpers');

const DEFAULT_CITATION_TYPE = 'NEUTRAL';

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

function formatCitationEntry(row = {}) {
  return {
    work_id: toOptionalInteger(row.work_id),
    title: row.title || null,
    type: normalizeType(row.type),
    publication_year: toOptionalInteger(row.publication_year),
    venue_name: row.venue_name || row.venue_abbreviated_name || null,
    venue_abbreviated_name: row.venue_abbreviated_name || null,
    doi: row.doi || null,
    authors: row.authors || null,
    authors_count: toOptionalInteger(row.authors_count) || 0,
    open_access: toOptionalBoolean(row.open_access),
    citation_type: row.citation_type || DEFAULT_CITATION_TYPE,
    citation_status: row.citation_status || null,
    citation_context: row.citation_context || null
  };
}

function formatUnresolvedReference(row = {}) {
  return {
    cited_doi: row.cited_doi || null,
    status: row.status || 'PENDING',
    citation_type: row.citation_type || DEFAULT_CITATION_TYPE,
    created_at: row.created_at || null,
    resolved_at: row.resolved_at || null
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
  DEFAULT_CITATION_TYPE,
  formatCitationWork,
  formatCitationEntry,
  formatUnresolvedReference,
  formatRelatedWork
};
