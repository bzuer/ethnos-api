const isPresentParam = (value) => {
  if (value === undefined || value === null) return false;
  return typeof value !== 'string' || value.trim() !== '';
};

const pickParam = (query, ...names) => {
  const source = query || {};
  for (const name of names) {
    const value = source[name];
    if (isPresentParam(value)) return typeof value === 'string' ? value.trim() : value;
  }
  return undefined;
};

module.exports = { pickParam };
