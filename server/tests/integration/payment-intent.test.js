import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import config from "../../src/configs/env.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Payment Intent Creation & Gateway Mock (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  let testUserId1;
  let testUserId2;
  let token1;
  let token2;

  const createToken = async (userId, email) => {
    const sess = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Test', 'node-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [userId]
    );
    return jwt.sign({ user_id: userId, session_id: sess.rows[0].id, email }, config.JWT_SECRET, { expiresIn: "10m" });
  };
  let testProductId;
  let testSaleId;
  let testItemId;
  let testOrderId;
  let expiredOrderId;

  t.before(async () => {
    // 1. Start server on dynamic port
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // 2. Create test shoppers
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Payment Shopper 1', 'pay_shopper1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Payment Shopper 2', 'pay_shopper2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;
    token1 = await createToken(testUserId1, "pay1@flashcart.com");
    token2 = await createToken(testUserId2, "pay2@flashcart.com");

    // 3. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Payment Test Laptop', 'Laptop Desc', 1500.00, 'SKU-PAY-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 4. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Payment Flash Sale',
        'Testing payments',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 5. Enroll item (price 899.00, quantity 10)
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 899.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);

    // 6. Create active reservation & order for User 1
    const resv1 = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    const order1 = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv1.reservation_id,
    });
    testOrderId = order1.id;

    // 7. Seed an expired order for User 2
    const expiredResvId = crypto.randomUUID();
    await pool.query(`
      INSERT INTO inventory_reservations (
        id, flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, 1, 'expired', CURRENT_TIMESTAMP - INTERVAL '10 seconds', CURRENT_TIMESTAMP - INTERVAL '10 minutes', CURRENT_TIMESTAMP
      )
    `, [expiredResvId, testSaleId, testItemId, testUserId2]);

    expiredOrderId = crypto.randomUUID();
    await pool.query(`
      INSERT INTO orders (
        id, user_id, reservation_id, total_amount, currency, status, expires_at, created_at, updated_at
      ) VALUES (
        $1, $2, $3, 899.00, 'INR', 'expired', CURRENT_TIMESTAMP - INTERVAL '10 seconds', CURRENT_TIMESTAMP - INTERVAL '10 minutes', CURRENT_TIMESTAMP
      )
    `, [expiredOrderId, testUserId2, expiredResvId]);
  });

  t.after(async () => {
    // Clean Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    // Clean DB
    if (testSaleId) {
      await pool.query(`DELETE FROM payment_intents WHERE user_id IN ($1, $2)`, [testUserId1, testUserId2]);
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
      await pool.query(`DELETE FROM auth.sessions WHERE user_id IN ($1, $2)`, [testUserId1, testUserId2]);
      await pool.query(`DELETE FROM users.users WHERE id IN ($1, $2)`, [testUserId1, testUserId2]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should successfully create payment intent for valid pending order", async () => {
    const res = await fetch(`${baseUrl}/api/v1/payments/orders/${testOrderId}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 201);
    assert.strictEqual(body.success, true);

    const intent = body.data.payment_intent;
    assert.ok(intent.payment_intent_id.startsWith("pi_mock_"));
    assert.ok(intent.client_secret.startsWith("cs_mock_"));
    assert.strictEqual(intent.amount, "899.00");
    assert.strictEqual(intent.currency, "INR");
    assert.strictEqual(intent.status, "requires_payment_method");
    assert.strictEqual(intent.order_id, testOrderId);

    // Idempotent retrieval: calling again returns the identical intent
    const res2 = await fetch(`${baseUrl}/api/v1/payments/orders/${testOrderId}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({}),
    });
    const body2 = await res2.json();
    assert.strictEqual(res2.status, 201);
    assert.strictEqual(body2.data.payment_intent.payment_intent_id, intent.payment_intent_id);
  });

  await t.test("should reject payment intent creation if user does not own the order", async () => {
    const res = await fetch(`${baseUrl}/api/v1/payments/orders/${testOrderId}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 403);
    assert.strictEqual(body.error.code, "UNAUTHORIZED_ORDER");
  });

  await t.test("should reject payment intent creation if order has expired", async () => {
    const res = await fetch(`${baseUrl}/api/v1/payments/orders/${expiredOrderId}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token2}`,
      },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 409);
    assert.strictEqual(body.error.code, "INVALID_ORDER_STATUS");
  });

  await t.test("should reject payment intent creation for non-existent order", async () => {
    const fakeOrderId = crypto.randomUUID();
    const res = await fetch(`${baseUrl}/api/v1/payments/orders/${fakeOrderId}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 404);
    assert.strictEqual(body.error.code, "ORDER_NOT_FOUND");
  });
});
