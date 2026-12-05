import pool from "../configs/postgres.js";
import flashSaleRepository from "../repositories/flash-sale.repository.js";
import flashSaleService from "./flash-sale.service.js";
import { acquireLock, releaseLock } from "../utils/lock.js";

const DEFAULT_SCHEDULER_LOCK_KEY = "lock:flashsale:scheduler:cluster";
const DEFAULT_LOCK_TTL_MS = 8000;
const DEFAULT_INTERVAL_MS = 10000;

class FlashSaleSchedulerService {
    constructor(dbPool = pool, lockKey = DEFAULT_SCHEDULER_LOCK_KEY, lockTtlMs = DEFAULT_LOCK_TTL_MS) {
        this.pool = dbPool;
        this.lockKey = lockKey;
        this.lockTtlMs = lockTtlMs;
        this.timer = null;
        this.isRunning = false;
        this.activeTickPromise = null;
    }

    /**
     * Executes a single atomic scheduler sweep protected by a cluster-wide distributed lock
     */
    async runSchedulerTick() {
        const lock = await acquireLock(this.lockKey, this.lockTtlMs);

        if (!lock.acquired) {
            return {
                executed: false,
                reason: "LOCKED_BY_ANOTHER_INSTANCE",
                activatedCount: 0,
                endedCount: 0,
                activated: [],
                ended: []
            };
        }

        try {
            const client = await this.pool.connect();
            try {
                // 1. Auto-activate scheduled sales whose start_time <= CURRENT_TIMESTAMP
                const activatedSales = await flashSaleRepository.autoActivateScheduledSales(client);

                // 2. Auto-complete active or paused sales whose end_time <= CURRENT_TIMESTAMP
                const endedSales = await flashSaleRepository.autoEndExpiredSales(client);

                // 3. Purge stale caches for any transitioned campaigns
                const affectedSales = [...activatedSales, ...endedSales];
                for (const sale of affectedSales) {
                    await flashSaleService.invalidateFlashSaleCaches(sale.id);
                }

                return {
                    executed: true,
                    activatedCount: activatedSales.length,
                    endedCount: endedSales.length,
                    activated: activatedSales,
                    ended: endedSales
                };
            } finally {
                client.release();
            }
        } catch (error) {
            console.error("[FlashSaleScheduler] Tick execution failed:", error);
            throw error;
        } finally {
            await releaseLock(this.lockKey, lock.identifier).catch((err) => {
                console.error("[FlashSaleScheduler] Error releasing lock:", err.message);
            });
        }
    }

    /**
     * Start background recurring scheduler timer
     */
    start(intervalMs = DEFAULT_INTERVAL_MS) {
        if (this.isRunning) return;
        this.isRunning = true;

        this.timer = setInterval(() => {
            if (this.activeTickPromise) return;
            this.activeTickPromise = this.runSchedulerTick()
                .catch((err) => {
                    console.error("[FlashSaleScheduler] Recurring tick error:", err.message);
                })
                .finally(() => {
                    this.activeTickPromise = null;
                });
        }, intervalMs);

        // unref timer so background loop does not hold the process open
        if (this.timer.unref) {
            this.timer.unref();
        }
    }

    /**
     * Stop background recurring scheduler timer and wait for any in-flight tick to settle
     */
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.isRunning = false;
        return this.activeTickPromise || Promise.resolve();
    }
}

export { FlashSaleSchedulerService };
export default new FlashSaleSchedulerService();
