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
import { getReservationExpiryJob, closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Payment Success & Inventory Confirmation (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  let testUserId;
  let testProductId;
  let testSaleId;
  let testItemId;
  let reservation;
  let order;
  let paymentIntent;
  const createdEventIds = [];

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // 1. Create test user
    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Settlement Shopper', 'settle_user_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId = userRes.rows[0].id;

    // 2. Create test product
    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Settlement Monitor', 'Test Desc', 400.00, 'SKU-SETTLE-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    // 3. Create active flash sale
    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Settlement Flash Sale',
        'Testing settlement',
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
        $1, $2, 199.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);

    // 5. Reserve 1 unit
    reservation = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    // 6. Create order
    order = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: reservation.reservation_id,
    });

    // 7. Create payment intent
    paymentIntent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId: testUserId,
    });
  });

  t.after(async () => {
    // Cleanup Redis
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
    await redisClient.del(stockKey, userClaimKey);

    // Cleanup DB
    if (createdEventIds.length > 0) {
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`, [createdEventIds]);
    }
    if (testSaleId) {
      await pool.query(`DELETE FROM payment_intents WHERE user_id = $1`, [testUserId]);
      await pool.query(`DELETE FROM order_items WHERE flash_sale_item_id = $1`, [testItemId]);
      await pool.query(`DELETE FROM orders WHERE user_id = $1`, [testUserId]);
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

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should process payment_intent.succeeded webhook, confirm order & inventory, and cancel expiry timer", async () => {
    // Verify pre-conditions
    const itemBefore = await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [testItemId]);
    assert.strictEqual(itemBefore.rows[0].reserved_quantity, 1);
    assert.strictEqual(itemBefore.rows[0].sold_quantity, 0);

    const jobBefore = await getReservationExpiryJob(reservation.reservation_id);
    assert.ok(jobBefore, "Timer job must exist prior to settlement");

    // Construct webhook payload
    const eventId = `evt_settle_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: paymentIntent.payment_intent_id,
        amount: "199.00",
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
    assert.strictEqual(body.status, "processed");
    assert.strictEqual(body.settlement.settled, true);

    // Verify PostgreSQL order status is 'paid'
    const orderRes = await pool.query(`SELECT status, paid_at FROM orders WHERE id = $1`, [order.id]);
    assert.strictEqual(orderRes.rows[0].status, "paid");
    assert.ok(orderRes.rows[0].paid_at);

    // Verify reservation status is 'confirmed'
    const resvRes = await pool.query(`SELECT status, confirmed_at FROM inventory_reservations WHERE id = $1`, [reservation.reservation_id]);
    assert.strictEqual(resvRes.rows[0].status, "confirmed");
    assert.ok(resvRes.rows[0].confirmed_at);

    // Verify durable inventory: reserved_quantity decremented, sold_quantity incremented
    const itemAfter = await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [testItemId]);
    assert.strictEqual(itemAfter.rows[0].reserved_quantity, 0);
    assert.strictEqual(itemAfter.rows[0].sold_quantity, 1);

    // Verify BullMQ delayed timer was cancelled
    const jobAfter = await getReservationExpiryJob(reservation.reservation_id);
    assert.strictEqual(jobAfter, undefined);
  });

  await t.test("should idempotently handle duplicate payment success settlement without error", async () => {
    // Settle again on the already paid payment intent
    const result = await PaymentService.handlePaymentSuccess(paymentIntent.payment_intent_id);
    assert.strictEqual(result.settled, false);
    assert.strictEqual(result.reason, "ORDER_NOT_PENDING");
  });
});
