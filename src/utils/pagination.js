function createPagination(page, limit, total, offset) {
  const itemsPerPage = Math.max(1, parseInt(limit, 10) || 10);
  const parsedOffset = parseInt(offset, 10);
  const hasOffset = Number.isFinite(parsedOffset);
  const servedOffset = hasOffset ? Math.max(0, parsedOffset) : null;
  const currentPage = hasOffset
    ? Math.floor(servedOffset / itemsPerPage) + 1
    : Math.max(1, parseInt(page, 10) || 1);
  const totalItems = Math.max(0, parseInt(total, 10) || 0);
  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / itemsPerPage);
  const effectiveOffset = hasOffset ? servedOffset : (currentPage - 1) * itemsPerPage;

  return {
    page: currentPage,
    limit: itemsPerPage,
    total: totalItems,
    totalPages,
    hasNext: effectiveOffset + itemsPerPage < totalItems,
    hasPrev: effectiveOffset > 0,
    offset: effectiveOffset
  };
}

function normalizePagination(query) {
  const limit = Math.min(Math.max(1, parseInt(query.limit, 10) || 10), 100);
  const rawOffset = parseInt(query.offset, 10);
  if (query.offset !== undefined && query.offset !== null && query.offset !== '' && Number.isFinite(rawOffset)) {
    const offset = Math.max(0, rawOffset);
    return { page: Math.floor(offset / limit) + 1, limit, offset };
  }
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  return { page, limit, offset: (page - 1) * limit };
}

module.exports = {
  createPagination,
  normalizePagination
};
