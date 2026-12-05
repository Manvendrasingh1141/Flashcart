import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { acquireLock, releaseLock } from "../../src/utils/lock.js";
import { RECONCILE_STOCK_CAS_LUA } from "../../src/redis-scripts/inventory-reservation.script.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { InventoryReconciliationWorker } from "../../src/workers/inventory-reconciliation.worker.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Inventory Reconciliation & Consistency Worker (Integration Tests)", async (t) => {
  let testUserId1;
  let testUserId2;
  let testProductId;
  let testSaleId;
  let testItemId;

  t.before(async () => {
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Reconcile User 1', 'reconcile_u1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Reconcile User 2', 'reconcile_u2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Reconcile Smartwatch', 'Sync Watch', 699.00, 'SKU-REC-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Reconciliation Flash Sale',
        'Testing reconciliation',
        CURRENT_TIMESTAMP - INTERVAL '10 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 399.00, 10, 0, 0, 5, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const claim1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const claim2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, claim1, claim2);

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

  await t.test("should sweep overdue pending reservations missed by delayed queue and restore inventory", async () => {
    // 1. Reserve 2 units and create an order
    const resv = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 2,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv.reservation_id,
    });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 8);

    // 2. Backdate reservation expiry 30 seconds into the past (simulating missed BullMQ timer)
    await pool.query(
      `
      UPDATE inventory_reservations
      SET created_at = CURRENT_TIMESTAMP - INTERVAL '6 minutes',
          expires_at = CURRENT_TIMESTAMP - INTERVAL '30 seconds'
      WHERE id = $1
      `,
      [resv.reservation_id]
    );

    const worker = new InventoryReconciliationWorker({
      lockKey: `lock:test:reconcile:${crypto.randomUUID()}`,
    });
    const summary = await worker.runReconciliationCycle({
      graceSeconds: 15,
      itemIds: [testItemId],
    });

    assert.strictEqual(summary.executed, true);
    assert.strictEqual(summary.expiredCount, 1);

    // Verify reservation & order expired in PostgreSQL
    const resvDb = await pool.query(`SELECT status FROM inventory_reservations WHERE id = $1`, [resv.reservation_id]);
    assert.strictEqual(resvDb.rows[0].status, "expired");

    const orderDb = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    assert.strictEqual(orderDb.rows[0].status, "expired");

    // Verify DB reserved_quantity = 0 and Redis stock restored to 10
    const itemDb = await pool.query(`SELECT reserved_quantity FROM flash_sale_items WHERE id = $1`, [testItemId]);
    assert.strictEqual(itemDb.rows[0].reserved_quantity, 0);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);
  });

  await t.test("should recover cold/missing Redis stock counter from PostgreSQL authoritative state", async () => {
    // Hold 1 active valid reservation so authoritative available should be 9
    const activeResv = await InventoryReservationService.reserve({
      userId: testUserId2,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 9);

    // Simulate Redis restart / key eviction
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    await redisClient.del(stockKey);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), null);

    const worker = new InventoryReconciliationWorker({
      lockKey: `lock:test:reconcile:${crypto.randomUUID()}`,
    });
    const summary = await worker.runReconciliationCycle({
      graceSeconds: 15,
      itemIds: [testItemId],
    });

    assert.strictEqual(summary.executed, true);
    assert.strictEqual(summary.redisWarmedCount, 1);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 9);

    // Cleanup active reservation cleanly via expiry simulation
    await pool.query(
      `
      UPDATE inventory_reservations
      SET created_at = CURRENT_TIMESTAMP - INTERVAL '6 minutes',
          expires_at = CURRENT_TIMESTAMP - INTERVAL '30 seconds'
      WHERE id = $1
      `,
      [activeResv.reservation_id]
    );
    await worker.runReconciliationCycle({ graceSeconds: 15, itemIds: [testItemId] });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);
  });

  await t.test("should repair DB/Redis counter drift and prevent CAS overwrite on concurrent mutation", async () => {
    // Simulate drift: DB reserved_quantity = 3 (with 0 pending rows) & Redis stock = 4
    await pool.query(`UPDATE flash_sale_items SET reserved_quantity = 3 WHERE id = $1`, [testItemId]);
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    await redisClient.set(stockKey, 4);

    const worker = new InventoryReconciliationWorker({
      lockKey: `lock:test:reconcile:${crypto.randomUUID()}`,
    });
    const summary = await worker.runReconciliationCycle({
      graceSeconds: 15,
      itemIds: [testItemId],
    });

    assert.strictEqual(summary.executed, true);
    assert.strictEqual(summary.dbRepairedCount, 1);
    assert.strictEqual(summary.redisHealedCount, 1);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);

    // Verify CAS aborts safely if stock changed between observation and CAS write
    const casConflict = await redisClient.eval(
      RECONCILE_STOCK_CAS_LUA,
      1,
      stockKey,
      "9", // stale observed value (actual is 10)
      "10"
    );
    assert.strictEqual(casConflict[0], 0);
    assert.strictEqual(casConflict[1], "ERR_CONCURRENT_MODIFICATION");
  });

  await t.test("should skip reconciliation safely when cluster lock is held by another instance", async () => {
    const lockKey = `lock:test:reconcile:${crypto.randomUUID()}`;
    const lock = await acquireLock(lockKey, 10000);
    assert.strictEqual(lock.acquired, true);

    try {
      const worker = new InventoryReconciliationWorker({ lockKey });
      const summary = await worker.runReconciliationCycle({ itemIds: [testItemId] });

      assert.strictEqual(summary.executed, false);
      assert.strictEqual(summary.reason, "LOCKED_BY_ANOTHER_INSTANCE");
    } finally {
      await releaseLock(lockKey, lock.identifier);
    }
  });
});
