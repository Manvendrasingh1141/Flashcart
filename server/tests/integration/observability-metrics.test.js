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
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { OutboxPublisherWorker } from "../../src/workers/outbox-publisher.worker.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import { removeDomainEventJob, closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

test("Prometheus Metrics & W3C Trace Instrumentation (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  let testUserId;
  let testToken;
  let testProductId;
  let testSaleId;
  let testItemId;
  const createdAggregateIds = [];
  const createdEventIds = [];
  const createdWebhookIds = [];

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Metrics Shopper', 'metrics_u_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId = userRes.rows[0].id;
    const sessRes = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Test', 'node-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [testUserId]
    );
    testToken = jwt.sign(
      { user_id: testUserId, session_id: sessRes.rows[0].id, email: "metrics@flashcart.com" },
      config.JWT_SECRET,
      { expiresIn: "10m" }
    );

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Metrics Monitor', 'Observability Test Item', 799.00, 'SKU-OBS-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Metrics Flash Sale',
        'Testing metrics & tracing',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    const itemRes = await pool.query(
      `
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 449.00, 10, 0, 0, 2, 'active'
      )
      RETURNING id;
      `,
      [testSaleId, testProductId]
    );
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const metaKey = InventoryReservationService.getItemMetaKey(testItemId);
    const claimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
    await redisClient.del(stockKey, metaKey, claimKey);

    const idempKeys = await redisClient.keys(`flashcart:idempotency:${testUserId}:*`);
    if (idempKeys.length > 0) {
      await redisClient.del(...idempKeys);
    }

    for (const evtId of createdEventIds) {
      await removeDomainEventJob(evtId).catch(() => {});
    }

    if (createdWebhookIds.length > 0) {
      await pool.query(
        `DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`,
        [createdWebhookIds]
      );
    }
    if (createdAggregateIds.length > 0) {
      await pool.query(
        `DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[])`,
        [createdAggregateIds]
      );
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
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = $1`, [testUserId]);
      await pool.query(`DELETE FROM users.users WHERE id = $1`, [testUserId]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeDomainEventsQueue();
    await closeReservationExpiryQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should propagate W3C traceparent and normalize 404 route labels", async () => {
    const incomingTraceId = crypto.randomBytes(16).toString("hex");
    const parentSpanId = crypto.randomBytes(8).toString("hex");
    const incomingTraceparent = `00-${incomingTraceId}-${parentSpanId}-01`;

    const res = await fetch(`${baseUrl}/api/v1/unknown-random-probe-12345`, {
      headers: {
        traceparent: incomingTraceparent,
      },
    });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.headers.get("x-request-id"), incomingTraceId);

    const outTraceparent = res.headers.get("traceparent");
    assert.ok(outTraceparent);
    assert.ok(outTraceparent.startsWith(`00-${incomingTraceId}-`));
    assert.notStrictEqual(outTraceparent, incomingTraceparent);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /flashcart_http_requests_total\{[^}]*route="__not_found__"[^}]*status_code="404"/);
  });

  await t.test("should record reservation, checkout, webhook, and outbox metrics into /metrics", async () => {
    // 1. Reserve 1 unit
    const resv = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });

    // 2. Idempotent HTTP checkout
    const checkoutRes = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${testToken}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        reservation_id: resv.reservation_id,
      }),
    });
    assert.strictEqual(checkoutRes.status, 201);
    const checkoutBody = await checkoutRes.json();
    const order = checkoutBody.data.order;
    createdAggregateIds.push(order.id);

    // 3. Payment intent
    const intentRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${testToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.strictEqual(intentRes.status, 201);
    const intentBody = await intentRes.json();
    const paymentIntentId = intentBody.data.payment_intent.payment_intent_id;

    // 4. Signed payment_intent.succeeded webhook
    const webhookId = `evt_obs_${crypto.randomUUID()}`;
    createdWebhookIds.push(webhookId);
    const payloadStr = JSON.stringify({
      id: webhookId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: paymentIntentId,
        amount: "449.00",
        currency: "INR",
      },
    });
    const sig = defaultPaymentGateway.generateTestSignature(payloadStr);

    const whRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": sig,
      },
      body: payloadStr,
    });
    assert.strictEqual(whRes.status, 200);

    // 5. Outbox relay
    const events = await OutboxRepository.getEventsByAggregate("order", order.id);
    assert.strictEqual(events.length, 1);
    createdEventIds.push(events[0].id);

    const publisher = new OutboxPublisherWorker();
    const relaySummary = await publisher.runRelayBatch({ aggregateIds: [order.id] });
    assert.strictEqual(relaySummary.publishedCount, 1);

    // 6. Scrape /metrics and assert domain & HTTP metrics
    const scrapeRes = await fetch(`${baseUrl}/metrics`);
    assert.strictEqual(scrapeRes.status, 200);
    const body = await scrapeRes.text();

    assert.match(body, /flashcart_http_request_duration_seconds_bucket/);
    assert.match(body, /flashcart_inventory_reservations_total\{[^}]*outcome="reserved"/);
    assert.match(body, /flashcart_orders_transitions_total\{[^}]*status="created"/);
    assert.match(body, /flashcart_orders_transitions_total\{[^}]*status="paid"/);
    assert.match(body, /flashcart_payment_webhooks_total\{[^}]*event_type="payment_intent\.succeeded"[^}]*outcome="processed"/);
    assert.match(body, /flashcart_outbox_events_total\{[^}]*outcome="published"/);
    assert.match(body, /flashcart_outbox_pending_events/);
  });
});
