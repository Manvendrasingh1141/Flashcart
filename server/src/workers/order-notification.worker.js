import { Worker } from "bullmq";
import pool from "../configs/postgres.js";
import { redisClient, createBullMQWorkerConnection } from "../configs/redis.js";
import mailer from "../services/mailer.js";
import { acquireLock, releaseLock } from "../utils/lock.js";

const QUEUE_NAME = "domain-events";
const SENT_MARKER_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const HANDLED_EVENT_TYPES = new Set([
  "order.paid",
  "order.cancelled",
  "payment.refunded",
]);

const getSentMarkerKey = (outboxEventId) => `flashcart:notif:sent:${outboxEventId}`;
const getLockKey = (outboxEventId) => `lock:notif:${outboxEventId}`;

/**
 * Process a single domain event job from BullMQ and deliver idempotent email notifications
 */
export async function processDomainNotificationJob(
  job,
  { sendEmailFn = mailer.sendOrderLifecycleEmail } = {}
) {
  const { outboxEventId, eventType, payload = {} } = job.data || {};
  const resolvedEventType = eventType || job.name;
  const dedupId = outboxEventId || job.id;

  if (!HANDLED_EVENT_TYPES.has(resolvedEventType)) {
    return {
      status: "IGNORED",
      reason: "UNHANDLED_EVENT_TYPE",
      eventType: resolvedEventType,
    };
  }

  const orderId = payload.orderId || job.data?.aggregateId;
  if (!orderId) {
    return {
      status: "SKIPPED",
      reason: "MISSING_ORDER_ID",
      eventType: resolvedEventType,
    };
  }

  const sentMarkerKey = getSentMarkerKey(dedupId);

  // 1. Fast idempotency check: skip immediately if this outbox event was already emailed
  const alreadySent = await redisClient.get(sentMarkerKey);
  if (alreadySent) {
    return {
      status: "SKIPPED",
      reason: "ALREADY_SENT",
      outboxEventId: dedupId,
      eventType: resolvedEventType,
    };
  }

  // 2. Distributed mutex prevents concurrent workers processing the same event simultaneously
  const lockKey = getLockKey(dedupId);
  const lock = await acquireLock(lockKey, 30000);
  if (!lock.acquired) {
    throw new Error(`Notification lock contention for event ${dedupId}`);
  }

  try {
    // Re-check sent marker inside lock
    const sentInsideLock = await redisClient.get(sentMarkerKey);
    if (sentInsideLock) {
      return {
        status: "SKIPPED",
        reason: "ALREADY_SENT",
        outboxEventId: dedupId,
        eventType: resolvedEventType,
      };
    }

    // 3. Hydrate authoritative order + shopper details from PostgreSQL
    const orderUserRes = await pool.query(
      `
      SELECT
        o.id,
        o.user_id,
        o.reservation_id,
        o.total_amount,
        o.currency,
        o.status,
        o.paid_at,
        o.cancelled_at,
        u.email AS user_email,
        u.full_name AS user_full_name
      FROM orders o
      JOIN users.users u ON o.user_id = u.id
      WHERE o.id = $1;
      `,
      [orderId]
    );

    if (orderUserRes.rowCount === 0) {
      return {
        status: "SKIPPED",
        reason: "ORDER_OR_USER_NOT_FOUND",
        orderId,
      };
    }

    const orderRow = orderUserRes.rows[0];
    const itemsRes = await pool.query(
      `
      SELECT product_name, product_sku, unit_price, quantity, total_price
      FROM order_items
      WHERE order_id = $1
      ORDER BY created_at ASC;
      `,
      [orderId]
    );

    // 4. Send transactional notification email
    const mailResult = await sendEmailFn({
      eventType: resolvedEventType,
      to: orderRow.user_email,
      fullName: orderRow.user_full_name,
      order: orderRow,
      items: itemsRes.rows,
      payload,
    });

    // 5. Record durable idempotency marker in Redis only AFTER successful mail delivery
    await redisClient.set(sentMarkerKey, "1", "EX", SENT_MARKER_TTL_SECONDS);

    return {
      status: "SENT",
      eventType: resolvedEventType,
      outboxEventId: dedupId,
      orderId,
      to: orderRow.user_email,
      messageId: mailResult?.messageId || null,
    };
  } finally {
    await releaseLock(lockKey, lock.identifier).catch((err) => {
      console.error("[OrderNotificationWorker] Error releasing lock:", err.message);
    });
  }
}

/**
 * Factory to create and start the BullMQ Order Notification Worker
 */
export function createOrderNotificationWorker({
  sendEmailFn = mailer.sendOrderLifecycleEmail,
  concurrency = 5,
} = {}) {
  const workerConnection = createBullMQWorkerConnection();

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      return await processDomainNotificationJob(job, { sendEmailFn });
    },
    {
      connection: workerConnection,
      concurrency,
    }
  );

  worker.on("failed", (job, err) => {
    console.error(`[Worker Error] Domain notification job ${job?.id} failed:`, err?.message || err);
  });

  worker.on("error", (err) => {
    console.error("[OrderNotificationWorker] Redis/worker error:", err?.message || err);
  });

  worker.on("stalled", (jobId) => {
    console.warn(`[OrderNotificationWorker] Job ${jobId} stalled; lock will be reclaimed.`);
  });

  const originalClose = worker.close.bind(worker);
  worker.close = async (force = false) => {
    await originalClose(force);
    if (workerConnection.status !== "end") {
      await workerConnection.quit().catch(() => {});
    }
  };
  worker.redisConnection = workerConnection;

  return worker;
}
