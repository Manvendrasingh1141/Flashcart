import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import config from "../src/configs/env.js";
import pool from "../src/configs/postgres.js";
import { redisClient } from "../src/configs/redis.js";
import { InventoryReservationService } from "../src/services/inventory-reservation.service.js";
import {
  cancelReservationExpiryJob,
  closeReservationExpiryQueue,
} from "../src/queues/reservation-expiry.queue.js";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: percentile(sorted, 0),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: percentile(sorted, 100),
  };
}

/**
 * Repeatable High-Concurrency Flash Sale Benchmark Harness
 * Runs N concurrent reservation requests against limited stock and audits Redis + PostgreSQL for zero oversell.
 */
export async function runFlashSaleBenchmark({
  totalRequests = Number(process.env.BENCH_REQUESTS || 10000),
  stockAllocation = Number(process.env.BENCH_STOCK || 50),
  concurrency = Number(process.env.BENCH_CONCURRENCY || 250),
  cleanup = true,
  closeConnections = false,
} = {}) {
  const userIds = Array.from({ length: totalRequests }, () => crypto.randomUUID());
  let productId;
  let saleId;
  let itemId;
  const successfulReservationIds = [];

  try {
    // 1. Batch-seed users, product, active flash sale, and item allocation
    await pool.query(
      `
      INSERT INTO users.users (id, full_name, email, password_hash, account_status)
      SELECT u, 'Bench Shopper', 'bench_' || u::text || '@flashcart.com', 'dummy_hash', 'active'
      FROM unnest($1::uuid[]) AS u;
      `,
      [userIds]
    );

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Benchmark Flagship Phone', '10K Burst Benchmark Item', 999.00, 'SKU-BENCH-${Date.now()}', 'active')
      RETURNING id;
    `);
    productId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        '10K Burst Benchmark Sale',
        'High-concurrency zero-oversell verification',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    saleId = saleRes.rows[0].id;

    const dbAllocated = stockAllocation > 0 ? stockAllocation : 1;
    const dbSold = stockAllocation > 0 ? 0 : 1;

    const itemRes = await pool.query(
      `
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 499.00, $3, 0, $4, 1, 'active'
      )
      RETURNING id;
      `,
      [saleId, productId, dbAllocated, dbSold]
    );
    itemId = itemRes.rows[0].id;

    // 2. Pre-warm Redis stock counter & item metadata cache (steady-state flash sale launch)
    await InventoryReservationService.warmStock(itemId, stockAllocation);
    await InventoryReservationService.getItemMeta(itemId);

    // 3. Execute bounded high-concurrency burst across all totalRequests
    const latenciesMs = new Array(totalRequests);
    const winnerLatenciesMs = [];
    const soldOutLatenciesMs = [];
    let cursor = 0;
    let successCount = 0;
    let soldOutCount = 0;
    let unexpectedErrorCount = 0;

    const startTime = performance.now();

    const workerLoop = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= totalRequests) break;

        const reqStart = performance.now();
        try {
          const resv = await InventoryReservationService.reserve({
            userId: userIds[idx],
            flashSaleItemId: itemId,
            quantity: 1,
          });
          const elapsed = performance.now() - reqStart;
          latenciesMs[idx] = elapsed;
          winnerLatenciesMs.push(elapsed);
          successCount += 1;
          successfulReservationIds.push(resv.reservation_id);
        } catch (err) {
          const elapsed = performance.now() - reqStart;
          latenciesMs[idx] = elapsed;
          if (err.code === "SOLD_OUT") {
            soldOutLatenciesMs.push(elapsed);
            soldOutCount += 1;
          } else {
            unexpectedErrorCount += 1;
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, totalRequests) }, () => workerLoop());
    await Promise.all(workers);

    const totalDurationMs = performance.now() - startTime;
    const sortedLatencies = latenciesMs.slice().sort((a, b) => a - b);

    // 4. Authoritative Redis & PostgreSQL Consistency Audit
    const finalRedisStock = await InventoryReservationService.getRedisStock(itemId);
    const dbItemRes = await pool.query(
      `SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1;`,
      [itemId]
    );
    const dbResvCountRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM inventory_reservations WHERE flash_sale_item_id = $1 AND status = 'pending';`,
      [itemId]
    );

    const dbItem = dbItemRes.rows[0];
    const dbReservationCount = dbResvCountRes.rows[0].total;
    const expectedWinners = Math.min(totalRequests, stockAllocation);
    const zeroOversellVerified =
      successCount === expectedWinners &&
      unexpectedErrorCount === 0 &&
      finalRedisStock === Math.max(0, stockAllocation - expectedWinners) &&
      dbItem.reserved_quantity === expectedWinners &&
      dbReservationCount === expectedWinners;

    return {
      totalRequests,
      stockAllocation,
      concurrency,
      pgPoolMax: config.PG_POOL_MAX,
      pgPoolConnectionTimeoutMs: config.PG_POOL_CONNECTION_TIMEOUT_MS,
      pgPoolSnapshot: {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      },
      totalDurationMs: Number(totalDurationMs.toFixed(2)),
      throughputReqPerSec: Number(((totalRequests / totalDurationMs) * 1000).toFixed(2)),
      successCount,
      soldOutCount,
      unexpectedErrorCount,
      finalRedisStock,
      dbReservedQuantity: dbItem.reserved_quantity,
      dbReservationCount,
      zeroOversellVerified,
      latencyMs: {
        min: percentile(sortedLatencies, 0),
        p50: percentile(sortedLatencies, 50),
        p95: percentile(sortedLatencies, 95),
        p99: percentile(sortedLatencies, 99),
        max: percentile(sortedLatencies, 100),
      },
      winnerLatencyMs: summarizeLatencies(winnerLatenciesMs),
      soldOutLatencyMs: summarizeLatencies(soldOutLatenciesMs),
    };
  } finally {
    if (cleanup) {
      for (const resvId of successfulReservationIds) {
        await cancelReservationExpiryJob(resvId).catch(() => {});
      }

      if (itemId) {
        const stockKey = InventoryReservationService.getStockKey(itemId);
        const metaKey = InventoryReservationService.getItemMetaKey(itemId);
        const hydratedKey = InventoryReservationService.getClaimsHydratedKey(itemId);
        const claimKeys = await redisClient.keys(`flashcart:flashsale:user_claim:${itemId}:*`);
        const resvKeys = successfulReservationIds.map((id) =>
          InventoryReservationService.getResvKey(id)
        );
        const allRedisKeys = [stockKey, metaKey, hydratedKey, ...claimKeys, ...resvKeys].filter(Boolean);
        if (allRedisKeys.length > 0) {
          await redisClient.del(...allRedisKeys);
        }
      }

      if (saleId) {
        await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sale_user_claims WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [saleId]);
      }
      if (productId) {
        await pool.query(`DELETE FROM products WHERE id = $1`, [productId]);
      }
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [userIds]);
    }

    if (closeConnections) {
      await closeReservationExpiryQueue();
      await redisClient.quit();
      await pool.end();
    }
  }
}

// Allow direct CLI execution via `npm run bench`
const isMainModule =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("flash-sale-benchmark.js");

if (isMainModule) {
  runFlashSaleBenchmark({ closeConnections: true })
    .then((report) => {
      console.log("\n=== FlashCart High-Concurrency Benchmark Report ===");
      console.log(JSON.stringify(report, null, 2));
      if (!report.zeroOversellVerified) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("[Benchmark Failed]", err);
      process.exit(1);
    });
}
