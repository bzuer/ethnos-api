const { sequelize } = require('../config/database');
const cacheService = require('./cache.service');
const { logger } = require('../middleware/errorHandler');

const STATS_TABLES = [
  ['total_works', 'works'],
  ['total_publications', 'publications'],
  ['total_researchers', 'persons'],
  ['total_organizations', 'organizations'],
  ['total_venues', 'venues'],
  ['total_courses', 'courses']
];

const readPositiveInt = (value, fallback) => {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const STATEMENT_MS = readPositiveInt(process.env.HOMEPAGE_STATS_STATEMENT_MS, 30000);
const REFRESH_MS = readPositiveInt(process.env.HOMEPAGE_STATS_REFRESH_MS, 3600000);
const RETRY_BASE_MS = readPositiveInt(process.env.HOMEPAGE_STATS_RETRY_MS, 30000);
const RETRY_MAX_MS = 600000;
const SNAPSHOT_CACHE_KEY = 'homepage:stats:v1';
const SNAPSHOT_CACHE_TTL_SECONDS = 7 * 24 * 3600;

const statementSeconds = (ms) => Math.max(1, Math.round(ms / 100) / 10);

const retryDelay = (failures, baseMs = RETRY_BASE_MS, maxMs = RETRY_MAX_MS) => {
  const attempt = Math.max(1, failures);
  return Math.min(maxMs, baseMs * (2 ** (attempt - 1)));
};

const isValidSnapshot = (value) => Boolean(
  value
  && typeof value === 'object'
  && value.totals
  && typeof value.totals === 'object'
  && STATS_TABLES.some(([key]) => Number.isFinite(value.totals[key]))
);

class HomepageStatsService {
  constructor() {
    this.snapshot = null;
    this.timer = null;
    this.failures = 0;
    this.inFlight = null;
    this.running = false;
    this.stopped = false;
  }

  async countTable(table) {
    const [row] = await sequelize.query(
      `SET STATEMENT max_statement_time=${statementSeconds(STATEMENT_MS)} FOR SELECT COUNT(*) AS total FROM ${table}`,
      { type: sequelize.QueryTypes.SELECT }
    );
    const total = parseInt(row?.total, 10);
    if (!Number.isFinite(total)) {
      throw new Error(`COUNT(*) on ${table} returned no value`);
    }
    return total;
  }

  refresh() {
    if (!this.inFlight) {
      this.inFlight = this._collect().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  async _collect() {
    const previous = this.snapshot?.totals || {};
    const totals = {};
    const failedTables = [];

    for (const [key, table] of STATS_TABLES) {
      if (this.stopped) return { snapshot: this.snapshot, complete: false };
      try {
        totals[key] = await this.countTable(table);
      } catch (error) {
        failedTables.push(table);
        totals[key] = Number.isFinite(previous[key]) ? previous[key] : null;
        logger.warn('Homepage stats count failed', { table, error: error.message });
      }
    }

    const complete = failedTables.length === 0;
    if (failedTables.length === STATS_TABLES.length) {
      logger.error('Failed to refresh homepage stats', { failed_tables: failedTables });
      return { snapshot: this.snapshot, complete: false };
    }

    const snapshot = { totals, collected_at: new Date().toISOString(), complete };
    this.snapshot = snapshot;
    if (complete) {
      logger.info('Homepage stats refreshed', { totals });
      await cacheService.set(SNAPSHOT_CACHE_KEY, snapshot, SNAPSHOT_CACHE_TTL_SECONDS);
    } else {
      logger.warn('Homepage stats partially refreshed', { failed_tables: failedTables });
    }
    return { snapshot, complete };
  }

  async _restore() {
    if (this.snapshot) return;
    try {
      const cached = await cacheService.get(SNAPSHOT_CACHE_KEY);
      if (!this.snapshot && isValidSnapshot(cached)) {
        this.snapshot = cached;
        logger.info('Homepage stats restored from cache', { collected_at: cached.collected_at });
      }
    } catch (error) {
      logger.warn('Homepage stats cache restore failed', { error: error.message });
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this._restore().finally(() => this._run());
  }

  async _run() {
    if (!this.running) return;
    let complete = false;
    try {
      const result = await this.refresh();
      complete = result?.complete === true;
    } catch (error) {
      logger.error('Homepage stats refresh crashed', { error: error.message });
    }
    this.failures = complete ? 0 : this.failures + 1;
    this._schedule(complete ? REFRESH_MS : retryDelay(this.failures));
  }

  _schedule(delayMs) {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._run(), delayMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    this.running = false;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  getSnapshot() {
    return this.snapshot;
  }

  getTotal(key, fallback) {
    const total = this.snapshot?.totals?.[key];
    return Number.isFinite(total) ? total : fallback;
  }
}

const service = new HomepageStatsService();

module.exports = service;
module.exports.HomepageStatsService = HomepageStatsService;
module.exports.retryDelay = retryDelay;
module.exports.statementSeconds = statementSeconds;
module.exports.STATS_TABLES = STATS_TABLES;
