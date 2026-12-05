import { Worker } from "bullmq";
import { createBullMQWorkerConnection } from "../configs/redis.js";
import { InventoryReservationRepository } from "../repositories/inventory-reservation.repository.js";
import { InventoryReservationService } from "../services/inventory-reservation.service.js";

const QUEUE_NAME = "reservation-expiry";

/**
 * Process single reservation expiry job
 */
export async function processReservationExpiryJob(job) {
  const { reservationId, flashSaleItemId, userId, quantity } = job.data;

  // 1. Atomically expire reservation and order in PostgreSQL
  const { expired } = await InventoryReservationRepository.expireReservationAndOrder({
    reservationId,
    flashSaleItemId,
    quantity,
  });

  // If row was not in 'pending' status, it was settled (paid) or already handled -> safe no-op
  if (!expired) {
    return {
      status: "SKIPPED",
      reason: "RESERVATION_NOT_PENDING",
      reservationId,
    };
  }

  // 2. Exact-once winner restores Redis stock counter and cleans user claim
  await InventoryReservationService.release({
    userId,
    flashSaleItemId,
    reservationId,
    quantity,
  });

  return {
    status: "EXPIRED_AND_RELEASED",
    reservationId,
    restoredQuantity: quantity,
  };
}

/**
 * Factory to create and start the BullMQ inventory release worker
 */
export function createInventoryReleaseWorker({ concurrency = 5 } = {}) {
  const workerConnection = createBullMQWorkerConnection();

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      return await processReservationExpiryJob(job);
    },
    {
      connection: workerConnection,
      concurrency,
    }
  );

  worker.on("failed", (job, err) => {
    console.error(`[Worker Error] Reservation expiry job ${job?.id} failed:`, err?.message || err);
  });

  worker.on("error", (err) => {
    console.error("[InventoryReleaseWorker] Redis/worker error:", err?.message || err);
  });

  worker.on("stalled", (jobId) => {
    console.warn(`[InventoryReleaseWorker] Job ${jobId} stalled; lock will be reclaimed.`);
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
