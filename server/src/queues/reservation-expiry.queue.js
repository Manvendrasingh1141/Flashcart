import { Queue } from "bullmq";
import { createBullMQProducerConnection } from "../configs/redis.js";

const QUEUE_NAME = "reservation-expiry";

let producerConnection = null;
let queueInstance = null;

/**
 * Lazily initialize the BullMQ reservation-expiry queue so importing services/routes
 * does not open unused Redis connections.
 */
export function getReservationExpiryQueue() {
  if (!queueInstance) {
    producerConnection = createBullMQProducerConnection();
    queueInstance = new Queue(QUEUE_NAME, {
      connection: producerConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 1000,
        },
        removeOnComplete: {
          age: 24 * 60 * 60,
          count: 10000,
        },
        removeOnFail: {
          age: 7 * 24 * 60 * 60,
          count: 5000,
        },
      },
    });
    queueInstance.on("error", (error) => {
      console.error("[ReservationExpiryQueue] Error:", error?.message || error);
    });
  }
  return queueInstance;
}

export const reservationExpiryQueue = new Proxy(
  {},
  {
    get(_target, prop) {
      const q = getReservationExpiryQueue();
      const val = q[prop];
      return typeof val === "function" ? val.bind(q) : val;
    },
  }
);

/**
 * Schedule a delayed expiration job for an inventory reservation
 */
export async function scheduleReservationExpiry({
  reservationId,
  flashSaleId,
  flashSaleItemId,
  userId,
  quantity,
  delayMs = 300000, // 5 minutes default
}) {
  const jobId = `resv-expiry-${reservationId}`;

  const payload = {
    reservationId,
    flashSaleId,
    flashSaleItemId,
    userId,
    quantity,
    scheduledAt: Date.now(),
    expiresAt: Date.now() + delayMs,
  };

  const job = await getReservationExpiryQueue().add("expire-reservation", payload, {
    delay: delayMs,
    jobId,
  });

  return job;
}

/**
 * Fetch scheduled job for a reservation
 */
export async function getReservationExpiryJob(reservationId) {
  const jobId = `resv-expiry-${reservationId}`;
  return await getReservationExpiryQueue().getJob(jobId);
}

/**
 * Remove scheduled job (e.g., if order is paid before expiration)
 */
export async function cancelReservationExpiryJob(reservationId) {
  const job = await getReservationExpiryJob(reservationId);
  if (job) {
    await job.remove();
    return true;
  }
  return false;
}

/**
 * Graceful queue shutdown helper
 */
export async function closeReservationExpiryQueue() {
  if (queueInstance) {
    await queueInstance.close();
    queueInstance = null;
  }
  if (producerConnection && producerConnection.status !== "end") {
    await producerConnection.quit();
  }
  producerConnection = null;
}
