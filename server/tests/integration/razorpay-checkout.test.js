import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import config from "../../src/configs/env.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { RazorpayPaymentGatewayAdapter } from "../../src/adapters/payment-gateway.adapter.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { InventoryReservationRepository } from "../../src/repositories/inventory-reservation.repository.js";
import { OrderService } from "../../src/services/order.service.js";
import { PaymentService } from "../../src/services/payment.service.js";
import { closeAllQueues } from "../../src/queues/index.js";
import { cancelReservationExpiryJob } from "../../src/queues/reservation-expiry.queue.js";

function createFakeRazorpayState({ autoCapture = true, refundMode = "pending" } = {}) {
  let seq = 0;
  const orders = new Map();
  const payments = new Map();
  const refunds = new Map();
  let nextRefundOutcome = refundMode;
  let forceTimeoutOnRefund = false;
  let forceFailureOnRefund = false;
  let refundCallCount = 0;

  const keyId = "rzp_test_sim_key";
  const keySecret = "rzp_sim_secret_999";
  const webhookSecret = "rzp_sim_whsec_888";

  const adapter = new RazorpayPaymentGatewayAdapter({
    mode: "test",
    keyId,
    keySecret,
    webhookSecret,
    autoCapture,
    fetchImpl: async (url, init) => {
      const parsedBody = init?.body ? JSON.parse(init.body) : {};
      const path = new URL(url).pathname.replace(/^\/v1/, "");

      if (init.method === "POST" && path === "/orders") {
        seq += 1;
        const orderId = `order_sim_${seq}_${crypto.randomUUID().slice(0, 6)}`;
        const orderObj = {
          id: orderId,
          entity: "order",
          amount: parsedBody.amount,
          currency: parsedBody.currency,
          receipt: parsedBody.receipt,
          status: "created",
        };
        orders.set(orderId, orderObj);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(orderObj);
          },
        };
      }

      if (init.method === "GET" && /^\/payments\/[^/]+$/.test(path)) {
        const payId = decodeURIComponent(path.split("/")[2]);
        const paymentObj = payments.get(payId);
        if (!paymentObj) {
          return {
            ok: false,
            status: 404,
            async text() {
              return JSON.stringify({ error: { description: "Payment not found" } });
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(paymentObj);
          },
        };
      }

      if (init.method === "POST" && /^\/payments\/[^/]+\/capture$/.test(path)) {
        const payId = decodeURIComponent(path.split("/")[2]);
        const paymentObj = payments.get(payId);
        if (!paymentObj) {
          return { ok: false, status: 404, async text() { return "{}"; } };
        }
        paymentObj.status = "captured";
        paymentObj.captured = true;
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(paymentObj);
          },
        };
      }

      if (init.method === "POST" && /^\/payments\/[^/]+\/refund$/.test(path)) {
        refundCallCount += 1;
        if (forceTimeoutOnRefund) {
          const e = new Error("Razorpay refund HTTP timeout");
          e.name = "TimeoutError";
          throw e;
        }
        if (forceFailureOnRefund) {
          return {
            ok: false,
            status: 502,
            async text() {
              return JSON.stringify({ error: { description: "Gateway temporary error" } });
            },
          };
        }

        const payId = decodeURIComponent(path.split("/")[2]);
        seq += 1;
        const rfndId = `rfnd_sim_${seq}_${crypto.randomUUID().slice(0, 6)}`;
        const refundObj = {
          id: rfndId,
          entity: "refund",
          payment_id: payId,
          amount: parsedBody.amount,
          currency: "INR",
          status: nextRefundOutcome,
        };
        refunds.set(rfndId, refundObj);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(refundObj);
          },
        };
      }

      if (init.method === "GET" && /^\/payments\/[^/]+\/refunds$/.test(path)) {
        const payId = decodeURIComponent(path.split("/")[2]);
        const items = Array.from(refunds.values()).filter((r) => r.payment_id === payId);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ entity: "collection", count: items.length, items });
          },
        };
      }

      if (init.method === "GET" && path.startsWith("/refunds/")) {
        const rfndId = decodeURIComponent(path.split("/")[2]);
        const r = refunds.get(rfndId);
        if (!r) return { ok: false, status: 404, async text() { return "{}"; } };
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(r);
          },
        };
      }

      return { ok: false, status: 404, async text() { return "{}"; } };
    },
  });

  function registerSimulatedPayment(payObj) {
    payments.set(payObj.id, payObj);
  }

  function signCheckout({ orderId, paymentId }) {
    return crypto.createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest("hex");
  }

  function signWebhook(rawString) {
    return crypto.createHmac("sha256", webhookSecret).update(rawString).digest("hex");
  }

  return {
    adapter,
    orders,
    payments,
    refunds,
    registerSimulatedPayment,
    signCheckout,
    signWebhook,
    setRefundMode: (mode) => {
      nextRefundOutcome = mode;
    },
    setForceTimeoutOnRefund: (flag) => {
      forceTimeoutOnRefund = flag;
    },
    setForceFailureOnRefund: (flag) => {
      forceFailureOnRefund = flag;
    },
    getRefundCallCount: () => refundCallCount,
  };
}

