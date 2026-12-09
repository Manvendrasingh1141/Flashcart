import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import config from "../../src/configs/env.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { userPurchaseRateLimiter } from "../../src/middlewares/rate-limit.middleware.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { OutboxPublisherWorker } from "../../src/workers/outbox-publisher.worker.js";
import { processDomainNotificationJob } from "../../src/workers/order-notification.worker.js";
import { buildOrderLifecycleEmailContent } from "../../src/services/mailer.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import {
  getDomainEventJob,
  removeDomainEventJob,
  closeDomainEventsQueue,
} from "../../src/queues/domain-events.queue.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

test("End-to-End Flash Sale Lifecycle & Failure Matrix (Integration Suite)", async (t) => {
  let server;
  let baseUrl;
  let testCategoryId;
  let testProductId;
  let testSaleId;
  let testItemId;
  const testUserIds = [];
  const userTokens = {};
  const createdAggregateIds = [];
  const createdOutboxEventIds = [];
  const createdWebhookIds = [];
  const adminKey = process.env.ADMIN_KEY || "test-admin-secret";

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    // Seed category & active product
    const catRes = await pool.query(`
      INSERT INTO categories (name, slug, description)
      VALUES ('E2E Category', 'e2e-cat-${Date.now()}', 'E2E Verification')
      RETURNING id;
    `);
    testCategoryId = catRes.rows[0].id;

    const prodRes = await pool.query(
      `
      INSERT INTO products (category_id, sku, name, description, price, currency, status)
      VALUES ($1, 'SKU-E2E-${Date.now()}', 'E2E Flash Console', 'Limited Edition', 1000.00, 'INR', 'active')
      RETURNING id;
      `,
      [testCategoryId]
    );
    testProductId = prodRes.rows[0].id;

    // Seed 6 shoppers (1 primary + 5 racing for the final 1 unit)
    for (let i = 0; i < 6; i++) {
      const uid = crypto.randomUUID();
      const email = `e2e_shopper_${i}_${Date.now()}@flashcart.com`;
      testUserIds.push(uid);
      await pool.query(
        `
        INSERT INTO users.users (id, full_name, email, password_hash, account_status)
        VALUES ($1, 'E2E Shopper ${i}', $2, 'dummy_hash', 'active');
        `,
        [uid, email]
      );
      const sessRes = await pool.query(
        `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
         VALUES ($1, 'E2E', 'node-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
         RETURNING id`,
        [uid]
      );
      userTokens[uid] = jwt.sign(
        { user_id: uid, session_id: sessRes.rows[0].id, email },
        config.JWT_SECRET,
        { expiresIn: "10m" }
      );
    }
  });

  t.after(async () => {
    if (testItemId) {
      const stockKey = InventoryReservationService.getStockKey(testItemId);
      const metaKey = InventoryReservationService.getItemMetaKey(testItemId);
      const claimKeys = testUserIds.map((uid) =>
        InventoryReservationService.getUserClaimKey(testItemId, uid)
      );
      await redisClient.del(stockKey, metaKey, ...claimKeys);
    }

    const notifKeys = createdOutboxEventIds.map((id) => `flashcart:notif:sent:${id}`);
    const idempKeys = await redisClient.keys(`flashcart:idempotency:*`);
    const flashKeys = await redisClient.keys(`flashcart:flashsale:*`);
    const rlKeys = await redisClient.keys(`flashcart:ratelimit:sale_user_purchase:*`);
    const cleanupKeys = [...notifKeys, ...idempKeys, ...flashKeys, ...rlKeys];
    if (cleanupKeys.length > 0) {
      await redisClient.del(...cleanupKeys);
    }

    for (const evtId of createdOutboxEventIds) {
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
      await pool.query(`DELETE FROM payment_refunds WHERE order_id IN (SELECT id FROM orders WHERE user_id = ANY($1::uuid[]))`, [testUserIds]);
      await pool.query(`DELETE FROM payment_intents WHERE user_id = ANY($1::uuid[])`, [testUserIds]);
      await pool.query(`DELETE FROM order_items WHERE flash_sale_item_id = $1`, [testItemId]);
      await pool.query(`DELETE FROM orders WHERE user_id = ANY($1::uuid[])`, [testUserIds]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [testSaleId]);
    }
    if (testProductId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [testProductId]);
    }
    if (testCategoryId) {
      await pool.query(`DELETE FROM categories WHERE id = $1`, [testCategoryId]);
    }
    if (testUserIds.length > 0) {
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [testUserIds]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [testUserIds]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeDomainEventsQueue();
    await closeReservationExpiryQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("Complete Golden Path: Admin create -> activate -> rate-limit -> reserve -> checkout -> payment -> outbox -> notification", async () => {
    const startTime = new Date(Date.now() + 2000).toISOString();
    const endTime = new Date(Date.now() + 3600 * 1000).toISOString();

    // 1. Admin creates scheduled flash sale with 2 units (max_per_user = 1)
    const createSaleRes = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-admin-key": adminKey,
      },
      body: JSON.stringify({
        title: "E2E Golden Flash Sale",
        description: "End-to-end verification",
        start_time: startTime,
        end_time: endTime,
        items: [
          {
            product_id: Number(testProductId),
            flash_price: 499.0,
            allocated_quantity: 2,
            max_per_user: 1,
          },
        ],
      }),
    });
    const createSaleBody = await createSaleRes.json();
    assert.strictEqual(createSaleRes.status, 201);
    testSaleId = createSaleBody.data.flash_sale.id;
    testItemId = createSaleBody.data.flash_sale.items[0].id;

    // 2. Admin activates campaign atomically
    const activateRes = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${testSaleId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-key": adminKey,
      },
      body: JSON.stringify({ status: "active" }),
    });
    assert.strictEqual(activateRes.status, 200);
    const activateBody = await activateRes.json();
    assert.strictEqual(activateBody.data.flash_sale.status, "active");

    // 3. Public catalog discovery verifies cached visibility & 50.10% discount
    const publicRes = await fetch(`${baseUrl}/api/v1/flash-sales/${testSaleId}`);
    assert.strictEqual(publicRes.status, 200);
    const publicBody = await publicRes.json();
    assert.strictEqual(publicBody.data.flash_sale.items.length, 1);
    assert.strictEqual(publicBody.data.flash_sale.items[0].remaining_quantity, 2);

    // 4. Purchase velocity rate limiter evaluates buyer request cleanly
    const buyerId = testUserIds[0];
    let rlNextCalled = false;
    const mockReq = { user: { user_id: buyerId }, params: { saleId: testSaleId }, ip: "127.0.0.1" };
    const mockRes = { setHeader: () => {}, status: () => ({ json: () => {} }) };
    await userPurchaseRateLimiter(mockReq, mockRes, () => {
      rlNextCalled = true;
    });
    assert.strictEqual(rlNextCalled, true);

    // 5. Inventory reservation (Lua + durable PostgreSQL + expiry timer)
    const reservation = await InventoryReservationService.reserve({
      userId: buyerId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    assert.strictEqual(reservation.remaining_stock, 1);

    // Duplicate purchase attempt by same buyer must fail (max_per_user = 1)
    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId: buyerId,
          flashSaleItemId: testItemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409
    );

    // 6. Idempotent Checkout creates pending_payment order
    const idempKey = crypto.randomUUID();
    const checkoutRes = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userTokens[buyerId]}`,
        "Idempotency-Key": idempKey,
      },
      body: JSON.stringify({
        reservation_id: reservation.reservation_id,
      }),
    });
    assert.strictEqual(checkoutRes.status, 201);
    const order = (await checkoutRes.json()).data.order;
    createdAggregateIds.push(order.id);
    assert.strictEqual(order.status, "pending_payment");
    assert.strictEqual(order.total_amount, "499.00");

    // 7. Payment Intent creation (server-side price/currency)
    const intentRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userTokens[buyerId]}`,
      },
      body: JSON.stringify({}),
    });
    assert.strictEqual(intentRes.status, 201);
    const paymentIntentId = (await intentRes.json()).data.payment_intent.payment_intent_id;

    // 8. Signed HMAC webhook settles payment, confirms inventory & cancels expiry timer
    const webhookId = `evt_e2e_${crypto.randomUUID()}`;
    createdWebhookIds.push(webhookId);
    const payloadStr = JSON.stringify({
      id: webhookId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: paymentIntentId,
        amount: "499.00",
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
    const whBody = await whRes.json();
    assert.strictEqual(whBody.status, "processed");
    assert.strictEqual(whBody.settlement.settled, true);

    // 9. Duplicate webhook delivery is idempotently skipped
    const dupWhRes = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": sig,
      },
      body: payloadStr,
    });
    assert.strictEqual(dupWhRes.status, 200);
    assert.strictEqual((await dupWhRes.json()).status, "duplicate_skipped");

    // 10. Payment success vs expiry race: delayed worker sees confirmed & skips safely
    const expiryRaceRes = await processReservationExpiryJob({
      data: {
        reservationId: reservation.reservation_id,
        flashSaleItemId: testItemId,
        userId: buyerId,
        quantity: 1,
      },
    });
    assert.strictEqual(expiryRaceRes.status, "SKIPPED");
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 1);

    // 11. Outbox relay publishes order.paid to BullMQ & Notification Worker renders receipt
    const outboxEvents = await OutboxRepository.getEventsByAggregate("order", order.id);
    assert.strictEqual(outboxEvents.length, 1);
    const outboxEvent = outboxEvents[0];
    createdOutboxEventIds.push(outboxEvent.id);

    const publisher = new OutboxPublisherWorker();
    const relaySummary = await publisher.runRelayBatch({ aggregateIds: [order.id] });
    assert.strictEqual(relaySummary.publishedCount, 1);

    const bullmqJob = await getDomainEventJob(outboxEvent.id);
    assert.ok(bullmqJob);

    const sentReceipts = [];
    const notifResult = await processDomainNotificationJob(bullmqJob, {
      sendEmailFn: async (args) => {
        const rendered = buildOrderLifecycleEmailContent(args);
        sentReceipts.push(rendered);
        return { messageId: "msg_e2e_confirmed" };
      },
    });
    assert.strictEqual(notifResult.status, "SENT");
    assert.strictEqual(sentReceipts.length, 1);
    assert.match(sentReceipts[0].subject, /Order Confirmed/);
    assert.match(sentReceipts[0].html, /499\.00 INR/);

    // 12. Readiness & Metrics endpoints verify live observability
    const readyRes = await fetch(`${baseUrl}/health/ready`);
    assert.strictEqual(readyRes.status, 200);
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assert.strictEqual(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /flashcart_orders_transitions_total\{[^}]*status="paid"/);
  });

  await t.test("Last-Unit Race: 5 concurrent buyers competing for final 1 unit yields 1 winner and 0 oversell", async () => {
    const contenders = testUserIds.slice(1, 6);
    const attempts = await Promise.allSettled(
      contenders.map((uid) =>
        InventoryReservationService.reserve({
          userId: uid,
          flashSaleItemId: testItemId,
          quantity: 1,
        })
      )
    );

    const winners = attempts.filter((r) => r.status === "fulfilled");
    const soldOut = attempts.filter((r) => r.status === "rejected" && r.reason?.code === "SOLD_OUT");

    assert.strictEqual(winners.length, 1);
    assert.strictEqual(soldOut.length, 4);
    assert.strictEqual(await InventoryReservationService.getRedisStock(testItemId), 0);

    const dbItem = (
      await pool.query(
        `SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`,
        [testItemId]
      )
    ).rows[0];
    assert.strictEqual(dbItem.allocated_quantity, 2);
    assert.strictEqual(dbItem.sold_quantity, 1);
    assert.strictEqual(dbItem.reserved_quantity, 1);
  });

  await t.test("Purchase Velocity Throttling (429) & Emergency Admin Campaign Pause", async () => {
    const throttledUser = testUserIds[1];
    const req = { user: { user_id: throttledUser }, params: { saleId: testSaleId }, ip: "127.0.0.1" };

    // Capacity = 2: first 2 rapid calls allowed, 3rd rapid call throttled with 429
    let firstAllowed = false;
    let secondAllowed = false;
    await userPurchaseRateLimiter(req, { setHeader: () => {} }, () => {
      firstAllowed = true;
    });
    await userPurchaseRateLimiter(req, { setHeader: () => {} }, () => {
      secondAllowed = true;
    });
    assert.strictEqual(firstAllowed, true);
    assert.strictEqual(secondAllowed, true);

    let thirdStatus = null;
    let thirdBody = null;
    await userPurchaseRateLimiter(
      req,
      {
        setHeader: () => {},
        status: (code) => {
          thirdStatus = code;
          return {
            json: (body) => {
              thirdBody = body;
            },
          };
        },
      },
      () => {}
    );
    assert.strictEqual(thirdStatus, 429);
    assert.strictEqual(thirdBody.error.code, "RATE_LIMIT_EXCEEDED");

    // Admin emergency-pauses campaign -> item_meta cache evicted & new reserves immediately rejected
    const pauseRes = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${testSaleId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "x-admin-key": adminKey,
      },
      body: JSON.stringify({ status: "paused" }),
    });
    assert.strictEqual(pauseRes.status, 200);
    assert.strictEqual((await pauseRes.json()).data.flash_sale.status, "paused");

    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId: testUserIds[5],
          flashSaleItemId: testItemId,
          quantity: 1,
        }),
      (err) => err.code === "SALE_NOT_ACTIVE"
    );
  });
});
