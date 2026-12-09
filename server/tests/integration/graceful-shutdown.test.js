import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import {
  isDraining,
  setDraining,
  createShutdownManager,
} from "../../src/lifecycle/shutdown.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";

test("Production Graceful Shutdown & Health Probes (Integration Tests)", async (t) => {
  let server;
  let baseUrl;

  t.before(async () => {
    setDraining(false);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  t.after(async () => {
    delete app.locals.readinessDbPool;
    delete app.locals.readinessRedis;
    setDraining(false);
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeEmailQueue();
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    if (redisClient.status !== "end") {
      await redisClient.quit();
    }
    await pool.end();
  });

  await t.test("should return 200 OK for /health/live and /health/ready when healthy", async () => {
    const liveRes = await fetch(`${baseUrl}/health/live`);
    const liveBody = await liveRes.json();
    assert.strictEqual(liveRes.status, 200);
    assert.strictEqual(liveBody.status, "alive");
    assert.strictEqual(typeof liveBody.uptime_seconds, "number");

    const readyRes = await fetch(`${baseUrl}/health/ready`);
    const readyBody = await readyRes.json();
    assert.strictEqual(readyRes.status, 200);
    assert.strictEqual(readyBody.ready, true);
    assert.strictEqual(readyBody.status, "ready");
    assert.strictEqual(readyBody.checks.postgres, "up");
    assert.strictEqual(readyBody.checks.redis, "up");
  });

  await t.test("should return 503 degraded when PostgreSQL readiness probe fails", async () => {
    app.locals.readinessDbPool = {
      query: async () => {
        throw new Error("Simulated Postgres outage");
      },
    };

    try {
      const res = await fetch(`${baseUrl}/health/ready`);
      const body = await res.json();
      assert.strictEqual(res.status, 503);
      assert.strictEqual(body.ready, false);
      assert.strictEqual(body.status, "degraded");
      assert.strictEqual(body.checks.postgres, "down");
      assert.strictEqual(body.checks.redis, "up");
    } finally {
      delete app.locals.readinessDbPool;
    }
  });

  await t.test("should mark /health/ready 503 draining and drain resources in strict order idempotently", async () => {
    const events = [];

    let markRequestArrived;
    const requestArrived = new Promise((resolve) => {
      markRequestArrived = resolve;
    });

    // Isolated ephemeral server to verify HTTP draining during shutdown
    const tempApp = (req, res) => {
      if (req.url === "/slow") {
        markRequestArrived();
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ completed: true }));
        }, 80);
        return;
      }
      res.writeHead(200);
      res.end("ok");
    };
    const tempServer = http.createServer(tempApp);
    await new Promise((resolve) => tempServer.listen(0, resolve));
    const tempUrl = `http://localhost:${tempServer.address().port}`;

    // Start an in-flight slow HTTP request and wait until server accepts it
    const inFlightRequest = fetch(`${tempUrl}/slow`).then((r) => r.json());
    await requestArrived;

    let exitCodeObserved = null;
    const manager = createShutdownManager({
      server: tempServer,
      stopWorkers: [
        async () => {
          events.push("worker_stopped");
        },
      ],
      closeQueues: [
        async () => {
          events.push("queue_closed");
        },
      ],
      redisClients: [
        {
          status: "ready",
          quit: async () => {
            events.push("redis_quit");
          },
        },
      ],
      dbPool: {
        end: async () => {
          events.push("postgres_ended");
        },
      },
      timeoutMs: 5000,
      logger: { log: () => {}, error: () => {} },
      exitFn: (code) => {
        exitCodeObserved = code;
      },
    });

    // Trigger concurrent SIGTERM + SIGINT calls (must execute single-flight once)
    const p1 = manager.shutdown("SIGTERM");
    const p2 = manager.shutdown("SIGINT");
    assert.strictEqual(p1, p2, "Concurrent signals must reuse single-flight shutdown promise");
    assert.strictEqual(isDraining(), true, "Draining flag must activate immediately");

    // Verify main server /health/ready immediately returns 503 draining
    const readyDuringDrain = await fetch(`${baseUrl}/health/ready`);
    const readyDrainBody = await readyDuringDrain.json();
    assert.strictEqual(readyDuringDrain.status, 503);
    assert.strictEqual(readyDrainBody.status, "draining");

    const [slowResult, shutdownSummary] = await Promise.all([inFlightRequest, p1]);

    assert.strictEqual(slowResult.completed, true, "In-flight request must finish cleanly before exit");
    assert.strictEqual(exitCodeObserved, 0);
    assert.deepStrictEqual(events, [
      "worker_stopped",
      "queue_closed",
      "redis_quit",
      "postgres_ended",
    ]);
    assert.deepStrictEqual(shutdownSummary.completedSteps, [
      "workers_stopped",
      "http_drained",
      "queues_closed",
      "redis_closed",
      "postgres_closed",
    ]);

    setDraining(false);
  });
});
