import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { Queue, Worker } from "bullmq";
import pool from "../../src/configs/postgres.js";
import { redisClient, createBullMQProducerConnection, createBullMQWorkerConnection } from "../../src/configs/redis.js";
import { closeAllQueues } from "../../src/queues/index.js";
import {
  createWorkerHealthApp,
  createWorkerRuntime,
} from "../../src/workers/worker-runtime.js";
import { createInventoryReleaseWorker, processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { FlashSaleSchedulerService } from "../../src/services/flash-sale-scheduler.service.js";
import { OutboxPublisherWorker } from "../../src/workers/outbox-publisher.worker.js";
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { scheduleReservationExpiry, cancelReservationExpiryJob } from "../../src/queues/reservation-expiry.queue.js";
import { removeDomainEventJob } from "../../src/queues/domain-events.queue.js";

test("Step 67 Integration — Worker Lifecycle, Failure Recovery & Natural Teardown", async (t) => {
  const createdUserIds = [];
  const createdProductIds = [];
  const createdSaleIds = [];
  const createdItemIds = [];
  const createdReservationIds = [];
  const createdOutboxEventIds = [];
  const activeRunners = [];

  async function seedSaleWithStock({ allocated = 10, startOffset = "-5 minutes", endOffset = "1 hour", status = "active" } = {}) {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const userRes = await pool.query(
      `INSERT INTO users.users (full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, $2, 'dummy_hash', 'customer', 'active', CURRENT_TIMESTAMP)
       RETURNING id`,
      [`Worker User ${suffix}`, `w67_${suffix}@flashcart.com`]
    );
    const userId = userRes.rows[0].id;
    createdUserIds.push(userId);

    const prodRes = await pool.query(
      `INSERT INTO products (name, description, price, sku, status)
       VALUES ($1, 'Worker Test Item', 900.00, $2, 'active')
       RETURNING id`,
      [`Worker Product ${suffix}`, `SKU-W67-${suffix}`]
    );
    const productId = prodRes.rows[0].id;
    createdProductIds.push(productId);

    const saleRes = await pool.query(
      `INSERT INTO flash_sales (title, description, start_time, end_time, status)
       VALUES ($1, 'Worker lifecycle verification', CURRENT_TIMESTAMP + $2::interval, CURRENT_TIMESTAMP + $3::interval, $4)
       RETURNING id`,
      [`Worker Sale ${suffix}`, startOffset, endOffset, status]
    );
    const saleId = saleRes.rows[0].id;
    createdSaleIds.push(saleId);

    const itemRes = await pool.query(
      `INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status)
       VALUES ($1, $2, 450.00, $3, 0, 0, 2, 'active')
       RETURNING id`,
      [saleId, productId, allocated]
    );
    const itemId = itemRes.rows[0].id;
    createdItemIds.push(itemId);

    if (status === "active") {
      await InventoryReservationService.warmStock(itemId, allocated);
    }

    return { userId, productId, saleId, itemId };
  }

  t.before(async () => {
    // Warm Neon PostgreSQL and Upstash Redis connections before readiness SLA checks
    await pool.query("SELECT 1");
    await redisClient.ping();
  });

  t.after(async () => {
    for (const runner of activeRunners) {
      await runner.stop?.().catch(() => {});
    }
    for (const resvId of createdReservationIds) {
      await cancelReservationExpiryJob(resvId).catch(() => {});
    }
    for (const evtId of createdOutboxEventIds) {
      await removeDomainEventJob(evtId).catch(() => {});
    }
    for (const itemId of createdItemIds) {
      await redisClient.del(
        InventoryReservationService.getStockKey(itemId),
        InventoryReservationService.getItemMetaKey(itemId)
      ).catch(() => {});
      for (const userId of createdUserIds) {
        await redisClient.del(InventoryReservationService.getUserClaimKey(itemId, userId)).catch(() => {});
      }
    }

    if (createdOutboxEventIds.length > 0) {
      await pool.query(`DELETE FROM outbox_events WHERE id = ANY($1::uuid[])`, [createdOutboxEventIds]);
    }
    if (createdSaleIds.length > 0) {
      await pool.query(`DELETE FROM flash_sale_user_claims WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sales WHERE id = ANY($1::bigint[])`, [createdSaleIds]);
    }
    if (createdProductIds.length > 0) {
      await pool.query(`DELETE FROM products WHERE id = ANY($1::bigint[])`, [createdProductIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }

    await closeAllQueues();
    if (redisClient.status !== "end") {
      await redisClient.quit();
    }
    await pool.end();
  });

  await t.test("1, 2, 9, 10: Worker runtime starts, reports health/degradation for Redis & PG failures, and shuts down gracefully", async () => {
    const runtime = createWorkerRuntime({
      mode: "worker",
      roles: {
        scheduler: true,
        outbox: true,
        reconciliation: true,
        inventoryRelease: true,
        orderNotification: false,
        email: false,
      },
      logger: { log: () => {}, error: () => {} },
    });
    activeRunners.push(runtime);

    const healthApp = createWorkerHealthApp(runtime);
    const healthServer = http.createServer(healthApp);
    await new Promise((resolve) => healthServer.listen(0, resolve));
    const healthUrl = `http://127.0.0.1:${healthServer.address().port}`;

    try {
      runtime.start();

      // 1. Live & Ready checks pass when started
      const liveRes = await fetch(`${healthUrl}/health/live`);
      assert.strictEqual(liveRes.status, 200);
      assert.strictEqual((await liveRes.json()).role, "worker");

      const readyRes = await fetch(`${healthUrl}/health/ready`);
      const readyBody = await readyRes.json();
      assert.strictEqual(readyRes.status, 200);
      assert.strictEqual(readyBody.ready, true);
      assert.strictEqual(readyBody.checks.workers, "up");
      assert.strictEqual(readyBody.checks.postgres, "up");
      assert.strictEqual(readyBody.checks.redis, "up");

      // 9. Redis disconnection is surfaced visibly without crashing worker runtime
      healthApp.locals.readinessRedis = {
        ping: async () => {
          throw new Error("Simulated Redis connection loss");
        },
      };
      const redisDownRes = await fetch(`${healthUrl}/health/ready`);
      const redisDownBody = await redisDownRes.json();
      assert.strictEqual(redisDownRes.status, 503);
      assert.strictEqual(redisDownBody.checks.redis, "down");
      delete healthApp.locals.readinessRedis;

      // 10. Database failure is visible and recovers cleanly once PG reconnects
      healthApp.locals.readinessDbPool = {
        query: async () => {
          throw new Error("Simulated PG connection error");
        },
      };
      const dbDownRes = await fetch(`${healthUrl}/health/ready`);
      const dbDownBody = await dbDownRes.json();
      assert.strictEqual(dbDownRes.status, 503);
      assert.strictEqual(dbDownBody.checks.postgres, "down");
      delete healthApp.locals.readinessDbPool;

      const recoveredRes = await fetch(`${healthUrl}/health/ready`);
      assert.strictEqual(recoveredRes.status, 200);

      // 2. Graceful shutdown flips readiness to draining and tears down loops & BullMQ consumers
      await runtime.stop();
      const drainingRes = await fetch(`${healthUrl}/health/ready`);
      const drainingBody = await drainingRes.json();
      assert.strictEqual(drainingRes.status, 503);
      assert.strictEqual(drainingBody.status, "draining");
    } finally {
      healthServer.closeAllConnections?.();
      await new Promise((resolve) => healthServer.close(resolve));
    }
  });

  await t.test("3 & 4: Pending jobs survive worker crash/restart and get processed cleanly", async () => {
    const queueName = `step67-crash-recovery-${Date.now()}`;
    const qConn = createBullMQProducerConnection();
    const queue = new Queue(queueName, {
      connection: qConn,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "fixed", delay: 100 },
        removeOnComplete: false,
      },
    });

    const wConn1 = createBullMQWorkerConnection();
    const wConn2 = createBullMQWorkerConnection();
    let worker1 = null;
    let worker2 = null;

    try {
      let attempt1Started = false;
      let markAttempt1Failed;
      const attempt1Failed = new Promise((resolve) => {
        markAttempt1Failed = resolve;
      });

      worker1 = new Worker(
        queueName,
        async (job) => {
          attempt1Started = true;
          throw new Error(`Simulated worker crash on attempt ${job.attemptsMade + 1}`);
        },
        { connection: wConn1, concurrency: 1 }
      );
      worker1.on("failed", () => markAttempt1Failed());

      // Enqueue job while running -> worker1 fails mid-job and crashes/closes
      await queue.add("recover-job", { orderRef: "ORD-CRASH-1" }, { jobId: `crash-${Date.now()}` });
      await attempt1Failed;
      assert.strictEqual(attempt1Started, true);

      await worker1.close();
      worker1 = null;
      if (wConn1.status !== "end") await wConn1.quit();

      // Add a second pending job while NO worker is alive (survives restart in Redis)
      await queue.add("queued-while-down", { orderRef: "ORD-DOWN-2" }, { jobId: `down-${Date.now()}` });

      // Start replacement worker2 -> must process BOTH retried crash job AND pending queued job
      const processedRefs = [];
      let markBothDone;
      const bothDone = new Promise((resolve) => {
        markBothDone = resolve;
      });

      worker2 = new Worker(
        queueName,
        async (job) => {
          processedRefs.push(job.data.orderRef);
          if (processedRefs.length >= 2) {
            markBothDone();
          }
          return { recovered: true };
        },
        { connection: wConn2, concurrency: 2 }
      );

      await Promise.race([
        bothDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for replacement worker")), 10000)),
      ]);

      assert.ok(processedRefs.includes("ORD-CRASH-1"));
      assert.ok(processedRefs.includes("ORD-DOWN-2"));
    } finally {
      if (worker1) await worker1.close().catch(() => {});
      if (worker2) await worker2.close().catch(() => {});
      if (wConn1.status !== "end") await wConn1.quit().catch(() => {});
      if (wConn2.status !== "end") await wConn2.quit().catch(() => {});
      await queue.obliterate({ force: true }).catch(() => {});
      await queue.close().catch(() => {});
      if (qConn.status !== "end") await qConn.quit().catch(() => {});
    }
  });

  await t.test("5 & 6: Expired reservations eventually process via BullMQ worker and duplicate processing is safe", async () => {
    const { userId, itemId } = await seedSaleWithStock({ allocated: 5 });

    const resv = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
      leaseSeconds: 60,
    });
    createdReservationIds.push(resv.reservation_id);

    // Replace 60s delayed job cleanly BEFORE starting worker so only the 150ms job exists
    await cancelReservationExpiryJob(resv.reservation_id);

    const releaseWorker = createInventoryReleaseWorker({ concurrency: 5 });
    let markCompleted;
    const completed = new Promise((resolve) => {
      markCompleted = resolve;
    });
    releaseWorker.on("completed", (job, result) => {
      if (job.data?.reservationId === resv.reservation_id) {
        markCompleted(result);
      }
    });

    try {
      await releaseWorker.waitUntilReady();
      releaseWorker.on("failed", (job, err) => {
        console.error("[Test5 Debug] releaseWorker job failed:", job?.id, err?.message);
      });
      await scheduleReservationExpiry({
        reservationId: resv.reservation_id,
        flashSaleId: resv.flash_sale_id,
        flashSaleItemId: itemId,
        userId,
        quantity: 1,
        delayMs: 50,
      });

      const workerResult = await Promise.race([
        completed,
        new Promise((_, reject) =>
          setTimeout(async () => {
            const job = await InventoryReservationService.getRedisStock(itemId).catch(() => null);
            reject(new Error(`Expiry job timed out (redisStock=${job})`));
          }, 20000)
        ),
      ]);
      assert.strictEqual(workerResult.status, "EXPIRED_AND_RELEASED");

      // 6. Duplicate processing of the exact same expiry job is safe (no double stock restore)
      const duplicateResult = await processReservationExpiryJob({
        data: {
          reservationId: resv.reservation_id,
          flashSaleItemId: itemId,
          userId,
          quantity: 1,
        },
      });
      assert.strictEqual(duplicateResult.status, "SKIPPED");
      assert.strictEqual(await InventoryReservationService.getRedisStock(itemId), 5);
    } finally {
      await releaseWorker.close();
    }
  });

  await t.test("7 & 8: Scheduler lock prevents conflicting transitions and outbox recovers after worker restart", async () => {
    // 7. Scheduled campaign due now -> two competing scheduler instances race on distributed lock
    const { saleId } = await seedSaleWithStock({
      allocated: 5,
      status: "scheduled",
      startOffset: "-10 seconds",
      endOffset: "1 hour",
    });

    const lockKey = `lock:flashsale:scheduler:step67_${Date.now()}`;
    const sched1 = new FlashSaleSchedulerService(pool, lockKey, 5000);
    const sched2 = new FlashSaleSchedulerService(pool, lockKey, 5000);

    const [tick1, tick2] = await Promise.all([sched1.runSchedulerTick(), sched2.runSchedulerTick()]);
    const executedTicks = [tick1, tick2].filter((r) => r.executed);
    const skippedTicks = [tick1, tick2].filter((r) => !r.executed && r.reason === "LOCKED_BY_ANOTHER_INSTANCE");
    assert.strictEqual(executedTicks.length, 1);
    assert.strictEqual(skippedTicks.length, 1);

    const saleAfter = (await pool.query(`SELECT status FROM flash_sales WHERE id = $1`, [saleId])).rows[0];
    assert.strictEqual(saleAfter.status, "active");

    // 8. Outbox event stuck in 'processing' after simulated worker crash -> recovered after restart
    const aggregateId = crypto.randomUUID();
    const client = await pool.connect();
    let outboxEvent;
    try {
      const enqueued = await OutboxRepository.enqueueEvent(
        {
          aggregateType: "order",
          aggregateId,
          eventType: "order.paid",
          payload: { orderId: aggregateId },
        },
        client
      );
      outboxEvent = enqueued.event;
    } finally {
      client.release();
    }
    createdOutboxEventIds.push(outboxEvent.id);

    // Simulate previous worker crashing while row was 'processing' 5 minutes ago
    await pool.query(
      `UPDATE outbox_events
       SET status = 'processing',
           updated_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes'
       WHERE id = $1`,
      [outboxEvent.id]
    );

    const outboxWorker = new OutboxPublisherWorker({ staleSeconds: 60 });
    const relayRes = await outboxWorker.runRelayBatch({ aggregateIds: [aggregateId] });
    assert.ok(relayRes.recoveredCount >= 1);
    assert.strictEqual(relayRes.publishedCount, 1);

    const outboxAfter = (await pool.query(`SELECT status FROM outbox_events WHERE id = $1`, [outboxEvent.id])).rows[0];
    assert.strictEqual(outboxAfter.status, "published");
  });
});