test("Step 70 Integration — Razorpay Standard Checkout, Webhooks, Late-Payment Refunds & Live API", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];
  const createdSaleIds = [];
  const createdProductIds = [];
  const createdItemIds = [];
  const createdOrderIds = [];
  const createdReservationIds = [];
  const createdEventIds = [];

  const sim = createFakeRazorpayState({ autoCapture: true, refundMode: "pending" });

  async function seedUser(label) {
    const id = crypto.randomUUID();
    const email = `step70_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@flashcart.com`;
    createdUserIds.push(id);
    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, $2, $3, 'dummy_hash', 'customer', 'active', CURRENT_TIMESTAMP)`,
      [id, `Step70 ${label}`, email]
    );
    const sess = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Step70', 'rzp-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [id]
    );
    const token = jwt.sign(
      { user_id: id, session_id: sess.rows[0].id, email, role: "customer" },
      config.JWT_SECRET,
      { expiresIn: "15m" }
    );
    return { userId: id, token };
  }

  async function seedSaleItem({ allocatedQuantity = 10, price = 499.0, currency = "INR" } = {}) {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const prodRes = await pool.query(
      `INSERT INTO products (name, description, price, currency, sku, status)
       VALUES ($1, 'Step70 Razorpay Product', 1000.00, $2, $3, 'active') RETURNING id`,
      [`RZP Product ${suffix}`, currency, `SKU-S70-${suffix}`]
    );
    const productId = prodRes.rows[0].id;
    createdProductIds.push(productId);

    const saleRes = await pool.query(
      `INSERT INTO flash_sales (title, description, start_time, end_time, status)
       VALUES ($1, 'Step70 Sale', CURRENT_TIMESTAMP - INTERVAL '5 minutes', CURRENT_TIMESTAMP + INTERVAL '1 hour', 'active')
       RETURNING id`,
      [`Step70 Sale ${suffix}`]
    );
    const saleId = saleRes.rows[0].id;
    createdSaleIds.push(saleId);

    const itemRes = await pool.query(
      `INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES ($1, $2, $3, $4, 0, 0, 5, 'active') RETURNING id`,
      [saleId, productId, price, allocatedQuantity]
    );
    const itemId = itemRes.rows[0].id;
    createdItemIds.push(itemId);

    await InventoryReservationService.warmStock(itemId, allocatedQuantity);
    return { saleId, itemId, productId };
  }

  async function reserveAndCheckout({ userId, itemId }) {
    const resv = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(resv.reservation_id);

    const order = await OrderService.createOrderFromReservation({
      userId,
      reservationId: resv.reservation_id,
    });
    createdOrderIds.push(order.id);
    return { resv, order };
  }

  t.before(async () => {
    app.locals.paymentGateway = sim.adapter;
    app.locals.razorpayGateway = sim.adapter;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    delete app.locals.paymentGateway;
    delete app.locals.razorpayGateway;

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
      if (keys.length > 0) await redisClient.del(...keys).catch(() => {});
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

  await t.test("1-7: Provider order creation, public Key ID exposure, checkout signature pass/fail, mismatch rejections, and captured settlement", async () => {
    const { userId, token } = await seedUser("checkout");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, price: 499.0 });
    const { order } = await reserveAndCheckout({ userId, itemId });

    // Create provider intent via API
    const createRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    assert.strictEqual(createRes.status, 201);
    const intent = (await createRes.json()).data.payment_intent;

    assert.strictEqual(intent.provider, "razorpay");
    assert.ok(intent.provider_order_id.startsWith("order_sim_"));
    assert.strictEqual(intent.amount_subunits, 49900);
    assert.strictEqual(intent.currency, "INR");
    assert.strictEqual(intent.key_id, "rzp_test_sim_key");
    assert.strictEqual(JSON.stringify(intent).includes("rzp_sim_secret_999"), false);

    // Prepare fake captured payment in provider
    const payId = `pay_sim_${crypto.randomUUID().slice(0, 8)}`;
    sim.registerSimulatedPayment({
      id: payId,
      order_id: intent.provider_order_id,
      amount: 49900,
      currency: "INR",
      status: "captured",
      captured: true,
    });

    // Reject invalid checkout signature
    const badSigRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        razorpay_order_id: intent.provider_order_id,
        razorpay_payment_id: payId,
        razorpay_signature: "invalid_checkout_sig",
      }),
    });
    assert.strictEqual(badSigRes.status, 401);
    assert.strictEqual((await badSigRes.json()).error.code, "INVALID_PAYMENT_SIGNATURE");

    // Reject unrelated provider_order_id
    const wrongOrderRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        razorpay_order_id: "order_unrelated_999",
        razorpay_payment_id: payId,
        razorpay_signature: sim.signCheckout({ orderId: "order_unrelated_999", paymentId: payId }),
      }),
    });
    assert.strictEqual(wrongOrderRes.status, 400);
    assert.strictEqual((await wrongOrderRes.json()).error.code, "PROVIDER_ORDER_MISMATCH");

    // Reject wrong fetched payment amount or currency cleanly
    sim.registerSimulatedPayment({
      id: "pay_wrong_amt",
      order_id: intent.provider_order_id,
      amount: 100,
      currency: "INR",
      status: "captured",
    });
    const wrongAmtRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        razorpay_order_id: intent.provider_order_id,
        razorpay_payment_id: "pay_wrong_amt",
        razorpay_signature: sim.signCheckout({ orderId: intent.provider_order_id, paymentId: "pay_wrong_amt" }),
      }),
    });
    assert.strictEqual(wrongAmtRes.status, 400);
    assert.strictEqual((await wrongAmtRes.json()).error.code, "PAYMENT_AMOUNT_MISMATCH");

    // Valid checkout signature & captured payment -> confirms order & sold inventory
    const goodRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        razorpay_order_id: intent.provider_order_id,
        razorpay_payment_id: payId,
        razorpay_signature: sim.signCheckout({ orderId: intent.provider_order_id, paymentId: payId }),
      }),
    });
    assert.strictEqual(goodRes.status, 200);
    const goodBody = await goodRes.json();
    assert.strictEqual(goodBody.data.verified, true);
    assert.strictEqual(goodBody.data.settled, true);
    assert.strictEqual(goodBody.data.order.status, "paid");
    assert.strictEqual(goodBody.data.order.provider_payment_id, payId);
  });

  await t.test("8-14: Webhooks — authorized vs captured distinction, raw signature check, duplicates, and out-of-order safety", async () => {
    const { userId, token } = await seedUser("webhooks");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, price: 799.0 });
    const { order } = await reserveAndCheckout({ userId, itemId });

    const intentRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    const intent = (await intentRes.json()).data.payment_intent;
    const payId = `pay_wh_${crypto.randomUUID().slice(0, 8)}`;

    // 1. payment.authorized keeps order pending_payment (NEVER paid!) & intent processing
    const evtAuthId = `evt_auth_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(evtAuthId);
    const authPayload = JSON.stringify({
      event: "payment.authorized",
      created_at: 1796200100,
      payload: {
        payment: {
          entity: {
            id: payId,
            order_id: intent.provider_order_id,
            amount: 79900,
            currency: "INR",
            status: "authorized",
          },
        },
      },
    });
    const authRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(authPayload),
        "X-Razorpay-Event-Id": evtAuthId,
      },
      body: authPayload,
    });
    assert.strictEqual(authRes.status, 200);

    const orderMid = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id])).rows[0];
    const intentMid = (await pool.query(`SELECT status, provider_status FROM payment_intents WHERE id = $1`, [intent.payment_intent_id])).rows[0];
    assert.strictEqual(orderMid.status, "pending_payment");
    assert.strictEqual(intentMid.status, "processing");
    assert.strictEqual(intentMid.provider_status, "authorized");

    // 2. payment.captured settles order to 'paid'
    const evtCapId = `evt_cap_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(evtCapId);
    const capPayload = JSON.stringify({
      event: "payment.captured",
      created_at: 1796200200,
      payload: {
        payment: {
          entity: {
            id: payId,
            order_id: intent.provider_order_id,
            amount: 79900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const capRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(capPayload),
        "X-Razorpay-Event-Id": evtCapId,
      },
      body: capPayload,
    });
    assert.strictEqual(capRes.status, 200);
    assert.strictEqual((await capRes.json()).settlement.settled, true);

    // 3. Duplicate X-Razorpay-Event-Id -> duplicate_skipped
    const dupRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(capPayload),
        "X-Razorpay-Event-Id": evtCapId,
      },
      body: capPayload,
    });
    assert.strictEqual(dupRes.status, 200);
    assert.strictEqual((await dupRes.json()).status, "duplicate_skipped");

    // 4. Out-of-order delayed payment.failed cannot overwrite paid/succeeded state
    const evtFailId = `evt_ooo_fail_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(evtFailId);
    const failPayload = JSON.stringify({
      event: "payment.failed",
      created_at: 1796200300,
      payload: {
        payment: {
          entity: {
            id: payId,
            order_id: intent.provider_order_id,
            amount: 79900,
            currency: "INR",
            status: "failed",
          },
        },
      },
    });
    const failRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(failPayload),
        "X-Razorpay-Event-Id": evtFailId,
      },
      body: failPayload,
    });
    assert.strictEqual(failRes.status, 200);
    const orderFinal = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id])).rows[0];
    assert.strictEqual(orderFinal.status, "paid");
  });

  await t.test("15-19: Reservation expiry during payment -> late-payment Razorpay refund (pending -> duplicate safe -> refund.processed webhook), plus provider timeout recovery", async () => {
    const { userId, token } = await seedUser("late_rzp");
    const { itemId } = await seedSaleItem({ allocatedQuantity: 5, price: 349.0 });
    const { resv, order } = await reserveAndCheckout({ userId, itemId });

    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId,
      gatewayAdapter: sim.adapter,
    });

    // Order expires while customer is in checkout modal
    const expOut = await InventoryReservationRepository.expireReservationAndOrder({
      reservationId: resv.reservation_id,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    assert.strictEqual(expOut.expired, true);

    const latePayId = `pay_late_${crypto.randomUUID().slice(0, 8)}`;
    sim.registerSimulatedPayment({
      id: latePayId,
      order_id: intent.provider_order_id,
      amount: 34900,
      currency: "INR",
      status: "captured",
      captured: true,
    });

    // Simulate timeout on initial refund attempt -> records pending refund audit cleanly
    sim.setForceTimeoutOnRefund(true);
    const timeoutEvt = `evt_late_tmo_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(timeoutEvt);
    const lateCapPayload = JSON.stringify({
      event: "payment.captured",
      created_at: 1796200400,
      payload: {
        payment: {
          entity: {
            id: latePayId,
            order_id: intent.provider_order_id,
            amount: 34900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const tmoRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(lateCapPayload),
        "X-Razorpay-Event-Id": timeoutEvt,
      },
      body: lateCapPayload,
    });
    assert.strictEqual(tmoRes.status, 504);

    // Provider recovers -> customer completes checkout verify or retry delivers pending refund
    sim.setForceTimeoutOnRefund(false);
    sim.setRefundMode("pending");

    const retryEvt = `evt_late_cap2_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(retryEvt);
    const verifyRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        razorpay_order_id: intent.provider_order_id,
        razorpay_payment_id: latePayId,
        razorpay_signature: sim.signCheckout({ orderId: intent.provider_order_id, paymentId: latePayId }),
      }),
    });
    assert.strictEqual(verifyRes.status, 200);
    const verifyBody = await verifyRes.json();
    assert.strictEqual(verifyBody.data.settled, false);
    assert.strictEqual(verifyBody.data.refundPending, true);
    assert.strictEqual(verifyBody.data.order.status, "expired");
    assert.strictEqual(verifyBody.data.order.refund_status, "pending");

    // Now send Razorpay refund.processed webhook -> transitions pending -> succeeded, order -> refunded
    const refId = verifyBody.data.order.refund_id;
    const evtRefProc = `evt_refproc_${crypto.randomUUID().slice(0, 8)}`;
    createdEventIds.push(evtRefProc);
    const refProcPayload = JSON.stringify({
      event: "refund.processed",
      created_at: 1796200500,
      payload: {
        refund: {
          entity: {
            id: refId,
            payment_id: latePayId,
            amount: 34900,
            currency: "INR",
            status: "processed",
          },
        },
      },
    });
    const refRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": sim.signWebhook(refProcPayload),
        "X-Razorpay-Event-Id": evtRefProc,
      },
      body: refProcPayload,
    });
    assert.strictEqual(refRes.status, 200);

    const orderAfterRef = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id])).rows[0];
    const itemAfterRef = (await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(orderAfterRef.status, "refunded");
    assert.strictEqual(itemAfterRef.reserved_quantity, 0);
    assert.strictEqual(itemAfterRef.sold_quantity, 0);

    // Verify duplicate refund guard & manual-capture 'authorized' non-settlement & 502 API failure safety
    const { userId: uManual, token: tokManual } = await seedUser("manual_cap");
    const manualFlow = await reserveAndCheckout({ userId: uManual, itemId });
    const manualSim = createFakeRazorpayState({ autoCapture: false, refundMode: "pending" });
    app.locals.paymentGateway = manualSim.adapter;
    app.locals.razorpayGateway = manualSim.adapter;

    const mIntentRes = await fetch(`${baseUrl}/api/v1/payments/orders/${manualFlow.order.id}/payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokManual}` },
      body: JSON.stringify({}),
    });
    const mIntent = (await mIntentRes.json()).data.payment_intent;
    const mPayId = `pay_manual_${crypto.randomUUID().slice(0, 8)}`;
    manualSim.registerSimulatedPayment({
      id: mPayId,
      order_id: mIntent.provider_order_id,
      amount: 34900,
      currency: "INR",
      status: "authorized",
      captured: false,
    });

    const authOnlyVerify = await fetch(`${baseUrl}/api/v1/payments/orders/${manualFlow.order.id}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokManual}` },
      body: JSON.stringify({
        razorpay_order_id: mIntent.provider_order_id,
        razorpay_payment_id: mPayId,
        razorpay_signature: manualSim.signCheckout({ orderId: mIntent.provider_order_id, paymentId: mPayId }),
      }),
    });
    assert.strictEqual(authOnlyVerify.status, 200);
    const authOnlyBody = await authOnlyVerify.json();
    assert.strictEqual(authOnlyBody.data.authorized, true);
    assert.strictEqual(authOnlyBody.data.settled, false);
    assert.strictEqual(authOnlyBody.data.order.status, "pending_payment");

    // Duplicate refund call protection + provider 502 error handling on late refund
    const { userId: uDupRef } = await seedUser("dup_ref");
    const dupRefFlow = await reserveAndCheckout({ userId: uDupRef, itemId });
    const dupIntent = await PaymentService.createPaymentIntentForOrder({
      orderId: dupRefFlow.order.id,
      userId: uDupRef,
      gatewayAdapter: sim.adapter,
    });
    await InventoryReservationRepository.expireReservationAndOrder({
      reservationId: dupRefFlow.resv.reservation_id,
      flashSaleItemId: itemId,
      quantity: 1,
    });

    const dupPayId = `pay_dupref_${crypto.randomUUID().slice(0, 8)}`;
    sim.setForceFailureOnRefund(true);
    await assert.rejects(
      () =>
        PaymentService.handlePaymentSuccess(dupIntent.payment_intent_id, {
          providerPaymentId: dupPayId,
          providerStatus: "captured",
          gatewayAdapter: sim.adapter,
        }),
      (err) => err.code === "PAYMENT_PROVIDER_ERROR"
    );

    sim.setForceFailureOnRefund(false);
    sim.setRefundMode("pending");
    const beforeCalls = sim.getRefundCallCount();
    const firstPending = await PaymentService.handlePaymentSuccess(dupIntent.payment_intent_id, {
      providerPaymentId: dupPayId,
      providerStatus: "captured",
      gatewayAdapter: sim.adapter,
    });
    assert.strictEqual(firstPending.refundPending, true);
    assert.strictEqual(sim.getRefundCallCount(), beforeCalls + 1);

    const dupGuardRes = await PaymentService.handlePaymentSuccess(dupIntent.payment_intent_id, {
      providerPaymentId: dupPayId,
      providerStatus: "captured",
      gatewayAdapter: sim.adapter,
    });
    assert.strictEqual(dupGuardRes.alreadyInitiated, true);
    assert.strictEqual(sim.getRefundCallCount(), beforeCalls + 1, "Duplicate refund call must not re-hit provider API");

    app.locals.paymentGateway = sim.adapter;
    app.locals.razorpayGateway = sim.adapter;
  });

  await t.test(
    "Live Razorpay Test Mode Order Creation (runs when RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET are supplied)",
    {
      skip: !(process.env.RAZORPAY_KEY_ID?.startsWith("rzp_test_") && process.env.RAZORPAY_KEY_SECRET),
    },
    async () => {
      const liveTestAdapter = new RazorpayPaymentGatewayAdapter({
        mode: "test",
        keyId: process.env.RAZORPAY_KEY_ID,
        keySecret: process.env.RAZORPAY_KEY_SECRET,
      });
      const result = await liveTestAdapter.createPaymentIntent({
        amount: "299.00",
        currency: "INR",
        orderId: `ord_live_test_${Date.now()}`,
        userId: "usr_live_test",
      });

      assert.strictEqual(result.provider, "razorpay");
      assert.ok(result.providerOrderId.startsWith("order_"));
      assert.strictEqual(result.amountSubunits, 29900);
      assert.strictEqual(result.currency, "INR");
      assert.strictEqual(result.providerStatus, "created");
      console.log(`[Live Razorpay Test Order Evidence] id=${result.providerOrderId} amount_paise=${result.amountSubunits} currency=${result.currency} status=${result.providerStatus}`);
    }
  );
});
