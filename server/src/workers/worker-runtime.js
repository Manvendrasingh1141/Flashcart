import express from "express";
import pool from "../configs/postgres.js";
import { redisClient } from "../configs/redis.js";
import { validateEnv } from "../configs/env.js";
import { checkReadiness } from "../lifecycle/shutdown.js";
import { getMetrics, getMetricsContentType } from "../services/cache.metrics.js";
import { setOutboxPendingGauge } from "../services/metrics.service.js";
import { OutboxRepository } from "../repositories/outbox.repository.js";
import flashSaleScheduler from "../services/flash-sale-scheduler.service.js";
import outboxPublisher from "./outbox-publisher.worker.js";
import inventoryReconciliationWorker from "./inventory-reconciliation.worker.js";
import { createInventoryReleaseWorker } from "./inventory-release.worker.js";
import { createOrderNotificationWorker } from "./order-notification.worker.js";
import { createEmailWorker } from "./email.worker.js";

function parseFlag(value, defaultValue = true) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["true", "1", "yes"].includes(normalized)) return true;
  if (["false", "0", "no"].includes(normalized)) return false;
  throw new Error(`Invalid boolean worker flag value: ${value}`);
}

/**
 * Parse and validate explicit worker configuration flags.
 */
export function validateWorkerConfig(rawEnv = process.env) {
  const baseConfig = validateEnv(rawEnv);

  const healthPortRaw = rawEnv.WORKER_HEALTH_PORT || "3002";
  const healthPort = Number(healthPortRaw);
  if (!Number.isInteger(healthPort) || healthPort < 1 || healthPort > 65535) {
    throw new Error(`Invalid WORKER_HEALTH_PORT value: ${healthPortRaw}`);
  }

  return {
    baseConfig,
    healthPort,
    roles: {
      scheduler: parseFlag(rawEnv.WORKER_RUN_SCHEDULER, true),
      outbox: parseFlag(rawEnv.WORKER_RUN_OUTBOX, true),
      reconciliation: parseFlag(rawEnv.WORKER_RUN_RECONCILER, true),
      inventoryRelease: parseFlag(rawEnv.WORKER_RUN_RELEASE, true),
      orderNotification: parseFlag(rawEnv.WORKER_RUN_NOTIFICATIONS, true),
      email: parseFlag(rawEnv.WORKER_RUN_EMAIL, true),
    },
  };
}

/**
 * Orchestrate background periodic loops and BullMQ consumers as an observable runtime.
 * Supports running in dedicated worker mode (worker.js) or explicit combined dev mode.
 */
