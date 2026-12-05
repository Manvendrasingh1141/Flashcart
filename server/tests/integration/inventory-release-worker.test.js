import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { OrderRepository } from "../../src/repositories/order.repository.js";
import { InventoryReservationRepository } from "../../src/repositories/inventory-reservation.repository.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Inventory Release Worker (Integration Tests)", async (t) => {
  let testUserId1;
  let testUserId2;
  let testProductId;
  let testSaleId;
  let testItemId;

  t.before(async () => {
    // 1. Create test users
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Worker User 1', 'worker_user1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Worker User 2', 'worker_user2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Worker Test Item', 'Worker Desc', 700.00, 'SKU-WRK-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Worker Flash Sale',
        'Testing worker release',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 4. Enroll item with allocated quantity = 10
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 350.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    // Clean Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    // Clean DB
    if (testSaleId) {
      await pool.query(`DELETE FROM order_items WHERE flash_sale_item_id = $1`, [testItemId]);
      await pool.query(`DELETE FROM orders WHERE user_id IN ($1, $2)`, [testUserId1, testUserId2]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [testSaleId]);
    }
    if (testProductId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [testProductId]);
    }
    if (testUserId1 || testUserId2) {
      await pool.query(`DELETE FROM users.users WHERE id IN ($1, $2)`, [testUserId1, testUserId2]);
    }

    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should expire pending reservation & order and restore Redis stock counter", async () => {
    // 1. Reserve 1 unit
    const resv = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    const stockAfterReserve = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(stockAfterReserve, 9);

    // 2. Create order linked to reservation
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv.reservation_id,
    });
    assert.strictEqual(order.status, "pending_payment");

    // 3. Execute Worker job for expiration
    const mockJob = {
      data: {
        reservationId: resv.reservation_id,
        flashSaleItemId: testItemId,
        userId: testUserId1,
        quantity: 1,
      },
    };

    const workerResult = await processReservationExpiryJob(mockJob);
    assert.strictEqual(workerResult.status, "EXPIRED_AND_RELEASED");

    // 4. Verify DB: reservation marked expired
    const updatedResv = await InventoryReservationRepository.getReservationById(resv.reservation_id);
    assert.strictEqual(updatedResv.status, "expired");

    // 5. Verify DB: order marked expired
    const updatedOrder = await OrderRepository.getOrderById(order.id);
    assert.strictEqual(updatedOrder.status, "expired");

    // 6. Verify Redis: stock counter restored to 10
    const stockAfterRelease = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(stockAfterRelease, 10);
  });

  await t.test("should safely skip stock restoration if reservation was confirmed by payment (race condition)", async () => {
    // 1. Reserve 1 unit for User 2
    const resv = await InventoryReservationService.reserve({
      userId: testUserId2,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 9);

    // 2. Simulate payment settlement: set reservation status to 'confirmed'
    await pool.query(`
      UPDATE inventory_reservations
      SET status = 'confirmed', confirmed_at = CURRENT_TIMESTAMP
      WHERE id = $1
    `, [resv.reservation_id]);

    // 3. Worker job triggers
    const mockJob = {
      data: {
        reservationId: resv.reservation_id,
        flashSaleItemId: testItemId,
        userId: testUserId2,
        quantity: 1,
      },
    };

    const workerResult = await processReservationExpiryJob(mockJob);
    assert.strictEqual(workerResult.status, "SKIPPED");
    assert.strictEqual(workerResult.reason, "RESERVATION_NOT_PENDING");

    // 4. Stock must NOT be restored (remains 9 because goods were purchased)
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 9);
  });

  await t.test("should be idempotent on duplicate job runs", async () => {
    // Re-run the mock job from test 1 (which was already expired)
    const mockJob = {
      data: {
        reservationId: crypto.randomUUID(), // non-existent or previously expired
        flashSaleItemId: testItemId,
        userId: testUserId1,
        quantity: 1,
      },
    };

    const result = await processReservationExpiryJob(mockJob);
    assert.strictEqual(result.status, "SKIPPED");
  });
});
