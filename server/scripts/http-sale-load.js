import crypto from "node:crypto";
import http from "node:http";
import { performance } from "node:perf_hooks";
import jwt from "jsonwebtoken";
import app from "../src/app.js";
import config from "../src/configs/env.js";
import pool from "../src/configs/postgres.js";
import { redisClient } from "../src/configs/redis.js";
import { InventoryReservationService } from "../src/services/inventory-reservation.service.js";
import { cancelReservationExpiryJob } from "../src/queues/reservation-expiry.queue.js";
import { closeAllQueues } from "../src/queues/index.js";

function percentile(sorted, p) {
  if (!sorted || sorted.length === 0) return 0;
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
 * Controlled HTTP-layer flash-sale load test.
 * Exercises full Express ingress: authMiddleware -> requireIdempotency ->
 * flashSalePurchaseRateLimiter -> reserveFlashSaleItem -> Redis Lua -> single-RTT PG CTE.
 */
export async function runHttpSaleLoadTest({
  totalRequests = Number(process.env.LOAD_REQUESTS || 150),
  stockAllocation = Number(process.env.LOAD_STOCK || 20),
  concurrency = Number(process.env.LOAD_CONCURRENCY || 50),
  instances = Number(process.env.LOAD_INSTANCES || 1),
  cleanup = true,
  closeConnections = false,
} = {}) {
  const userIds = Array.from({ length: totalRequests }, () => crypto.randomUUID());
  const servers = [];
  const baseUrls = [];
  let productId;
  let saleId;
  let itemId;
  const reservationIds = [];

  try {
    const instanceCount = Math.max(1, instances);
    for (let i = 0; i < instanceCount; i += 1) {
      const srv = http.createServer(app);
      await new Promise((resolve) => srv.listen(0, resolve));
      servers.push(srv);
      baseUrls.push(`http://127.0.0.1:${srv.address().port}`);
    }

    // 1. Seed users and active sessions for real Bearer JWT authorization
    await pool.query(
      `
      INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
      SELECT u, 'HTTP Load Buyer', 'httpload_' || u::text || '@flashcart.com', 'dummy_hash', 'customer', 'active', CURRENT_TIMESTAMP
      FROM unnest($1::uuid[]) AS u;
      `,
      [userIds]
    );

    const sessionRes = await pool.query(
      `
      INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
      SELECT u, 'HTTPLoad', 'http-load-script', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days'
      FROM unnest($1::uuid[]) AS u
      RETURNING id, user_id;
      `,
      [userIds]
    );

    const tokenByUser = new Map();
    for (const row of sessionRes.rows) {
      const token = jwt.sign(
        {
          user_id: row.user_id,
          session_id: row.id,
          email: `httpload_${row.user_id}@flashcart.com`,
          role: "customer",
        },
        config.JWT_SECRET,
        { expiresIn: "15m" }
      );
      tokenByUser.set(row.user_id, token);
    }

    // 2. Seed product, active flash sale, and item allocation
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('HTTP Load Flagship', 'HTTP Concurrency Verification Item', 999.00, 'SKU-HTTPLOAD-${Date.now()}', 'active')
      RETURNING id;
    `);
    productId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'HTTP Load Verification Sale',
        'End-to-end HTTP burst test',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    saleId = saleRes.rows[0].id;

    const itemRes = await pool.query(
      `
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 499.00, $3, 0, 0, 1, 'active'
      )
      RETURNING id;
      `,
      [saleId, productId, stockAllocation]
    );
    itemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(itemId, stockAllocation);
    await InventoryReservationService.getItemMeta(itemId);

    // 3. Dispatch concurrent HTTP POST /reserve requests
    let cursor = 0;
    let reservedCount = 0;
    let soldOutCount = 0;
    let rateLimitedCount = 0;
    let unexpectedErrorCount = 0;
    const allLatencies = [];
    const reservedLatencies = [];
    const soldOutLatencies = [];
    const rateLimitedLatencies = [];

    const startTime = performance.now();

    const workerLoop = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= totalRequests) break;

        const uid = userIds[idx];
        const targetUrl = baseUrls[idx % baseUrls.length];
        const reqStart = performance.now();
        try {
          const res = await fetch(`${targetUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenByUser.get(uid)}`,
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: JSON.stringify({ quantity: 1 }),
          });
          const elapsed = performance.now() - reqStart;
          allLatencies.push(elapsed);

          const body = await res.json().catch(() => ({}));
          if (res.status === 201 && body?.data?.reservation?.reservation_id) {
            reservedCount += 1;
            reservedLatencies.push(elapsed);
            reservationIds.push(body.data.reservation.reservation_id);
          } else if (res.status === 409 && body?.error?.code === "SOLD_OUT") {
            soldOutCount += 1;
            soldOutLatencies.push(elapsed);
          } else if (res.status === 429) {
            rateLimitedCount += 1;
            rateLimitedLatencies.push(elapsed);
          } else {
            unexpectedErrorCount += 1;
          }
        } catch {
          allLatencies.push(performance.now() - reqStart);
          unexpectedErrorCount += 1;
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, totalRequests) }, () => workerLoop());
    await Promise.all(workers);

    const totalDurationMs = performance.now() - startTime;
    const finalRedisStock = await InventoryReservationService.getRedisStock(itemId);
    const dbItem = (
      await pool.query(
        `SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`,
        [itemId]
      )
    ).rows[0];
    const dbResvCount = (
      await pool.query(
        `SELECT COUNT(*)::int AS total FROM inventory_reservations WHERE flash_sale_item_id = $1 AND status = 'pending'`,
        [itemId]
      )
    ).rows[0].total;

    const zeroOversellVerified =
      unexpectedErrorCount === 0 &&
      reservedCount <= stockAllocation &&
      dbItem.reserved_quantity === reservedCount &&
      dbResvCount === reservedCount &&
      finalRedisStock === Math.max(0, stockAllocation - reservedCount);

    return {
      totalRequests,
      stockAllocation,
      concurrency,
      instances: baseUrls.length,
      pgPoolMax: config.PG_POOL_MAX,
      pgPoolConnectionTimeoutMs: config.PG_POOL_CONNECTION_TIMEOUT_MS,
      totalDurationMs: Number(totalDurationMs.toFixed(2)),
      throughputReqPerSec: Number(((totalRequests / totalDurationMs) * 1000).toFixed(2)),
      reservedCount,
      soldOutCount,
      rateLimitedCount,
      unexpectedErrorCount,
      finalRedisStock,
      dbReservedQuantity: dbItem.reserved_quantity,
      dbReservationCount: dbResvCount,
      zeroOversellVerified,
      latencyMs: summarizeLatencies(allLatencies),
      reservedLatencyMs: summarizeLatencies(reservedLatencies),
      soldOutLatencyMs: summarizeLatencies(soldOutLatencies),
      rateLimitedLatencyMs: summarizeLatencies(rateLimitedLatencies),
    };
  } finally {
    for (const srv of servers) {
      if (srv && srv.listening) {
        srv.closeAllConnections?.();
        await new Promise((resolve) => srv.close(resolve));
      }
    }

    if (cleanup) {
      for (const resvId of reservationIds) {
        await cancelReservationExpiryJob(resvId).catch(() => {});
      }
      if (itemId) {
        const stockKey = InventoryReservationService.getStockKey(itemId);
        const metaKey = InventoryReservationService.getItemMetaKey(itemId);
        const hydratedKey = InventoryReservationService.getClaimsHydratedKey(itemId);
        const claimKeys = await redisClient.keys(`flashcart:flashsale:user_claim:${itemId}:*`);
        const resvKeys = reservationIds.map((id) => InventoryReservationService.getResvKey(id));
        const allKeys = [stockKey, metaKey, hydratedKey, ...claimKeys, ...resvKeys].filter(Boolean);
        if (allKeys.length > 0) {
          await redisClient.del(...allKeys).catch(() => {});
        }
      }
      const idempKeys = await redisClient.keys("flashcart:idempotency:reserve:*");
      if (idempKeys.length > 0) {
        await redisClient.del(...idempKeys).catch(() => {});
      }
      if (saleId) {
        const rlKeys = await redisClient.keys(`flashcart:ratelimit:sale_*:sale:${saleId}*`);
        if (rlKeys.length > 0) {
          await redisClient.del(...rlKeys).catch(() => {});
        }
        await pool.query(`DELETE FROM reservation_idempotency_keys WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sale_user_claims WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [saleId]);
        await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [saleId]);
      }
      if (productId) {
        await pool.query(`DELETE FROM products WHERE id = $1`, [productId]);
      }
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [userIds]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [userIds]);
    }

    if (closeConnections) {
      await closeAllQueues();
      if (redisClient.status !== "end") {
        await redisClient.quit();
      }
      await pool.end();
    }
  }
}

const isMainModule =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("http-sale-load.js");

if (isMainModule) {
  runHttpSaleLoadTest({ closeConnections: true })
    .then((report) => {
      console.log("\n=== FlashCart HTTP Controlled Load Report ===");
      console.log(JSON.stringify(report, null, 2));
      if (!report.zeroOversellVerified) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("[HTTP Load Test Failed]", err);
      process.exit(1);
    });
}
