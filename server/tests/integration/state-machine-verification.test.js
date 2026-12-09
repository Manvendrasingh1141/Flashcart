import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import config from "../../src/configs/env.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { InventoryReservationRepository } from "../../src/repositories/inventory-reservation.repository.js";
import { OrderService } from "../../src/services/order.service.js";
import { OrderRepository } from "../../src/repositories/order.repository.js";
import { PaymentService } from "../../src/services/payment.service.js";
import { PaymentRepository } from "../../src/repositories/payment.repository.js";
import { WebhookRepository } from "../../src/repositories/webhook.repository.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { InventoryReconciliationWorker } from "../../src/workers/inventory-reconciliation.worker.js";
import { withTransaction } from "../../src/utils/db-transaction.js";
import { closeAllQueues } from "../../src/queues/index.js";
import { cancelReservationExpiryJob } from "../../src/queues/reservation-expiry.queue.js";

test("Step 69 Integration — Order, Payment, Refund & Webhook State-Machine Verification", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];
  const createdSaleIds = [];
  const createdProductIds = [];
  const createdItemIds = [];
  const createdEventIds = [];
  const createdOrderIds = [];
  const createdReservationIds = [];

  async function seedUser(label) {
    const id = crypto.randomUUID();
    const email = `step69_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@flashcart.com`;
    createdUserIds.push(id);
    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, $2, $3, 'dummy_hash', 'customer', 'active', CURRENT_TIMESTAMP)`,
      [id, `Step69 ${label}`, email]
    );
    const sess = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Step69', 'fsm-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [id]
    );
    const token = jwt.sign({ user_id: id, session_id: sess.rows[0].id, email, role: "customer" }, config.JWT_SECRET, {
      expiresIn: "15m",
    });
    return { userId: id, token };
  }

  async function seedSaleItem({ allocatedQuantity = 10, maxPerUser = 2 } = {}) {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const prodRes = await pool.query(
      `INSERT INTO products (name, description, price, sku, status)
       VALUES ($1, 'Step69 FSM Item', 1000.00, $2, 'active') RETURNING id`,
      [`FSM Product ${suffix}`, `SKU-S69-${suffix}`]
    );
    const productId = prodRes.rows[0].id;
    createdProductIds.push(productId);

    const saleRes = await pool.query(
      `INSERT INTO flash_sales (title, description, start_time, end_time, status)
       VALUES ($1, 'Step69 FSM Verification', CURRENT_TIMESTAMP - INTERVAL '5 minutes', CURRENT_TIMESTAMP + INTERVAL '1 hour', 'active')
       RETURNING id`,
      [`Step69 Sale ${suffix}`]
    );
    const saleId = saleRes.rows[0].id;
    createdSaleIds.push(saleId);

    const itemRes = await pool.query(
      `INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES ($1, $2, 399.00, $3, 0, 0, $4, 'active') RETURNING id`,
      [saleId, productId, allocatedQuantity, maxPerUser]
    );
    const itemId = itemRes.rows[0].id;
    createdItemIds.push(itemId);

    await InventoryReservationService.warmStock(itemId, allocatedQuantity);
    return { saleId, itemId, productId };
  }

  async function createFullPendingFlow({ userId, itemId, quantity = 1 }) {
    const resv = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity,
    });
    createdReservationIds.push(resv.reservation_id);

    const order = await OrderService.createOrderFromReservation({
      userId,
      reservationId: resv.reservation_id,
    });
    createdOrderIds.push(order.id);

    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId,
    });

    return { resv, order, intent };
  }

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    for (const resvId of createdReservationIds) {
      await cancelReservationExpiryJob(resvId).catch(() => {});
    }

    for (const itemId of createdItemIds) {
      const claimKeys = await redisClient.keys(`flashcart:flashsale:user_claim:${itemId}:*`);
      const keys = [
        InventoryReservationService.getStockKey(itemId),
        InventoryReservationService.getItemMetaKey(itemId),
        InventoryReservationService.getClaimsHydratedKey(itemId),
        ...claimKeys,
      ];
      if (keys.length > 0) {
        await redisClient.del(...keys).catch(() => {});
      }
    }

    if (createdEventIds.length > 0) {
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`, [createdEventIds]);
    }

    if (createdUserIds.length > 0) {
      await pool.query(
        `DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[]) OR aggregate_id IN (SELECT id FROM payment_intents WHERE user_id = ANY($2::uuid[]))`,
        [createdOrderIds, createdUserIds]
      );
      await pool.query(`DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM payment_intents WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM orders WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
    }

    if (createdSaleIds.length > 0) {
      await pool.query(`DELETE FROM reservation_idempotency_keys WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sale_user_claims WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sales WHERE id = ANY($1::bigint[])`, [createdSaleIds]);
    }

    if (createdProductIds.length > 0) {
      await pool.query(`DELETE FROM products WHERE id = ANY($1::bigint[])`, [createdProductIds]);
    }

    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeAllQueues();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("1. Browser requests cannot forge payment/order states & illegal terminal transitions are blocked", async () => {
    const { userId, token } = await seedUser("tamper");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, maxPerUser: 2 });

    // 1a. Checkout ignores client-supplied status/paid_at/total_amount
    const resv = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(resv.reservation_id);

    const checkoutRes = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        reservation_id: resv.reservation_id,
        status: "paid",
        total_amount: "0.01",
      }),
    });
    const checkoutBody = await checkoutRes.json();
    assert.strictEqual(checkoutRes.status, 201);
    const order = checkoutBody.data.order;
    createdOrderIds.push(order.id);
    assert.strictEqual(order.status, "pending_payment");
    assert.strictEqual(order.total_amount, "399.00");

    // 1b. Direct intent creation, processing -> succeeded -> terminal checks
    const intent = await PaymentService.createPaymentIntentForOrder({ orderId: order.id, userId });
    const processing = await PaymentRepository.markPaymentIntentProcessing(intent.payment_intent_id);
    assert.strictEqual(processing.status, "processing");

    const settled = await PaymentService.handlePaymentSuccess(intent.payment_intent_id);
    assert.strictEqual(settled.settled, true);

    // Paid order cannot be cancelled, expired, re-settled, or receive new payment intent
    await assert.rejects(
      () => OrderService.cancelOrder({ orderId: order.id, userId }),
      (err) => err.statusCode === 409 && err.code === "ORDER_NOT_CANCELLABLE"
    );

    const expAttempt = await InventoryReservationRepository.expireReservationAndOrder({
      reservationId: resv.reservation_id,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    assert.strictEqual(expAttempt.expired, false);

    const replaySettle = await PaymentService.handlePaymentSuccess(intent.payment_intent_id);
    assert.strictEqual(replaySettle.settled, false);
    assert.strictEqual(replaySettle.reason, "ORDER_NOT_PENDING");

    await assert.rejects(
      () => PaymentService.createPaymentIntentForOrder({ orderId: order.id, userId }),
      (err) => err.statusCode === 409 && err.code === "INVALID_ORDER_STATUS"
    );
  });

  await t.test("2. Out-of-order webhooks: failed-after-succeeded leaves paid order intact; succeeded-after-failed refunds cleanly", async () => {
    const { userId: u1 } = await seedUser("ooo_1");
    const { userId: u2 } = await seedUser("ooo_2");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, maxPerUser: 2 });

    // Case A: payment_intent.succeeded arrives FIRST, delayed payment_intent.payment_failed arrives SECOND
    const flowA = await createFullPendingFlow({ userId: u1, itemId, quantity: 1 });
    await PaymentService.handlePaymentSuccess(flowA.intent.payment_intent_id);

    const delayedFailRes = await PaymentService.handlePaymentFailure(flowA.intent.payment_intent_id);
    assert.strictEqual(delayedFailRes.status, "ALREADY_SETTLED_OR_EXPIRED");

    const orderADb = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [flowA.order.id])).rows[0];
    const intentADb = (await pool.query(`SELECT status FROM payment_intents WHERE id = $1`, [flowA.intent.payment_intent_id])).rows[0];
    assert.strictEqual(orderADb.status, "paid");
    assert.strictEqual(intentADb.status, "succeeded");

    // Case B: payment_intent.payment_failed arrives FIRST (cancels & releases), delayed payment_intent.succeeded arrives SECOND -> late refund
    const flowB = await createFullPendingFlow({ userId: u2, itemId, quantity: 1 });
    const failRes = await PaymentService.handlePaymentFailure(flowB.intent.payment_intent_id);
    assert.strictEqual(failRes.status, "ORDER_CANCELLED_INVENTORY_RELEASED");

    const delayedSuccess = await PaymentService.handlePaymentSuccess(flowB.intent.payment_intent_id);
    assert.strictEqual(delayedSuccess.settled, false);
    assert.strictEqual(delayedSuccess.refunded, true);
    assert.strictEqual(delayedSuccess.orderStatus, "refunded");

    const intentBDb = (await pool.query(`SELECT status FROM payment_intents WHERE id = $1`, [flowB.intent.payment_intent_id])).rows[0];
    assert.strictEqual(intentBDb.status, "refunded");
  });

  await t.test("3. Pending/uncertain refund workflow, duplicate prevention, failed refund retry, and reconciliation FSM", async () => {
    const { userId: u1 } = await seedUser("refund_pending");
    const { userId: u2 } = await seedUser("refund_retry");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 6, maxPerUser: 2 });

    // Flow 1: Uncertain gateway timeout -> pending refund -> duplicate call does NOT re-refund -> reconcile to succeeded
    const flow1 = await createFullPendingFlow({ userId: u1, itemId, quantity: 1 });
    await processReservationExpiryJob({
      data: {
        reservationId: flow1.resv.reservation_id,
        flashSaleItemId: itemId,
        userId: u1,
        quantity: 1,
      },
    });

    // Intent should have transitioned to 'cancelled' on expiry
    const intentAfterExpiry = (
      await pool.query(`SELECT status FROM payment_intents WHERE id = $1`, [flow1.intent.payment_intent_id])
    ).rows[0];
    assert.strictEqual(intentAfterExpiry.status, "cancelled");

    let gwCalls1 = 0;
    const asyncPendingAdapter = {
      async refundPaymentIntent({ paymentIntentId, amount, currency, reason }) {
        gwCalls1 += 1;
        return {
          refundId: `ref_async_${paymentIntentId}`,
          amount,
          currency,
          reason,
          status: "pending",
        };
      },
    };

    const resPending1 = await PaymentService.handlePaymentSuccess(flow1.intent.payment_intent_id, {
      gatewayAdapter: asyncPendingAdapter,
    });
    assert.strictEqual(resPending1.refundPending, true);
    assert.strictEqual(resPending1.refunded, false);
    assert.strictEqual(resPending1.orderStatus, "expired"); // Order NOT prematurely marked refunded!

    // Duplicate call while 'pending' must NOT call refundPaymentIntent again
    const resPendingDup = await PaymentService.handlePaymentSuccess(flow1.intent.payment_intent_id, {
      gatewayAdapter: asyncPendingAdapter,
    });
    assert.strictEqual(gwCalls1, 1, "Must not invoke gateway refund twice while refund is pending");
    assert.strictEqual(resPendingDup.alreadyInitiated, true);
    assert.strictEqual(resPendingDup.refundPending, true);

    // Webhook refund.succeeded promotes pending -> succeeded & transitions order -> refunded
    const refSuccEvtId = `evt_refsuc_${crypto.randomUUID()}`;
    createdEventIds.push(refSuccEvtId);
    const refSuccPayload = JSON.stringify({
      id: refSuccEvtId,
      type: "refund.succeeded",
      data: {
        payment_intent_id: flow1.intent.payment_intent_id,
        refund_id: `ref_async_${flow1.intent.payment_intent_id}`,
      },
    });
    const whRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": defaultPaymentGateway.generateTestSignature(refSuccPayload),
      },
      body: refSuccPayload,
    });
    assert.strictEqual(whRes.status, 200);

    const order1Final = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [flow1.order.id])).rows[0];
    const refund1Final = (await pool.query(`SELECT status FROM payment_refunds WHERE payment_intent_id = $1`, [flow1.intent.payment_intent_id])).rows[0];
    assert.strictEqual(order1Final.status, "refunded");
    assert.strictEqual(refund1Final.status, "succeeded");

    // Illegal transition: 'succeeded' refund cannot revert to 'failed'
    await assert.rejects(
      () =>
        PaymentService.reconcileRefund({
          paymentIntentId: flow1.intent.payment_intent_id,
          targetStatus: "failed",
        }),
      (err) => err.statusCode === 409 && err.code === "ILLEGAL_STATE_TRANSITION"
    );

    // Flow 2: Failed refund can be safely retried to 'succeeded'
    const flow2 = await createFullPendingFlow({ userId: u2, itemId, quantity: 1 });
    await OrderService.cancelOrder({ orderId: flow2.order.id, userId: u2 });

    let attempt = 0;
    const flakyRefundAdapter = {
      async refundPaymentIntent({ paymentIntentId, amount, currency, reason }) {
        attempt += 1;
        return {
          refundId: `ref_retry_${attempt}_${paymentIntentId}`,
          amount,
          currency,
          reason,
          status: attempt === 1 ? "failed" : "succeeded",
        };
      },
    };

    const failAttempt = await PaymentService.handlePaymentSuccess(flow2.intent.payment_intent_id, {
      gatewayAdapter: flakyRefundAdapter,
    });
    assert.strictEqual(failAttempt.refundFailed, true);
    assert.strictEqual(failAttempt.orderStatus, "cancelled");

    const retrySuccess = await PaymentService.handlePaymentSuccess(flow2.intent.payment_intent_id, {
      gatewayAdapter: flakyRefundAdapter,
    });
    assert.strictEqual(retrySuccess.refunded, true);
    assert.strictEqual(retrySuccess.orderStatus, "refunded");
    assert.strictEqual(attempt, 2);
  });

  await t.test("4. Webhook crash recovery ('processing' -> 'failed' -> retry 'processed') and concurrent duplicate protection", async () => {
    const { userId } = await seedUser("wh_retry");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 4, maxPerUser: 2 });
    const flow = await createFullPendingFlow({ userId, itemId, quantity: 1 });

    // Deliver mismatched amount first (simulates processing error/rejection) -> stored as 'failed', NOT permanently skipped
    const eventId = `evt_whretry_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const badPayload = JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: flow.intent.payment_intent_id,
        amount: "1.00",
      },
    });
    const res1 = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": defaultPaymentGateway.generateTestSignature(badPayload),
      },
      body: badPayload,
    });
    assert.strictEqual(res1.status, 400);

    const failedRow = await WebhookRepository.getEventById(eventId);
    assert.strictEqual(failedRow.status, "failed");
    assert.strictEqual(failedRow.attempts, 1);

    // Corrected retry with SAME eventId recovers from 'failed' -> 'processing' -> 'processed'
    const goodPayload = JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: flow.intent.payment_intent_id,
        amount: "399.00",
      },
    });
    const res2 = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": defaultPaymentGateway.generateTestSignature(goodPayload),
      },
      body: goodPayload,
    });
    assert.strictEqual(res2.status, 200);
    const body2 = await res2.json();
    assert.strictEqual(body2.status, "processed");

    const completedRow = await WebhookRepository.getEventById(eventId);
    assert.strictEqual(completedRow.status, "processed");
    assert.strictEqual(completedRow.attempts, 2);

    // Replay after 'processed' returns duplicate_skipped
    const res3 = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": defaultPaymentGateway.generateTestSignature(goodPayload),
      },
      body: goodPayload,
    });
    assert.strictEqual(res3.status, 200);
    assert.strictEqual((await res3.json()).status, "duplicate_skipped");
  });

  await t.test("5. Concurrent workers (duplicate expiry jobs + reconciler) and settlement/expiry race safety", async () => {
    const { userId: u1 } = await seedUser("worker_race");
    const { userId: u2 } = await seedUser("settle_race");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, maxPerUser: 2 });

    // 5a. Concurrent duplicate expiry workers + reconciler on same overdue reservation
    const resv1 = await InventoryReservationService.reserve({
      userId: u1,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(resv1.reservation_id);

    await pool.query(
      `UPDATE inventory_reservations SET created_at = CURRENT_TIMESTAMP - INTERVAL '10 minutes', expires_at = CURRENT_TIMESTAMP - INTERVAL '20 seconds' WHERE id = $1`,
      [resv1.reservation_id]
    );

    const reconciler = new InventoryReconciliationWorker();
    const [jobA, jobB, recRes] = await Promise.all([
      processReservationExpiryJob({
        data: { reservationId: resv1.reservation_id, flashSaleItemId: itemId, userId: u1, quantity: 1 },
      }),
      processReservationExpiryJob({
        data: { reservationId: resv1.reservation_id, flashSaleItemId: itemId, userId: u1, quantity: 1 },
      }),
      reconciler.runReconciliationCycle({ graceSeconds: 15, itemIds: [itemId] }),
    ]);

    const totalExpired =
      (jobA.status === "EXPIRED_AND_RELEASED" ? 1 : 0) +
      (jobB.status === "EXPIRED_AND_RELEASED" ? 1 : 0) +
      recRes.expiredCount;
    assert.strictEqual(totalExpired, 1, "Exact-once expiry across concurrent workers & reconciler");

    // 5b. Concurrent settlement vs expiry vs cancellation race + DB failure rollback verification
    const flow2 = await createFullPendingFlow({ userId: u2, itemId, quantity: 1 });
    const [settleOut, cancelOut, expOut] = await Promise.all([
      PaymentService.handlePaymentSuccess(flow2.intent.payment_intent_id),
      OrderRepository.cancelOrderAndReservation({ orderId: flow2.order.id, userId: u2 }),
      InventoryReservationRepository.expireReservationAndOrder({
        reservationId: flow2.resv.reservation_id,
        flashSaleItemId: itemId,
        quantity: 1,
      }),
    ]);

    const winnerCount =
      (settleOut.settled ? 1 : 0) + (cancelOut.cancelled ? 1 : 0) + (expOut.expired ? 1 : 0);
    assert.strictEqual(winnerCount, 1, "Exactly one of settle / cancel / expire may win pending reservation");

    // Explicit DB rollback test: forced failure midway leaves zero corrupted state
    const snapshotBefore = (
      await pool.query(`SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])
    ).rows[0];

    await assert.rejects(() =>
      withTransaction(async (client) => {
        await client.query(`UPDATE flash_sale_items SET sold_quantity = sold_quantity + 999 WHERE id = $1`, [itemId]);
        throw new Error("INJECTED_DB_FAILURE");
      })
    );

    const snapshotAfter = (
      await pool.query(`SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])
    ).rows[0];
    assert.deepStrictEqual(snapshotAfter, snapshotBefore, "Failed TX must roll back cleanly");
  });
});
