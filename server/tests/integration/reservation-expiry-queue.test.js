import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import {
  scheduleReservationExpiry,
  getReservationExpiryJob,
  cancelReservationExpiryJob,
  closeReservationExpiryQueue,
} from "../../src/queues/reservation-expiry.queue.js";

test("Reservation Expiry Queue (Integration Tests)", async (t) => {
  let testUserId;
  let testProductId;
  let testSaleId;
  let testItemId;
  let scheduledReservationId;

  t.before(async () => {
    // 1. Create test user
    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Expiry Queue User', 'expiry_user_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId = userRes.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Expiry Queue Phone', 'Queue test desc', 999.00, 'SKU-EXP-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Expiry Queue Sale',
        'Testing expiry queue',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 4. Enroll item
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 499.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    // Cleanup Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
    await redisClient.del(stockKey, userClaimKey);

    if (scheduledReservationId) {
      await cancelReservationExpiryJob(scheduledReservationId);
    }

    // Cleanup DB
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

  await t.test("should automatically schedule a delayed BullMQ job upon reservation creation", async () => {
    const reservation = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
      leaseSeconds: 300,
    });

    scheduledReservationId = reservation.reservation_id;
    assert.ok(scheduledReservationId);

    // Fetch the scheduled job from BullMQ
    const job = await getReservationExpiryJob(scheduledReservationId);
    assert.ok(job, "BullMQ delayed job should exist for reservation");
    assert.strictEqual(job.id, `resv-expiry-${scheduledReservationId}`);
    assert.strictEqual(job.data.reservationId, scheduledReservationId);
    assert.strictEqual(String(job.data.flashSaleItemId), String(testItemId));
    assert.strictEqual(job.data.quantity, 1);

    // Verify delay window is approximately 300,000 ms (5 minutes)
    const delay = job.opts.delay;
    assert.strictEqual(delay, 300000);
  });

  await t.test("should guarantee idempotent scheduling using deterministic jobId", async () => {
    // Manually attempt to schedule duplicate job with same reservationId
    const resvId = crypto.randomUUID();
    const job1 = await scheduleReservationExpiry({
      reservationId: resvId,
      flashSaleId: testSaleId,
      flashSaleItemId: testItemId,
      userId: testUserId,
      quantity: 1,
      delayMs: 300000,
    });

    const job2 = await scheduleReservationExpiry({
      reservationId: resvId,
      flashSaleId: testSaleId,
      flashSaleItemId: testItemId,
      userId: testUserId,
      quantity: 1,
      delayMs: 300000,
    });

    assert.strictEqual(job1.id, `resv-expiry-${resvId}`);
    assert.strictEqual(job2.id, `resv-expiry-${resvId}`);

    // Clean up
    await cancelReservationExpiryJob(resvId);
  });

  await t.test("should support cancelling scheduled expiry job when order is settled", async () => {
    const dummyResvId = crypto.randomUUID();
    await scheduleReservationExpiry({
      reservationId: dummyResvId,
      flashSaleId: testSaleId,
      flashSaleItemId: testItemId,
      userId: testUserId,
      quantity: 1,
      delayMs: 60000,
    });

    const existsBefore = await getReservationExpiryJob(dummyResvId);
    assert.ok(existsBefore);

    const cancelled = await cancelReservationExpiryJob(dummyResvId);
    assert.strictEqual(cancelled, true);

    const existsAfter = await getReservationExpiryJob(dummyResvId);
    assert.strictEqual(existsAfter, undefined);
  });
});
