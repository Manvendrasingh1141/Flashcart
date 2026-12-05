import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { InventoryReservationRepository } from "../../src/repositories/inventory-reservation.repository.js";
import { closeAllQueues } from "../../src/queues/index.js";

test("Atomic Inventory Reservation & Concurrency (Integration Tests)", async (t) => {
  let testUserId1;
  let testUserId2;
  let testProductId;
  let testSaleId;
  let testItemId;

  t.before(async () => {
    // 1. Create test users
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Resv Shopper One', 'resv_shopper1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Resv Shopper Two', 'resv_shopper2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Resv Test iPhone', 'Test Desc', 999.99, 'SKU-RESV-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Active Resv Flash Sale',
        'Testing reservations',
        CURRENT_TIMESTAMP - INTERVAL '10 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 4. Enroll item with 5 allocated quantity and max_per_user = 1
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 499.99, 5, 0, 0, 1, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    // Warm Redis stock
    await InventoryReservationService.warmStock(testItemId, 5);
  });

  t.after(async () => {
    // Clean Redis keys
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    // Clean PostgreSQL test rows
    if (testSaleId) {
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

    await closeAllQueues();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should successfully reserve 1 unit atomically via Redis and persist in PostgreSQL", async () => {
    const reservation = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    assert.ok(reservation.reservation_id);
    assert.strictEqual(reservation.status, "pending");
    assert.strictEqual(reservation.quantity, 1);
    assert.strictEqual(reservation.remaining_stock, 4);

    // Verify Redis stock
    const redisStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(redisStock, 4);

    // Verify PostgreSQL record
    const dbResv = await InventoryReservationRepository.getReservationById(reservation.reservation_id);
    assert.ok(dbResv);
    assert.strictEqual(dbResv.status, "pending");
    assert.strictEqual(dbResv.quantity, 1);

    // Verify flash_sale_items reserved_quantity incremented
    const itemDetails = await InventoryReservationRepository.getFlashSaleItemDetails(testItemId);
    assert.strictEqual(itemDetails.reserved_quantity, 1);
  });

  await t.test("should reject duplicate reservation exceeding max_per_user limit", async () => {
    await assert.rejects(
      async () => {
        await InventoryReservationService.reserve({
          userId: testUserId1,
          flashSaleItemId: testItemId,
          quantity: 1,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 409);
        assert.ok(
          err.code === "USER_LIMIT_EXCEEDED" || err.code === "CONCURRENT_RESERVATION_EXISTS"
        );
        return true;
      }
    );

    // Stock should not be modified
    const redisStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(redisStock, 4);
  });

  await t.test("should allow independent user to reserve remaining stock", async () => {
    const reservation = await InventoryReservationService.reserve({
      userId: testUserId2,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    assert.ok(reservation.reservation_id);
    assert.strictEqual(reservation.remaining_stock, 3);

    const redisStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(redisStock, 3);
  });

  await t.test("should reject reservation when stock is depleted (ERR_SOLD_OUT)", async () => {
    // Force Redis stock to 0 to test boundary
    await redisClient.set(InventoryReservationService.getStockKey(testItemId), 0);

    const ephemeralUserId = crypto.randomUUID();
    // Insert dummy user in DB
    await pool.query(`
      INSERT INTO users.users (id, full_name, email, password_hash, account_status)
      VALUES ($1, 'Ephemeral Shopper', 'ephemeral_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
    `, [ephemeralUserId]);

    await assert.rejects(
      async () => {
        await InventoryReservationService.reserve({
          userId: ephemeralUserId,
          flashSaleItemId: testItemId,
          quantity: 1,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 409);
        assert.strictEqual(err.code, "SOLD_OUT");
        return true;
      }
    );

    // Cleanup ephemeral user
    await pool.query(`DELETE FROM users.users WHERE id = $1`, [ephemeralUserId]);
  });

  await t.test("Concurrency test: 20 parallel requests for 3 remaining units guarantees zero overselling", async () => {
    // Set stock to exactly 3
    await redisClient.set(InventoryReservationService.getStockKey(testItemId), 3);

    // Create 20 unique test users
    const users = [];
    for (let i = 0; i < 20; i++) {
      const uId = crypto.randomUUID();
      users.push(uId);
      await pool.query(`
        INSERT INTO users.users (id, full_name, email, password_hash, account_status)
        VALUES ($1, 'Burst Shopper ${i}', 'burst_user_${i}_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      `, [uId]);
    }

    // Launch 20 concurrent reservations simultaneously
    const results = await Promise.allSettled(
      users.map((uid) =>
        InventoryReservationService.reserve({
          userId: uid,
          flashSaleItemId: testItemId,
          quantity: 1,
        })
      )
    );

    const successes = results.filter((r) => r.status === "fulfilled");
    const rejections = results.filter((r) => r.status === "rejected");

    assert.strictEqual(successes.length, 3, "Exactly 3 reservations must succeed");
    assert.strictEqual(rejections.length, 17, "Exactly 17 reservations must be rejected");

    // Stock in Redis must be exactly 0 (no negative counters)
    const finalStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(finalStock, 0, "Redis stock must be exactly 0 with zero overselling");

    // Clean up burst users
    await pool.query(`DELETE FROM inventory_reservations WHERE user_id = ANY($1::uuid[])`, [users]);
    await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [users]);
  });

  await t.test("Compensating Rollback: should restore Redis stock if PostgreSQL durable insert fails", async () => {
    // Reset stock to 2
    await redisClient.set(InventoryReservationService.getStockKey(testItemId), 2);

    const fakeUserId = crypto.randomUUID(); // Valid UUID format, but not in users table (FK violation)
    const initialStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(initialStock, 2);

    await assert.rejects(
      async () => {
        await InventoryReservationService.reserve({
          userId: fakeUserId,
          flashSaleItemId: testItemId,
          quantity: 1,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 500);
        assert.strictEqual(err.code, "DATABASE_RESERVATION_ERROR");
        return true;
      }
    );

    // Verify Redis stock was restored by compensating Lua rollback
    const restoredStock = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(restoredStock, 2, "Redis stock must be restored to 2 after DB failure");
  });
});
