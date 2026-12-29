const { afterEach } = require('node:test');

const restoreStack = [];

const restoreStubs = () => {
  while (restoreStack.length > 0) {
    const restore = restoreStack.pop();
    restore();
  }
};

const stubMethod = (target, methodName, replacement) => {
  const original = target[methodName];
  target[methodName] = replacement;
  restoreStack.push(() => {
    target[methodName] = original;
  });
};

const stubResolved = (target, methodName, value) => {
  stubMethod(target, methodName, async () => value);
};

const pageMeta = (page = 1, limit = 10, total = 2) => ({
  page,
  limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / limit)),
  hasNext: page * limit < total,
  hasPrev: page > 1,
});

afterEach(() => {
  restoreStubs();
});

module.exports = { stubMethod, stubResolved, restoreStubs, pageMeta };
