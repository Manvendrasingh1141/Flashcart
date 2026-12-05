import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "crypto";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { PaymentService } from "../../src/services/payment.service.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

test("Late Payment Webhook & Automated Refund Handling (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  let testUserId1;
  let testUserId2;
  let testProductId;
  let testSaleId;
  let testItemId;
  let expiredIntentId;
  let expiredOrderId;
  const createdEventIds = [];

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // 1. Create test users
    const userRes1 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Late Pay User 1', 'late_user1_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId1 = userRes1.rows[0].id;

    const userRes2 = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Late Pay User 2', 'late_user2_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId2 = userRes2.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Late Payment Headphones', 'Test Desc', 599.00, 'SKU-LATE-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Late Payment Flash Sale',
        'Testing late payment refunds',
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
        $1, $2, 299.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey1 = InventoryReservationService.getUserClaimKey(testItemId, testUserId1);
    const userClaimKey2 = InventoryReservationService.getUserClaimKey(testItemId, testUserId2);
    await redisClient.del(stockKey, userClaimKey1, userClaimKey2);

    if (createdEventIds.length > 0) {
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`, [createdEventIds]);
    }
    if (testSaleId) {
      await pool.query(`DELETE FROM payment_refunds WHERE order_id IN (SELECT id FROM orders WHERE user_id IN ($1, $2))`, [testUserId1, testUserId2]);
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
      await pool.query(`DELETE FROM users.users WHERE id IN ($1, $2)`, [testUserId1, testUserId2]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should initiate automatic refund when payment_intent.succeeded arrives after reservation expired", async () => {
    // 1. User 1 reserves 1 unit, creates order, initiates payment intent
    const resv = await InventoryReservationService.reserve({
      userId: testUserId1,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId1,
      reservationId: resv.reservation_id,
    });
    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId: testUserId1,
    });
    expiredOrderId = order.id;
    expiredIntentId = intent.payment_intent_id;

    // 2. Expiry worker runs at minute 5:00 and releases inventory
    const workerRes = await processReservationExpiryJob({
      data: {
        reservationId: resv.reservation_id,
        flashSaleItemId: testItemId,
        userId: testUserId1,
        quantity: 1,
      },
    });
    assert.strictEqual(workerRes.status, "EXPIRED_AND_RELEASED");
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);

    // 3. Late payment webhook arrives at minute 5:02
    const eventId = `evt_late_exp_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);
    const payloadString = JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: expiredIntentId,
        amount: "299.00",
        currency: "INR",
      },
    });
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
    assert.strictEqual(body.received, true);
    assert.strictEqual(body.status, "refund_initiated");
    assert.strictEqual(body.settlement.settled, false);
    assert.strictEqual(body.settlement.refunded, true);
    assert.strictEqual(body.settlement.orderStatus, "refunded");
    assert.ok(body.settlement.refundId.startsWith("ref_mock_"));

    // 4. Verify PostgreSQL state: order & intent marked refunded, audit row created
    const orderDb = await pool.query(`SELECT status FROM orders WHERE id = $1`, [expiredOrderId]);
    assert.strictEqual(orderDb.rows[0].status, "refunded");

    const intentDb = await pool.query(`SELECT status FROM payment_intents WHERE id = $1`, [expiredIntentId]);
    assert.strictEqual(intentDb.rows[0].status, "refunded");

    const refundDb = await pool.query(`SELECT * FROM payment_refunds WHERE payment_intent_id = $1`, [expiredIntentId]);
    assert.strictEqual(refundDb.rowCount, 1);
    assert.strictEqual(refundDb.rows[0].reason, "inventory_expired");
    assert.strictEqual(refundDb.rows[0].amount, "299.00");

    // 5. Verify inventory was NOT deducted (zero oversell)
    const itemDb = await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [testItemId]);
    assert.strictEqual(itemDb.rows[0].reserved_quantity, 0);
    assert.strictEqual(itemDb.rows[0].sold_quantity, 0);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);
  });

  await t.test("should be idempotent if a second late webhook arrives for an already refunded intent", async () => {
    const result = await PaymentService.handlePaymentSuccess(expiredIntentId);
    assert.strictEqual(result.settled, false);
    assert.strictEqual(result.refunded, false);
    assert.strictEqual(result.alreadyRefunded, true);

    const refundDb = await pool.query(`SELECT count(*) FROM payment_refunds WHERE payment_intent_id = $1`, [expiredIntentId]);
    assert.strictEqual(parseInt(refundDb.rows[0].count, 10), 1);
  });

  await t.test("should initiate automatic refund when payment_intent.succeeded arrives after user cancelled order", async () => {
    // 1. User 2 reserves, creates order, creates intent, then cancels order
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

    await OrderService.cancelOrder({ orderId: order.id, userId: testUserId2 });
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 10);

    // 2. Late webhook arrives for the cancelled order
    const eventId = `evt_late_cancel_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);
    const payloadString = JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: intent.payment_intent_id,
      },
    });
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
    assert.strictEqual(body.status, "refund_initiated");
    assert.strictEqual(body.settlement.refunded, true);
    assert.strictEqual(body.settlement.refund.reason, "order_cancelled");
  });

  await t.test("should reject webhook when payload amount does not match server-side payment intent amount", async () => {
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

    const eventId = `evt_tamper_amt_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);
    const payloadString = JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: intent.payment_intent_id,
        amount: "1.00", // tampered vs 299.00
      },
    });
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
    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.error.code, "PAYMENT_AMOUNT_MISMATCH");

    // Cleanup User 2's active order
    await OrderService.cancelOrder({ orderId: order.id, userId: testUserId2 });
  });
});
