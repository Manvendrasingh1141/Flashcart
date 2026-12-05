import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import flashSaleService from "../../src/services/flash-sale.service.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import {
  cancelReservationExpiryJob,
  closeReservationExpiryQueue,
} from "../../src/queues/reservation-expiry.queue.js";
import { runFlashSaleBenchmark } from "../../scripts/flash-sale-benchmark.js";

test("High-Concurrency Flash Sale Benchmark & Hot-Path Cache (Integration Tests)", async (t) => {
  let testUserId;
  let testProductId;
  let testSaleId;
  let testItemId;
  const createdReservationIds = [];

  t.before(async () => {
    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('HotPath Shopper', 'hotpath_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId = userRes.rows[0].id;

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('HotPath Product', 'Lazy warm test', 299.00, 'SKU-HOT-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'HotPath Flash Sale',
        'Testing metadata cache & lazy warming',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    const itemRes = await pool.query(
      `
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 149.00, 5, 0, 0, 2, 'active'
      )
      RETURNING id;
      `,
      [testSaleId, testProductId]
    );
    testItemId = itemRes.rows[0].id;
  });

  t.after(async () => {
    for (const resvId of createdReservationIds) {
      await cancelReservationExpiryJob(resvId).catch(() => {});
    }

    if (testItemId) {
      const stockKey = InventoryReservationService.getStockKey(testItemId);
      const metaKey = InventoryReservationService.getItemMetaKey(testItemId);
      const claimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
      await redisClient.del(stockKey, metaKey, claimKey);
    }

    if (testSaleId) {
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [testSaleId]);
    }
    if (testProductId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [testProductId]);
    }
    if (testUserId) {
      await pool.query(`DELETE FROM users.users WHERE id = $1`, [testUserId]);
    }

    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should lazily warm cold stock and populate/invalidate item metadata cache", async () => {
    // Ensure both stockKey and metaKey are absent initially
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const metaKey = InventoryReservationService.getItemMetaKey(testItemId);
    await redisClient.del(stockKey, metaKey);

    const resv = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    createdReservationIds.push(resv.reservation_id);

    assert.strictEqual(resv.remaining_stock, 4);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 4);
    assert.ok(await redisClient.get(metaKey), "Item metadata should be cached in Redis");

    // Invalidate flash sale caches and confirm item_meta is cleared
    await flashSaleService.invalidateFlashSaleCaches(testSaleId);
    assert.strictEqual(await redisClient.get(metaKey), null);
  });

  await t.test("should pass 1,000-request concurrency burst via benchmark harness with zero overselling", async () => {
    const report = await runFlashSaleBenchmark({
      totalRequests: 1000,
      stockAllocation: 20,
      concurrency: 200,
      cleanup: true,
      closeConnections: false,
    });

    assert.strictEqual(report.zeroOversellVerified, true);
    assert.strictEqual(report.successCount, 20);
    assert.strictEqual(report.soldOutCount, 980);
    assert.strictEqual(report.unexpectedErrorCount, 0);
    assert.strictEqual(report.finalRedisStock, 0);
    assert.strictEqual(report.dbReservedQuantity, 20);
    assert.strictEqual(report.dbReservationCount, 20);
  });
});
