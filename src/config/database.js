const { Sequelize } = require('sequelize');
const fs = require('fs');
const path = require('path');
try { require('dotenv').config({ path: '/etc/node-backend.env', quiet: true }); } catch (_) {}
const mysql = require('mysql2/promise');
const { DEFAULT_MS } = require('../utils/db');
const { logger, POOL_EXHAUSTED_CODES } = require('../middleware/errorHandler');

const SESSION_STATEMENT_BUDGET = `SET SESSION max_statement_time = ${(DEFAULT_MS / 1000).toFixed(1)}`;
const POOL_ACQUIRE_TIMEOUT_MS = DEFAULT_MS;
const MYSQL2_QUEUE_LIMIT = 100;

const config = {
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  database: process.env.DB_NAME || 'data_db',
  username: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  dialect: 'mariadb',
  keepDefaultTimezone: true,
  dialectOptions: {
    timezone: 'local',
    initSql: SESSION_STATEMENT_BUDGET,
    ...(process.env.DB_SSL === 'true' && fs.existsSync(path.join(__dirname, '../../ssl/mysql-client-cert.pem')) ? {
      ssl: {
        cert: fs.readFileSync(path.join(__dirname, '../../ssl/mysql-client-cert.pem')),
        key: fs.readFileSync(path.join(__dirname, '../../ssl/mysql-client-key.pem')),
        ca: fs.readFileSync(path.join(__dirname, '../../ssl/mysql-server-cert.pem')),
        rejectUnauthorized: process.env.NODE_ENV === 'production'
      }
    } : {})
  },
  pool: {
    max: 20,
    min: 0,
    acquire: POOL_ACQUIRE_TIMEOUT_MS,
    idle: 10000,
    maxUses: 100,
  },
  logging: process.env.NODE_ENV === 'development' ? console.log : false,
  define: {
    timestamps: false,
    freezeTableName: true,
  },
};

const sequelize = new Sequelize(config);

const testConnection = async () => {
  try {
    await sequelize.authenticate();
    logger.info('Database connection established successfully');
    return true;
  } catch (error) {
    logger.error('Unable to connect to database', { error: error.message });
    return false;
  }
};

const rawPool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'data_db',
  waitForConnections: true,
  connectionLimit: 5,
  queueLimit: MYSQL2_QUEUE_LIMIT,
  idleTimeout: 300000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

rawPool.pool.on('connection', (connection) => {
  connection.query(SESSION_STATEMENT_BUDGET, (error) => {
    if (!error) return;
    logger.error('Session statement budget could not be set; dropping the connection', { error: error.message });
    connection.destroy();
  });
});

const poolError = (code, message) => Object.assign(new Error(message), { code });

const acquireConnection = () => new Promise((resolve, reject) => {
  let settled = false;
  const timer = setTimeout(() => {
    settled = true;
    reject(poolError(POOL_EXHAUSTED_CODES.ACQUIRE_TIMEOUT, `No database connection became free within ${POOL_ACQUIRE_TIMEOUT_MS}ms`));
  }, POOL_ACQUIRE_TIMEOUT_MS);

  rawPool.getConnection().then((connection) => {
    if (settled) {
      connection.release();
      return;
    }
    settled = true;
    clearTimeout(timer);
    resolve(connection);
  }, (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(error.message === 'Queue limit reached.'
      ? poolError(POOL_EXHAUSTED_CODES.QUEUE_FULL, `More than ${MYSQL2_QUEUE_LIMIT} queries are waiting for a database connection`)
      : error);
  });
});

const withConnection = async (operation) => {
  const connection = await acquireConnection();
  try {
    return await operation(connection);
  } finally {
    connection.release();
  }
};

const pool = {
  query: (...args) => withConnection((connection) => connection.query(...args)),
  execute: (...args) => withConnection((connection) => connection.execute(...args)),
  end: () => rawPool.end()
};

const closePool = async () => {
  try {
    await pool.end();
    logger.info('MySQL2 pool closed');
    return true;
  } catch (error) {
    logger.error('Error closing MySQL2 pool', { error: error.message });
    return false;
  }
};

module.exports = {
  sequelize,
  testConnection,
  config,
  pool,
  closePool,
};
