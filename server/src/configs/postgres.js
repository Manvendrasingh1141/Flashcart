import config from "./env.js";
import { Pool } from "pg";

export function createPoolConfig(envConfig = config) {
  const poolConfig = {
    connectionString: envConfig.POSTGRES_URL,
    max: envConfig.PG_POOL_MAX ?? 20,
    idleTimeoutMillis: envConfig.PG_POOL_IDLE_TIMEOUT_MS ?? 30000,
    connectionTimeoutMillis: envConfig.PG_POOL_CONNECTION_TIMEOUT_MS ?? 15000,
    "ssl-mode": {
      rejectUnauthorized: false,
    },
  };

  if (Number.isInteger(envConfig.PG_STATEMENT_TIMEOUT_MS) && envConfig.PG_STATEMENT_TIMEOUT_MS > 0) {
    poolConfig.statement_timeout = envConfig.PG_STATEMENT_TIMEOUT_MS;
  }

  return poolConfig;
}

const pool = new Pool(createPoolConfig(config));

pool.on("error", (err) => {
  console.error("[Postgres Pool Error] Unexpected idle client error:", err?.message || err);
});

export default pool;
