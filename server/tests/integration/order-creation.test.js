import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { closeAllQueues } from "../../src/queues/index.js";
import { OrderRepository } from "../../src/repositories/order.repository.js";

test("Order Creation & Reservation Linking (Integration Tests)", async (t) => {
  let testUserId1;
  let testUserId2;
  let testProductId;
  let testSaleId;
  let testItemId;
  let activeReservation;
  let expiredReservationId;

  t.before(async () => {
    // 1. Create two test shoppers
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Order Shopper 1', 'order_shopper1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Order Shopper 2', 'order_shopper2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Order Test Phone', 'Flash Order Desc', 1200.00, 'SKU-ORD-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Order Creation Flash Sale',
        'Sale for order testing',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 4. Enroll item (price 599.00, quantity 10)
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 599.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    // 5. Warm Redis stock
    await InventoryReservationService.warmStock(testItemId, 10);

    // 6. Create active pending reservation for User 1
    activeReservation = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    // 7. Seed an expired reservation manually in PostgreSQL using User 2 (so it doesn't collide with User 1's pending reservation)
    expiredReservationId = crypto.randomUUID();
    await pool.query(`
      INSERT INTO inventory_reservations (
        id, flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, 1, 'pending', CURRENT_TIMESTAMP - INTERVAL '10 seconds', CURRENT_TIMESTAMP - INTERVAL '10 minutes', CURRENT_TIMESTAMP
      )
    `, [expiredReservationId, testSaleId, testItemId, testUserId2]);
  });

  t.after(async () => {
    // Cleanup Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    // Cleanup DB in foreign key order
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

    await closeAllQueues();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should successfully create order and order items linked to an active pending reservation", async () => {
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: activeReservation.reservation_id,
    });

    assert.ok(order.id);
    assert.strictEqual(order.user_id, testUserId1);
    assert.strictEqual(order.reservation_id, activeReservation.reservation_id);
    assert.strictEqual(order.status, "pending_payment");
    assert.strictEqual(order.total_amount, "599.00");
    assert.strictEqual(order.currency, "INR");
    assert.ok(order.expires_at);

    // Order items verification
    assert.strictEqual(order.items.length, 1);
    const item = order.items[0];
    assert.strictEqual(String(item.flash_sale_item_id), String(testItemId));
    assert.strictEqual(String(item.product_id), String(testProductId));
    assert.strictEqual(item.unit_price, "599.00");
    assert.strictEqual(item.quantity, 1);
    assert.strictEqual(item.total_price, "599.00");

    // Verify durable order in DB
    const fetched = await OrderRepository.getOrderById(order.id);
    assert.ok(fetched);
    assert.strictEqual(fetched.items.length, 1);
  });

  await t.test("should reject creating a second order linking the same reservation (1:1 constraint)", async () => {
    await assert.rejects(
      async () => {
        await OrderService.createOrderFromReservation({
          userId: testUserId1,
          reservationId: activeReservation.reservation_id,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 409);
        assert.strictEqual(err.code, "ORDER_ALREADY_EXISTS");
        return true;
      }
    );
  });

  await t.test("should reject order creation if user does not own the reservation", async () => {
    // Attempt to claim User 1's activeReservation using User 2
    await assert.rejects(
      async () => {
        await OrderService.createOrderFromReservation({
          userId: testUserId2,
          reservationId: activeReservation.reservation_id,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 403);
        assert.strictEqual(err.code, "UNAUTHORIZED_RESERVATION");
        return true;
      }
    );
  });

  await t.test("should reject order creation if reservation has expired", async () => {
    await assert.rejects(
      async () => {
        await OrderService.createOrderFromReservation({
          userId: testUserId2,
          reservationId: expiredReservationId,
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 410);
        assert.strictEqual(err.code, "RESERVATION_EXPIRED");
        return true;
      }
    );
  });

  await t.test("should reject order creation for non-existent reservation", async () => {
    await assert.rejects(
      async () => {
        await OrderService.createOrderFromReservation({
          userId: testUserId1,
          reservationId: crypto.randomUUID(),
        });
      },
      (err) => {
        assert.strictEqual(err.statusCode, 404);
        assert.strictEqual(err.code, "RESERVATION_NOT_FOUND");
        return true;
      }
    );
  });
});
