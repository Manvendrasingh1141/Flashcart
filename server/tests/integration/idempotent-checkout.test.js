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
import { closeAllQueues } from "../../src/queues/index.js";

test("Idempotent Checkout API (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  let testUserId1;
  let testUserId2;
  let token1;
  let token2;
  let testProductId;
  let testSaleId;
  let testItemId;
  let reservation1;

  const createToken = async (userId, email) => {
    const sess = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Test', 'node-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [userId]
    );
    return jwt.sign({ user_id: userId, session_id: sess.rows[0].id, email }, config.JWT_SECRET, { expiresIn: "10m" });
  };

  t.before(async () => {
    // 1. Start server on dynamic port
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // 2. Create test shoppers
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Idemp Shopper 1', 'idemp_shopper1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Idemp Shopper 2', 'idemp_shopper2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;
    token1 = await createToken(testUserId1, "idemp1@flashcart.com");
    token2 = await createToken(testUserId2, "idemp2@flashcart.com");

    // 3. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Idemp Checkout Item', 'Test Desc', 800.00, 'SKU-IDEMP-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 4. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Idemp Checkout Sale',
        'Testing idempotency',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 5. Enroll item (price 399.00, quantity 10)
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 399.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);

    // 6. Create reservation for User 1
    reservation1 = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
  });

  t.after(async () => {
    // Clean Redis keys
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    const idempKeys = await redisClient.keys("flashcart:idempotency:*");
    if (idempKeys.length > 0) {
      await redisClient.del(...idempKeys);
    }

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
      await pool.query(`DELETE FROM auth.sessions WHERE user_id IN ($1, $2)`, [testUserId1, testUserId2]);
      await pool.query(`DELETE FROM users.users WHERE id IN ($1, $2)`, [testUserId1, testUserId2]);
    }

    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await closeAllQueues();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should reject request when Idempotency-Key header is missing", async () => {
    const res = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({
        reservation_id: reservation1.reservation_id,
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.error.code, "IDEMPOTENCY_KEY_REQUIRED");
  });

  await t.test("should process checkout on first attempt and return 201 with cache miss header", async () => {
    const idempotencyKey = crypto.randomUUID();

    const res = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        reservation_id: reservation1.reservation_id,
      }),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.headers.get("x-cache-idempotency"), "MISS");
    assert.strictEqual(body.success, true);
    assert.ok(body.data.order.id);
    assert.strictEqual(body.data.order.reservation_id, reservation1.reservation_id);
    assert.strictEqual(body.data.order.total_amount, "399.00");

    // Retry with identical Idempotency-Key -> should replay cached 201 with cache hit header
    const replayRes = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        reservation_id: reservation1.reservation_id,
      }),
    });

    const replayBody = await replayRes.json();
    assert.strictEqual(replayRes.status, 201);
    assert.strictEqual(replayRes.headers.get("x-cache-idempotency"), "HIT");
    assert.deepStrictEqual(replayBody, body);

    // Verify exactly one order was persisted in database
    const dbOrders = await pool.query(
      `SELECT count(*) FROM orders WHERE reservation_id = $1`,
      [reservation1.reservation_id]
    );
    assert.strictEqual(parseInt(dbOrders.rows[0].count, 10), 1);
  });

  await t.test("should detect payload tampering when same Idempotency-Key is reused with different payload", async () => {
    const key = crypto.randomUUID();

    // Create a new reservation for User 2
    const resvUser2 = await InventoryReservationService.reserve({
      userId: testUserId2,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    // 1. Initial checkout for User 2
    const res1 = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token2}`,
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        reservation_id: resvUser2.reservation_id,
      }),
    });
    assert.strictEqual(res1.status, 201);

    // 2. Client tampers with payload using different reservation
    const res2 = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token2}`,
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        reservation_id: crypto.randomUUID(), // altered payload
      }),
    });

    const body2 = await res2.json();
    assert.strictEqual(res2.status, 422);
    assert.strictEqual(body2.error.code, "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");
  });
});
