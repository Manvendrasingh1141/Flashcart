import http from "node:http";
import app from "./src/app.js";
import config from "./src/configs/env.js";
import pool from "./src/configs/postgres.js";
import { redisClient } from "./src/configs/redis.js";
import { closeAllQueues } from "./src/queues/index.js";
import { createShutdownManager } from "./src/lifecycle/shutdown.js";
import { createWorkerRuntime } from "./src/workers/worker-runtime.js";

const server = http.createServer(app);

// Verify PostgreSQL connectivity at startup without holding a client
pool.query("SELECT 1")
  .then(() => {
    console.log("Connected to PostgreSQL!");
  })
  .catch((err) => {
    console.error("PostgreSQL connection error:", err);
  });

const stopWorkers = [];

// API replicas stay API-only by default. Combined dev execution must be opted in explicitly;
// production deployments must run the dedicated `worker.js` process separately.
if (process.env.ENABLE_BACKGROUND_WORKERS === "true") {
  const combinedRuntime = createWorkerRuntime({ mode: "combined" });
  combinedRuntime.start();
  stopWorkers.push(() => combinedRuntime.stop());
  console.log("[Startup] Combined background worker runtime started.");
}

const shutdownManager = createShutdownManager({
  server,
  stopWorkers,
  closeQueues: [() => closeAllQueues()],
  redisClients: [redisClient],
  dbPool: pool,
  timeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS || 15000),
  exitFn: (code) => process.exit(code),
});

shutdownManager.registerSignalHandlers();

server.listen(config.PORT, () => {
  console.log(`Server is running on port ${config.PORT}`);
});
