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
import { PaymentService } from "../../src/services/payment.service.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import { getReservationExpiryJob, closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Payment Failure & User Cancellation (Integration Tests)", async (t) => {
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
  let order1;
  let resv1;
  const createdEventIds = [];

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // 1. Create test users
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Cancel User 1', 'cancel_user1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Cancel User 2', 'cancel_user2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;
    token1 = await createToken(testUserId1, "cancel1@flashcart.com");
    token2 = await createToken(testUserId2, "cancel2@flashcart.com");

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Cancellation Item', 'Test Desc', 500.00, 'SKU-CNC-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Cancel Flash Sale',
        'Testing cancellation',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    // 4. Enroll item (quantity = 10)
    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 250.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    // Cleanup Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    // Cleanup DB
    if (createdEventIds.length > 0) {
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`, [createdEventIds]);
    }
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

  await t.test("should allow user to cancel pending order, updating DB and restoring Redis stock immediately", async () => {
    // 1. Reserve 1 unit
    resv1 = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 9);

    // 2. Create order
    order1 = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv1.reservation_id,
    });
    assert.strictEqual(order1.status, "pending_payment");

    // Timer exists
    const timerBefore = await getReservationExpiryJob(resv1.reservation_id);
    assert.ok(timerBefore);

    // 3. User cancels order via API
    const res = await fetch(`${baseUrl}/api/v1/checkout/orders/${order1.id}/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token1}`,
      },
      body: JSON.stringify({}),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.order.status, "cancelled");

    // 4. Verify DB records
    const orderDb = await pool.query(`SELECT status, cancelled_at FROM orders WHERE id = $1`, [order1.id]);
    assert.strictEqual(orderDb.rows[0].status, "cancelled");
    assert.ok(orderDb.rows[0].cancelled_at);

    const resvDb = await pool.query(`SELECT status, cancelled_at FROM inventory_reservations WHERE id = $1`, [resv1.reservation_id]);
    assert.strictEqual(resvDb.rows[0].status, "cancelled");

    // 5. Verify Redis stock counter restored to 10
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);

    // 6. Verify BullMQ delayed timer cancelled
    const timerAfter = await getReservationExpiryJob(resv1.reservation_id);
    assert.strictEqual(timerAfter, undefined);
  });

  await t.test("should reject cancelling order if user does not own it (HTTP 403)", async () => {
    // Re-reserve unit for User 1
    const resv = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv.reservation_id,
    });

    // User 2 tries to cancel User 1's order
    const res = await fetch(`${baseUrl}/api/v1/checkout/orders/${order.id}/cancel`, {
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

  await t.test("should handle gateway payment_intent.payment_failed webhook by cancelling order and releasing inventory", async () => {
    // 1. Reserve 1 unit for User 2
    const resv = await InventoryReservationService.reserve({
      userId: testUserId2,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId2,
      reservationId: resv.reservation_id,
    });
    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId: testUserId2,
    });

    // Stock was 8
    const stockDuring = await InventoryReservationService.getRedisStock(testItemId);

    // 2. Send payment_failed webhook
    const eventId = `evt_fail_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      id: eventId,
      type: "payment_intent.payment_failed",
      data: {
        payment_intent_id: intent.payment_intent_id,
      },
    };
    const payloadString = JSON.stringify(payload);
    const signature = defaultPaymentGateway.generateTestSignature(payloadString);

    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payloadString,
    });

    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.settlement.handled, true);

    // 3. Verify intent status is 'failed' and order is 'cancelled'
    const intentDb = await pool.query(`SELECT status FROM payment_intents WHERE id = $1`, [intent.payment_intent_id]);
    assert.strictEqual(intentDb.rows[0].status, "failed");

    const orderDb = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    assert.strictEqual(orderDb.rows[0].status, "cancelled");

    // 4. Redis stock restored (+1)
    const stockAfter = await InventoryReservationService.getRedisStock(testItemId);
    assert.strictEqual(stockAfter, stockDuring + 1);
  });
});
