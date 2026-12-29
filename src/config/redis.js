const { createClient } = require('redis');
try { require('dotenv').config({ path: '/etc/node-backend.env', quiet: true }); } catch (_) {}
const { logger } = require('../middleware/errorHandler');

const redisConfig = {
  host: process.env.REDIS_HOST || 'localhost',
  port: process.env.REDIS_PORT || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  connectTimeoutMs: 250,
  commandTimeoutMs: 250,
  cooldownMs: 10000
};

let client = null;
let connectPromise = null;
let lastFailureAt = 0;

class RedisTimeoutError extends Error {
  constructor(operation, ms) {
    super(`Redis ${operation} timed out after ${ms}ms`);
    this.name = 'RedisTimeoutError';
  }
}

const isRedisDisabled = () => process.env.REDIS_DISABLED === 'true' || process.env.NODE_ENV === 'test';

const resolveClient = () => (client && client.isOpen && client.isReady ? client : null);

const withDeadline = (promise, ms, operation) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RedisTimeoutError(operation, ms)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
};

const discard = (instance, reason) => {
  lastFailureAt = Date.now();
  if (client === instance) client = null;
  try {
    if (instance.isOpen) instance.destroy();
  } catch (_) {
  }
  logger.warn('Redis unavailable; skipping it for the cooldown', {
    reason,
    cooldown_ms: redisConfig.cooldownMs
  });
};

const connect = async () => {
  const url = `redis://${redisConfig.password ? `:${encodeURIComponent(redisConfig.password)}@` : ''}${redisConfig.host}:${redisConfig.port}`;
  const instance = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: redisConfig.connectTimeoutMs,
      reconnectStrategy: false
    }
  });

  instance.on('error', (err) => {
    if (client === instance && !instance.isOpen) discard(instance, err.message);
  });

  try {
    await withDeadline(instance.connect(), redisConfig.connectTimeoutMs, 'connect');
    client = instance;
    logger.info('Redis connected', { host: redisConfig.host, port: redisConfig.port });
    return client;
  } catch (error) {
    discard(instance, error.message);
    return null;
  }
};

const getActiveRedisClient = async () => {
  if (isRedisDisabled()) return null;
  const ready = resolveClient();
  if (ready) return ready;
  if (connectPromise) return connectPromise;
  if (client && !client.isOpen) discard(client, 'connection closed');
  if (client || Date.now() - lastFailureAt < redisConfig.cooldownMs) return null;
  connectPromise = connect().finally(() => {
    connectPromise = null;
  });
  return connectPromise;
};

const execute = async (operation) => {
  const active = await getActiveRedisClient();
  if (!active) return { available: false };
  try {
    const value = await withDeadline(operation(active), redisConfig.commandTimeoutMs, 'command');
    return { available: true, value };
  } catch (error) {
    if (error instanceof RedisTimeoutError) discard(active, error.message);
    throw error;
  }
};

const withClient = async (operation, fallback = null) => {
  try {
    const outcome = await execute(operation);
    return outcome.available ? outcome.value : fallback;
  } catch (error) {
    logger.warn('Redis operation failed', { error: error.message });
    return fallback;
  }
};

const testRedisConnection = async () => {
  try {
    const outcome = await execute((active) => active.ping());
    return outcome.available && outcome.value === 'PONG';
  } catch (error) {
    logger.warn('Redis connection test failed', { error: error.message });
    return false;
  }
};

const quit = async () => {
  const active = client;
  client = null;
  if (!active || !active.isOpen) return;
  try {
    await withDeadline(active.quit(), redisConfig.commandTimeoutMs, 'quit');
  } catch (error) {
    logger.warn('Redis quit failed', { error: error.message });
    try {
      if (active.isOpen) active.destroy();
    } catch (_) {
    }
  }
};

if (!isRedisDisabled()) {
  getActiveRedisClient();
}

module.exports = {
  get connected() {
    return Boolean(resolveClient());
  },
  get: (key) => withClient((active) => active.get(key), null),
  setex: (key, ttl, value) => withClient((active) => active.setEx(key, ttl, value), null),
  lpush: (key, value) => withClient((active) => active.lPush(key, value), null),
  ltrim: (key, start, stop) => withClient((active) => active.lTrim(key, start, stop), null),
  expire: (key, ttl) => withClient((active) => active.expire(key, ttl), null),
  lrange: (key, start, end) => withClient((active) => active.lRange(key, start, end), []),
  execute,
  quit,
  isRedisDisabled,
  testRedisConnection,
};
