import { redisClient } from "../configs/redis.js";
import { acquireLock, releaseLock } from "../utils/lock.js";
import { RECONCILE_STOCK_CAS_LUA } from "../redis-scripts/inventory-reservation.script.js";
import { InventoryReservationRepository } from "../repositories/inventory-reservation.repository.js";
import { InventoryReservationService } from "../services/inventory-reservation.service.js";
import { cancelReservationExpiryJob } from "../queues/reservation-expiry.queue.js";

const DEFAULT_RECONCILE_LOCK_KEY = "lock:inventory:reconcile:cluster";
const DEFAULT_LOCK_TTL_MS = 15000;
const DEFAULT_INTERVAL_MS = 30000;

/**
 * Periodic Inventory Reconciliation & Consistency Worker
 *
 * 1. Sweeps overdue 'pending' reservations missed by BullMQ delayed timers (with grace window).
 * 2. Audits and repairs durable flash_sale_items.reserved_quantity drift against pending rows.
 * 3. Resynchronizes cold or drifted Redis stock counters using Compare-And-Swap (CAS) Lua.
 */
export class InventoryReconciliationWorker {
  constructor({
    lockKey = DEFAULT_RECONCILE_LOCK_KEY,
    lockTtlMs = DEFAULT_LOCK_TTL_MS,
  } = {}) {
    this.lockKey = lockKey;
    this.lockTtlMs = lockTtlMs;
    this.timer = null;
    this.isRunning = false;
    this.inFlight = false;
    this.activeCyclePromise = null;
  }

  /**
   * Execute a single cluster-locked reconciliation cycle
   */
  async runReconciliationCycle({
    graceSeconds = 15,
    batchLimit = 100,
    itemIds = null,
  } = {}) {
    const lock = await acquireLock(this.lockKey, this.lockTtlMs);
    if (!lock.acquired) {
      return {
        executed: false,
        reason: "LOCKED_BY_ANOTHER_INSTANCE",
        expiredCount: 0,
        dbRepairedCount: 0,
        redisWarmedCount: 0,
        redisHealedCount: 0,
        casConflictCount: 0,
      };
    }

    try {
      // Phase 1: Sweep overdue pending reservations missed by delayed worker
      const overdue = await InventoryReservationRepository.findOverduePendingReservations({
        graceSeconds,
        limit: batchLimit,
        itemIds,
      });

      let expiredCount = 0;
      for (const resv of overdue) {
        const { expired } = await InventoryReservationRepository.expireReservationAndOrder({
          reservationId: resv.id,
          flashSaleItemId: resv.flash_sale_item_id,
          quantity: resv.quantity,
        });

        if (expired) {
          expiredCount += 1;
          await InventoryReservationService.release({
            userId: resv.user_id,
            flashSaleItemId: resv.flash_sale_item_id,
            reservationId: resv.id,
            quantity: resv.quantity,
          }).catch(() => {});

          await cancelReservationExpiryJob(resv.id).catch(() => {});
        }
      }

      // Phase 2: Audit durable PostgreSQL reserved_quantity & calculate authoritative available stock
      const activeItems = await InventoryReservationRepository.reconcileActiveItemsStockState({
        itemIds,
      });

      let dbRepairedCount = 0;
      let redisWarmedCount = 0;
      let redisHealedCount = 0;
      let casConflictCount = 0;

      // Phase 3: Compare-And-Swap resynchronization of Redis fast counters
      for (const item of activeItems) {
        if (item.dbRepaired) {
          dbRepairedCount += 1;
        }

        const stockKey = InventoryReservationService.getStockKey(item.id);
        const observedRaw = await redisClient.get(stockKey);
        const authoritativeStock = item.available_quantity;

        if (observedRaw !== null && parseInt(observedRaw, 10) === authoritativeStock) {
          continue;
        }

        // Re-fetch authoritative available stock immediately prior to CAS write
        const freshAvailable = await InventoryReservationRepository.calculateAvailableStock(item.id);
        if (freshAvailable === null) continue;

        const observedArg = observedRaw === null ? "__NIL__" : String(observedRaw);
        const casRes = await redisClient.eval(
          RECONCILE_STOCK_CAS_LUA,
          1,
          stockKey,
          observedArg,
          String(freshAvailable)
        );

        if (casRes[0] === 1) {
          if (observedRaw === null) {
            redisWarmedCount += 1;
          } else {
            redisHealedCount += 1;
          }
        } else {
          casConflictCount += 1;
        }
      }

      return {
        executed: true,
        expiredCount,
        dbRepairedCount,
        redisWarmedCount,
        redisHealedCount,
        casConflictCount,
        auditedItemsCount: activeItems.length,
      };
    } finally {
      await releaseLock(this.lockKey, lock.identifier).catch((err) => {
        console.error("[InventoryReconciliationWorker] Lock release error:", err.message);
      });
    }
  }

  /**
   * Start background periodic reconciliation loop
   */
  start(intervalMs = DEFAULT_INTERVAL_MS) {
    if (this.isRunning) return;
    this.isRunning = true;

    this.timer = setInterval(() => {
      if (this.inFlight) return;
      this.inFlight = true;
      this.activeCyclePromise = this.runReconciliationCycle()
        .catch((err) => {
          console.error("[InventoryReconciliationWorker] Cycle error:", err.message);
        })
        .finally(() => {
          this.inFlight = false;
          this.activeCyclePromise = null;
        });
    }, intervalMs);

    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Stop background periodic loop cleanly and await any in-flight reconciliation cycle
   */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isRunning = false;
    return this.activeCyclePromise || Promise.resolve();
  }
}

export const defaultInventoryReconciliationWorker = new InventoryReconciliationWorker();
export default defaultInventoryReconciliationWorker;
