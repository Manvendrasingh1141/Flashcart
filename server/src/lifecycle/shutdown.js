import pool from "../configs/postgres.js";
import { redisClient } from "../configs/redis.js";

let draining = false;

export const isDraining = () => draining;

export const setDraining = (value) => {
  draining = Boolean(value);
};

const withTimeout = (promise, timeoutMs, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * Evaluate database and Redis readiness for load balancer probes.
 */
export async function checkReadiness({
  dbPool = pool,
  redis = redisClient,
  timeoutMs = Number(process.env.READINESS_TIMEOUT_MS || 4500),
} = {}) {
  if (draining) {
    return {
      ready: false,
      status: "draining",
      checks: {
        postgres: "draining",
        redis: "draining",
      },
    };
  }

  let pgOk = false;
  let redisOk = false;

  const [pgResult, redisResult] = await Promise.allSettled([
    withTimeout(dbPool.query("SELECT 1"), timeoutMs, "postgres"),
    withTimeout(redis.ping(), timeoutMs, "redis"),
  ]);

  pgOk = pgResult.status === "fulfilled";
  redisOk = redisResult.status === "fulfilled" && redisResult.value === "PONG";

  const ready = pgOk && redisOk;
  return {
    ready,
    status: ready ? "ready" : "degraded",
    checks: {
      postgres: pgOk ? "up" : "down",
      redis: redisOk ? "up" : "down",
    },
  };
}

/**
 * Create an idempotent, ordered graceful shutdown manager.
 * Order: setDraining -> stop workers/schedulers -> drain HTTP -> close queues -> quit Redis -> close pg.Pool
 */
export function createShutdownManager({
  server = null,
  stopWorkers = [],
  closeQueues = [],
  redisClients = [],
  dbPool = null,
  timeoutMs = 15000,
  logger = console,
  exitFn = null,
} = {}) {
  let shutdownPromise = null;

  const shutdown = (signal = "SIGTERM") => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      logger.log?.(`[Shutdown] Received ${signal}. Starting graceful connection draining...`);
      setDraining(true);

      let forceTimer = null;
      if (typeof exitFn === "function" && timeoutMs > 0) {
        forceTimer = setTimeout(() => {
          logger.error?.(`[Shutdown] Forced exit after ${timeoutMs}ms timeout.`);
          exitFn(1);
        }, timeoutMs);
        if (forceTimer.unref) forceTimer.unref();
      }

      const completedSteps = [];
      let hadError = false;

      try {
        // 1. Stop background schedulers, pollers, and BullMQ workers
        for (const stopFn of stopWorkers) {
          if (typeof stopFn === "function") {
            try {
              await stopFn();
            } catch (err) {
              hadError = true;
              logger.error?.("[Shutdown] Error stopping worker:", err?.message || err);
            }
          }
        }
        completedSteps.push("workers_stopped");

        // 2. Stop accepting new HTTP requests, close idle keep-alive sockets, and drain active connections
        if (server && server.listening) {
          server.closeIdleConnections?.();
          await new Promise((resolve, reject) => {
            server.close((err) => {
              if (err) reject(err);
              else resolve();
            });
          });
        }
        completedSteps.push("http_drained");

        // 3. Close BullMQ producer queues cleanly
        for (const closeQueueFn of closeQueues) {
          if (typeof closeQueueFn === "function") {
            try {
              await closeQueueFn();
            } catch (err) {
              hadError = true;
              logger.error?.("[Shutdown] Error closing queue:", err?.message || err);
            }
          }
        }
        completedSteps.push("queues_closed");

        // 4. Quit shared Redis clients
        for (const client of redisClients) {
          if (client && client.status !== "end") {
            try {
              await client.quit();
            } catch (err) {
              hadError = true;
              logger.error?.("[Shutdown] Error closing Redis client:", err?.message || err);
            }
          }
        }
        completedSteps.push("redis_closed");

        // 5. Close PostgreSQL pool last after all HTTP handlers & workers finish
        if (dbPool && typeof dbPool.end === "function") {
          try {
            await dbPool.end();
          } catch (err) {
            hadError = true;
            logger.error?.("[Shutdown] Error closing PostgreSQL pool:", err?.message || err);
          }
        }
        completedSteps.push("postgres_closed");

        logger.log?.("[Shutdown] Graceful teardown complete:", completedSteps.join(" -> "));
        return {
          signal,
          completedSteps,
          hadError,
        };
      } finally {
        if (forceTimer) {
          clearTimeout(forceTimer);
        }
        if (typeof exitFn === "function") {
          exitFn(hadError ? 1 : 0);
        }
      }
    })();

    return shutdownPromise;
  };

  const registerSignalHandlers = () => {
    const onSigterm = () => shutdown("SIGTERM");
    const onSigint = () => shutdown("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    return () => {
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
    };
  };

  return {
    shutdown,
    registerSignalHandlers,
  };
}
