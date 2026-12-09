import test from "node:test";
import assert from "node:assert/strict";
import { validateEnv } from "../../src/configs/env.js";
import { createPoolConfig } from "../../src/configs/postgres.js";

const baseEnv = {
  NODE_ENV: "test",
  PORT: "3001",
  REDIS_URL: "redis://127.0.0.1:6379",
  POSTGRES_URL: "postgresql://flashcart:pw@127.0.0.1:5432/flashcart_test",
  JWT_SECRET: "test_jwt_secret_minimum_32_chars_ok",
};

test("Step 68 Unit — PostgreSQL Pool Tuning & Validation", async (t) => {
  await t.test("validateEnv and createPoolConfig apply tuned pool defaults and explicit overrides", () => {
    const defaultCfg = validateEnv(baseEnv);
    const defaultPool = createPoolConfig(defaultCfg);
    assert.strictEqual(defaultPool.max, 20);
    assert.strictEqual(defaultPool.idleTimeoutMillis, 30000);
    assert.strictEqual(defaultPool.connectionTimeoutMillis, 15000);
    assert.strictEqual(defaultPool.statement_timeout, 10000);

    const customCfg = validateEnv({
      ...baseEnv,
      PG_POOL_MAX: "40",
      PG_POOL_IDLE_TIMEOUT_MS: "15000",
      PG_POOL_CONNECTION_TIMEOUT_MS: "3000",
      PG_STATEMENT_TIMEOUT_MS: "8000",
    });
    const customPool = createPoolConfig(customCfg);
    assert.strictEqual(customPool.max, 40);
    assert.strictEqual(customPool.idleTimeoutMillis, 15000);
    assert.strictEqual(customPool.connectionTimeoutMillis, 3000);
    assert.strictEqual(customPool.statement_timeout, 8000);
  });

  await t.test("validateEnv rejects out-of-range PG_POOL_* parameters", () => {
    assert.throws(() => validateEnv({ ...baseEnv, PG_POOL_MAX: "0" }), /PG_POOL_MAX/);
    assert.throws(() => validateEnv({ ...baseEnv, PG_POOL_MAX: "250" }), /PG_POOL_MAX/);
    assert.throws(
      () => validateEnv({ ...baseEnv, PG_POOL_CONNECTION_TIMEOUT_MS: "10" }),
      /PG_POOL_CONNECTION_TIMEOUT_MS/
    );
    assert.throws(() => validateEnv({ ...baseEnv, PG_STATEMENT_TIMEOUT_MS: "-1" }), /PG_STATEMENT_TIMEOUT_MS/);
  });
});
