import http from "node:http";
import pool from "./src/configs/postgres.js";
import { redisClient } from "./src/configs/redis.js";
import { closeAllQueues } from "./src/queues/index.js";
import { createShutdownManager } from "./src/lifecycle/shutdown.js";
import {
  createWorkerHealthApp,
  createWorkerRuntime,
} from "./src/workers/worker-runtime.js";

const runtime = createWorkerRuntime({ mode: "worker" });
const healthApp = createWorkerHealthApp(runtime);
const healthServer = http.createServer(healthApp);

// Verify PostgreSQL connectivity at startup
pool.query("SELECT 1")
  .then(() => {
    console.log("[Worker] Connected to PostgreSQL!");
  })
  .catch((err) => {
    console.error("[Worker] PostgreSQL connection error:", err.message);
  });

runtime.start();

const shutdownManager = createShutdownManager({
  server: healthServer,
  stopWorkers: [() => runtime.stop()],
  closeQueues: [() => closeAllQueues()],
  redisClients: [redisClient],
  dbPool: pool,
  timeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS || 15000),
  exitFn: (code) => process.exit(code),
});

shutdownManager.registerSignalHandlers();

const healthPort = runtime.validated.healthPort;
healthServer.listen(healthPort, () => {
  console.log(`[Worker] Dedicated worker runtime health server listening on port ${healthPort}`);
});