export function createWorkerRuntime({
  mode = "worker",
  rawEnv = process.env,
  roles = null,
  scheduler = flashSaleScheduler,
  outbox = outboxPublisher,
  reconciler = inventoryReconciliationWorker,
  releaseWorkerFactory = createInventoryReleaseWorker,
  notificationWorkerFactory = createOrderNotificationWorker,
  emailWorkerFactory = createEmailWorker,
  dbPool = pool,
  redis = redisClient,
  logger = console,
} = {}) {
  const validated = validateWorkerConfig(rawEnv);
  const effectiveRoles = {
    ...validated.roles,
    ...(roles || {}),
  };

  let started = false;
  let draining = false;
  let startedAt = null;
  let stopPromise = null;

  const bullmqWorkers = {};

  function start() {
    if (started) {
      return getStatus();
    }

    draining = false;
    started = true;
    startedAt = new Date().toISOString();

    if (effectiveRoles.scheduler) {
      scheduler.start();
    }
    if (effectiveRoles.outbox) {
      outbox.start();
    }
    if (effectiveRoles.reconciliation) {
      reconciler.start();
    }

    if (effectiveRoles.inventoryRelease) {
      bullmqWorkers.inventoryRelease = releaseWorkerFactory();
    }
    if (effectiveRoles.orderNotification) {
      bullmqWorkers.orderNotification = notificationWorkerFactory();
    }
    if (effectiveRoles.email) {
      bullmqWorkers.email = emailWorkerFactory();
    }

    logger.log?.(
      `[WorkerRuntime] Started (${mode}) active roles:`,
      Object.entries(effectiveRoles)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name)
        .join(", ") || "none"
    );

    return getStatus();
  }

  async function stop() {
    if (stopPromise) {
      return stopPromise;
    }

    stopPromise = (async () => {
      draining = true;

      // 1. Stop periodic timers & wait for any in-flight batches/ticks to settle
      await Promise.all([
        Promise.resolve(scheduler?.stop?.()).catch((err) => {
          logger.error?.("[WorkerRuntime] Error stopping scheduler:", err?.message || err);
        }),
        Promise.resolve(outbox?.stop?.()).catch((err) => {
          logger.error?.("[WorkerRuntime] Error stopping outbox publisher:", err?.message || err);
        }),
        Promise.resolve(reconciler?.stop?.()).catch((err) => {
          logger.error?.("[WorkerRuntime] Error stopping reconciler:", err?.message || err);
        }),
      ]);

      // 2. Close BullMQ queue consumers gracefully (completes active jobs or releases locks cleanly)
      for (const [name, worker] of Object.entries(bullmqWorkers)) {
        if (worker && typeof worker.close === "function") {
          try {
            await worker.close();
          } catch (err) {
            logger.error?.(`[WorkerRuntime] Error closing ${name} worker:`, err?.message || err);
          }
        }
        if (worker?.redisConnection && worker.redisConnection.status !== "end") {
          await worker.redisConnection.quit().catch(() => {});
        }
      }

      started = false;
      logger.log?.("[WorkerRuntime] All background workers stopped gracefully.");
    })();

    return stopPromise;
  }

  function getStatus() {
    const bullStatus = {};
    for (const [name, worker] of Object.entries(bullmqWorkers)) {
      bullStatus[name] = {
        enabled: true,
        running: typeof worker?.isRunning === "function" ? Boolean(worker.isRunning()) : !worker?.closing,
        closing: Boolean(worker?.closing),
        redis_status: worker?.redisConnection?.status || "unknown",
      };
    }

    return {
      mode,
      started,
      draining,
      started_at: startedAt,
      roles: effectiveRoles,
      periodic_loops: {
        scheduler: {
          enabled: effectiveRoles.scheduler,
          running: Boolean(scheduler?.isRunning),
          in_flight: Boolean(scheduler?.activeTickPromise),
        },
        outbox: {
          enabled: effectiveRoles.outbox,
          running: Boolean(outbox?.isRunning),
          in_flight: Boolean(outbox?.inFlightTick),
        },
        reconciliation: {
          enabled: effectiveRoles.reconciliation,
          running: Boolean(reconciler?.isRunning),
          in_flight: Boolean(reconciler?.inFlight),
        },
      },
      bullmq_workers: bullStatus,
    };
  }

  async function getHealthReport({ readinessDbPool = dbPool, readinessRedis = redis } = {}) {
    if (draining) {
      return {
        ready: false,
        status: "draining",
        checks: {
          postgres: "draining",
          redis: "draining",
          workers: "draining",
        },
        runtime: getStatus(),
      };
    }

    const baseReadiness = await checkReadiness({
      dbPool: readinessDbPool,
      redis: readinessRedis,
    });

    const bullEntries = Object.entries(bullmqWorkers);
    const workersHealthy = bullEntries.every(([, worker]) => {
      const redisStatus = worker?.redisConnection?.status;
      return (
        !worker?.closing &&
        (!redisStatus || ["wait", "ready", "connect", "connecting"].includes(redisStatus))
      );
    });

    const ready = Boolean(started && baseReadiness.ready && workersHealthy);
    return {
      ready,
      status: ready ? "ready" : "degraded",
      checks: {
        ...baseReadiness.checks,
        workers: started ? (workersHealthy ? "up" : "degraded") : "stopped",
      },
      runtime: getStatus(),
    };
  }

  return {
    validated,
    start,
    stop,
    getStatus,
    getHealthReport,
  };
}

/**
 * Lightweight Express app for the dedicated worker process exposing health & Prometheus metrics.
 */
export function createWorkerHealthApp(runtime) {
  const healthApp = express();

  healthApp.get("/health/live", (_req, res) => {
    return res.status(200).json({
      status: "alive",
      role: "worker",
      uptime_seconds: Number(process.uptime().toFixed(2)),
    });
  });

  healthApp.get("/health/ready", async (_req, res) => {
    const report = await runtime.getHealthReport({
      readinessDbPool: healthApp.locals.readinessDbPool,
      readinessRedis: healthApp.locals.readinessRedis,
    });
    return res.status(report.ready ? 200 : 503).json(report);
  });

  healthApp.get("/health/workers", (_req, res) => {
    return res.status(200).json(runtime.getStatus());
  });

  healthApp.get("/metrics", async (_req, res, next) => {
    try {
      try {
        const pendingCount = await OutboxRepository.getPendingCount();
        setOutboxPendingGauge(pendingCount);
      } catch {
        // Keep /metrics available even if DB query transiently fails
      }
      res.setHeader("Content-Type", getMetricsContentType());
      return res.send(await getMetrics());
    } catch (err) {
      return next(err);
    }
  });

  return healthApp;
}
