import test from "node:test";
import assert from "node:assert/strict";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { validateWorkerConfig, createWorkerRuntime } from "../../src/workers/worker-runtime.js";

const validBaseEnv = {
  NODE_ENV: "test",
  PORT: "3001",
  WORKER_HEALTH_PORT: "3002",
  REDIS_URL: "redis://127.0.0.1:6379",
  POSTGRES_URL: "postgresql://user:pass@127.0.0.1:5432/flashcart",
  JWT_SECRET: "test_jwt_secret_minimum_32_chars_ok",
};

test("Step 67 Unit — Worker Configuration & Runtime Isolation", async (t) => {
  t.after(async () => {
    if (redisClient.status !== "end") {
      await redisClient.quit();
    }
    await pool.end();
  });

  await t.test("validateWorkerConfig parses ports and selective queue-consumer flags cleanly", () => {
    const cfg = validateWorkerConfig({
      ...validBaseEnv,
      WORKER_HEALTH_PORT: "3010",
      WORKER_RUN_SCHEDULER: "false",
      WORKER_RUN_EMAIL: "0",
      WORKER_RUN_RELEASE: "true",
    });

    assert.strictEqual(cfg.healthPort, 3010);
    assert.deepStrictEqual(cfg.roles, {
      scheduler: false,
      outbox: true,
      reconciliation: true,
      inventoryRelease: true,
      orderNotification: true,
      email: false,
    });
  });

  await t.test("validateWorkerConfig fails fast on invalid WORKER_HEALTH_PORT or invalid boolean flags", () => {
    assert.throws(
      () => validateWorkerConfig({ ...validBaseEnv, WORKER_HEALTH_PORT: "70000" }),
      /WORKER_HEALTH_PORT/
    );
    assert.throws(
      () => validateWorkerConfig({ ...validBaseEnv, WORKER_RUN_SCHEDULER: "maybe" }),
      /Invalid boolean worker flag/
    );
  });

  await t.test("createWorkerRuntime starts idempotently and stops all mock loops/workers in order", async () => {
    const events = [];
    const mockLoop = (name) => ({
      isRunning: false,
      start() {
        this.isRunning = true;
        events.push(`start:${name}`);
      },
      async stop() {
        this.isRunning = false;
        events.push(`stop:${name}`);
      },
    });
    const mockBull = (name) => ({
      closing: false,
      isRunning: () => true,
      redisConnection: {
        status: "ready",
        async quit() {
          this.status = "end";
          events.push(`redis_quit:${name}`);
        },
      },
      async close() {
        this.closing = true;
        events.push(`close:${name}`);
      },
    });

    const runtime = createWorkerRuntime({
      rawEnv: validBaseEnv,
      scheduler: mockLoop("scheduler"),
      outbox: mockLoop("outbox"),
      reconciler: mockLoop("reconciler"),
      releaseWorkerFactory: () => mockBull("release"),
      notificationWorkerFactory: () => mockBull("notification"),
      emailWorkerFactory: () => mockBull("email"),
      dbPool: { query: async () => ({ rows: [{ "?column?": 1 }] }) },
      redis: { ping: async () => "PONG" },
      logger: { log: () => {}, error: () => {} },
    });

    runtime.start();
    runtime.start(); // idempotent duplicate call must not start twice
    assert.strictEqual(events.filter((e) => e.startsWith("start:")).length, 3);

    const healthy = await runtime.getHealthReport();
    assert.strictEqual(healthy.ready, true);
    assert.strictEqual(healthy.checks.workers, "up");

    await runtime.stop();
    await runtime.stop(); // idempotent duplicate stop
    assert.ok(events.includes("stop:scheduler"));
    assert.ok(events.includes("close:release"));
    assert.ok(events.includes("redis_quit:email"));

    const afterStop = await runtime.getHealthReport();
    assert.strictEqual(afterStop.ready, false);
    assert.strictEqual(afterStop.status, "draining");
  });
});
