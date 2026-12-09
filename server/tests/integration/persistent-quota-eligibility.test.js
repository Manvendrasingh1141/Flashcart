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
import { PaymentService } from "../../src/services/payment.service.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { cancelReservationExpiryJob, closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";

test("Step 65 — Persistent max_per_user Quotas & Authoritative DB Window Eligibility", async (t) => {
  let server1;
  let server2;
  let url1;
  let url2;
  let categoryId;
  let productId;
  const createdUserIds = [];
  const createdSaleIds = [];
  const createdReservationIds = [];
  const createdOrderIds = [];
  const userTokens = {};

  async function seedUser(label) {
    const uid = crypto.randomUUID();
    const email = `step65_${label}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}@flashcart.com`;
    createdUserIds.push(uid);
    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, $2, $3, 'dummy_hash', 'customer', 'active', CURRENT_TIMESTAMP)`,
      [uid, `Step65 ${label}`, email]
    );
    const sessRes = await pool.query(
      `INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
       VALUES ($1, 'Step65', 'node-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
       RETURNING id`,
      [uid]
    );
    userTokens[uid] = jwt.sign(
      { user_id: uid, session_id: sessRes.rows[0].id, email },
      config.JWT_SECRET,
      { expiresIn: "15m" }
    );
    return uid;
  }

  async function createSaleWithItem({
    title,
    startOffsetSql = "-5 minutes",
    endOffsetSql = "+2 hours",
    status = "active",
    allocatedQuantity = 20,
    maxPerUser = 2,
  }) {
    const saleRes = await pool.query(
      `INSERT INTO flash_sales (title, description, start_time, end_time, status)
       VALUES ($1, 'Step 65 quota test', CURRENT_TIMESTAMP + $2::interval, CURRENT_TIMESTAMP + $3::interval, $4)
       RETURNING id`,
      [title, startOffsetSql, endOffsetSql, status]
    );
    const saleId = saleRes.rows[0].id;
    createdSaleIds.push(saleId);

    const itemRes = await pool.query(
      `INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status)
       VALUES ($1, $2, 499.00, $3, 0, 0, $4, 'active')
       RETURNING id`,
      [saleId, productId, allocatedQuantity, maxPerUser]
    );
    const itemId = itemRes.rows[0].id;
    await InventoryReservationService.warmStock(itemId, allocatedQuantity);
    return { saleId, itemId };
  }

  async function settleReservationAsPaid(userId, reservationId) {
    const order = await OrderService.createOrderFromReservation({
      userId,
      reservationId,
    });
    createdOrderIds.push(order.id);
    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId,
    });
    const settlement = await PaymentService.handlePaymentSuccess(intent.payment_intent_id, {
      expectedAmount: intent.amount,
      expectedCurrency: intent.currency,
    });
    assert.strictEqual(settlement.settled, true);
    return order;
  }

  t.before(async () => {
    server1 = http.createServer(app);
    server2 = http.createServer(app);
    await new Promise((resolve) => server1.listen(0, resolve));
    await new Promise((resolve) => server2.listen(0, resolve));
    url1 = `http://localhost:${server1.address().port}`;
    url2 = `http://localhost:${server2.address().port}`;

    const catRes = await pool.query(
      `INSERT INTO categories (name, slug, description, status)
       VALUES ('Step65 Audio', $1, 'Quota tests', 'active') RETURNING id`,
      [`step65-cat-${Date.now()}`]
    );
    categoryId = catRes.rows[0].id;

    const prodRes = await pool.query(
      `INSERT INTO products (category_id, sku, name, description, price, currency, status)
       VALUES ($1, $2, 'Quota Test Monitor', 'Step 65 test unit', 1299.00, 'INR', 'active') RETURNING id`,
      [categoryId, `SKU-S65-${Date.now()}`]
    );
    productId = prodRes.rows[0].id;
  });

  t.after(async () => {
    for (const resvId of createdReservationIds) {
      await cancelReservationExpiryJob(resvId).catch(() => {});
    }

    const keys = [
      ...(await redisClient.keys("flashcart:flashsale:*")),
      ...(await redisClient.keys("flashcart:ratelimit:*")),
    ];
    if (keys.length > 0) {
      await redisClient.del(...keys).catch(() => {});
    }

    if (createdOrderIds.length > 0) {
      await pool.query(`DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[])`, [
        createdOrderIds,
      ]);
      await pool.query(`DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])`, [
        createdOrderIds,
      ]);
      await pool.query(`DELETE FROM payment_intents WHERE order_id = ANY($1::uuid[])`, [
        createdOrderIds,
      ]);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [
        createdOrderIds,
      ]);
      await pool.query(`DELETE FROM orders WHERE id = ANY($1::uuid[])`, [createdOrderIds]);
    }

    if (createdSaleIds.length > 0) {
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = ANY($1::bigint[])`, [
        createdSaleIds,
      ]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = ANY($1::bigint[])`, [
        createdSaleIds,
      ]);
      await pool.query(`DELETE FROM flash_sales WHERE id = ANY($1::bigint[])`, [createdSaleIds]);
    }

    if (productId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [productId]);
    }
    if (categoryId) {
      await pool.query(`DELETE FROM categories WHERE id = $1`, [categoryId]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(
        `DELETE FROM auth.refresh_tokens WHERE session_id IN (SELECT id FROM auth.sessions WHERE user_id = ANY($1::uuid[]))`,
        [createdUserIds]
      );
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }

    await new Promise((resolve) => server1.close(resolve));
    await new Promise((resolve) => server2.close(resolve));
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("1-3 & 7-8: Max quota (2 units) persists post-payment, beyond 5-min TTL, and survives Redis cold-start/restart", async () => {
    const userId = await seedUser("lifetime");
    const { itemId } = await createSaleWithItem({
      title: "Step65 Lifetime Quota Drop",
      allocatedQuantity: 20,
      maxPerUser: 2,
    });

    // Purchase 1st unit & settle payment
    const r1 = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(r1.reservation_id);
    await settleReservationAsPaid(userId, r1.reservation_id);

    // Check Redis user_claim TTL is campaign-scoped (much greater than 300s 5-min hold!)
    const claimKey = InventoryReservationService.getUserClaimKey(itemId, userId);
    const ttlAfterFirst = await redisClient.ttl(claimKey);
    assert.ok(ttlAfterFirst > 3600, `Expected campaign-scoped claim TTL > 3600s, got ${ttlAfterFirst}`);

    // Purchase 2nd unit (max_per_user = 2) & settle payment
    const r2 = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(r2.reservation_id);
    await settleReservationAsPaid(userId, r2.reservation_id);

    // Verify PostgreSQL durable claim ledger = 2
    const dbClaim = await InventoryReservationRepository.getAuthoritativeUserClaim(userId, itemId);
    assert.strictEqual(dbClaim, 2);

    // 2. Third attempt while Redis warm is rejected (409 USER_LIMIT_EXCEEDED)
    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "USER_LIMIT_EXCEEDED"
    );

    // 3, 7, 8: Delete Redis user_claim_key AND stock_key (simulating 5-min TTL/eviction/Redis restart)
    await redisClient.del(
      claimKey,
      InventoryReservationService.getStockKey(itemId),
      InventoryReservationService.getItemMetaKey(itemId)
    );

    // Attempt repeat buy after Redis wipe -> rehydrates from PostgreSQL and rejects cleanly!
    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "USER_LIMIT_EXCEEDED"
    );

    // Verify stock was NOT leaked by the rejected cold-start check and user_claim rehydrated to 2
    assert.strictEqual(await redisClient.get(claimKey), "2");
    assert.strictEqual(await InventoryReservationService.getRedisStock(itemId), 18);
  });

  await t.test("4: Pending expired reservation releases quota cleanly", async () => {
    const userId = await seedUser("expiry");
    const { itemId } = await createSaleWithItem({
      title: "Step65 Expiry Quota Release",
      allocatedQuantity: 10,
      maxPerUser: 1,
    });

    const r1 = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(r1.reservation_id);

    // Simulate 5-minute reservation expiry job running
    const expRes = await processReservationExpiryJob({
      data: {
        reservationId: r1.reservation_id,
        flashSaleItemId: itemId,
        userId,
        quantity: 1,
      },
    });
    assert.strictEqual(expRes.status, "EXPIRED_AND_RELEASED");

    // Durable DB claim must now be 0, allowing user to reserve again
    assert.strictEqual(
      await InventoryReservationRepository.getAuthoritativeUserClaim(userId, itemId),
      0
    );

    const r2 = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(r2.reservation_id);
    assert.strictEqual(
      await InventoryReservationRepository.getAuthoritativeUserClaim(userId, itemId),
      1
    );
  });

  await t.test("5: Concurrent requests for the same user cannot exceed durable PostgreSQL quota", async () => {
    const userId = await seedUser("concurrent_same");
    const { itemId } = await createSaleWithItem({
      title: "Step65 Concurrent Same-User Quota",
      allocatedQuantity: 20,
      maxPerUser: 2,
    });

    // Launch 5 concurrent reservation calls from the exact same user
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: itemId,
          quantity: 1,
        })
      )
    );

    const successes = results.filter((r) => r.status === "fulfilled");
    const failures = results.filter((r) => r.status === "rejected");

    for (const s of successes) {
      createdReservationIds.push(s.value.reservation_id);
    }

    assert.strictEqual(successes.length, 1, "At most 1 simultaneous pending reservation allowed per item");
    assert.strictEqual(failures.length, 4);

    // Verify durable DB claim never exceeded 1 (and definitely never exceeded max_per_user=2)
    const claimed = await InventoryReservationRepository.getAuthoritativeUserClaim(userId, itemId);
    assert.strictEqual(claimed, 1);
    assert.strictEqual(await InventoryReservationService.getRedisStock(itemId), 19);

    // Even if Redis user_claim_key was tampered down to 0, PostgreSQL UPSERT blocks exceeding max_per_user=2
    await settleReservationAsPaid(userId, successes[0].value.reservation_id);
    const secondRes = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity: 1,
    });
    createdReservationIds.push(secondRes.reservation_id);
    await settleReservationAsPaid(userId, secondRes.reservation_id);

    // Poison Redis claim key to '0' to prove DB flash_sale_user_claims is final authority
    await redisClient.set(
      InventoryReservationService.getUserClaimKey(itemId, userId),
      "0",
      "EX",
      3600
    );
    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "USER_LIMIT_EXCEEDED"
    );
    // Redis key should also heal back to 2 and stock must remain 18
    assert.strictEqual(
      await redisClient.get(InventoryReservationService.getUserClaimKey(itemId, userId)),
      "2"
    );
    assert.strictEqual(await InventoryReservationService.getRedisStock(itemId), 18);
  });

  await t.test("6: Multiple Express instances share consistent lifetime quota over HTTP", async () => {
    const userId = await seedUser("multi_inst");
    const { saleId, itemId } = await createSaleWithItem({
      title: "Step65 Multi-Instance Quota",
      allocatedQuantity: 10,
      maxPerUser: 1,
    });

    // Reserve on server1 -> 201 Created, then pay
    const res1 = await fetch(`${url1}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userTokens[userId]}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(res1.status, 201);
    const resv1 = (await res1.json()).data.reservation;
    createdReservationIds.push(resv1.reservation_id);
    await settleReservationAsPaid(userId, resv1.reservation_id);

    // Second request hits server2 -> rejected 409 USER_LIMIT_EXCEEDED
    const res2 = await fetch(`${url2}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userTokens[userId]}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(res2.status, 409);
    const body2 = await res2.json();
    assert.strictEqual(body2.error.code, "USER_LIMIT_EXCEEDED");
  });

  await t.test("9-11: Authoritative DB time window prevents early/expired purchases even with scheduler disabled", async () => {
    const userId = await seedUser("window_guard");

    // 9 & 11: Sale is still status='active' in DB (scheduler off/lagging), but end_time already elapsed
    const expiredSale = await createSaleWithItem({
      title: "Step65 Expired Active Window",
      startOffsetSql: "-2 hours",
      endOffsetSql: "-5 seconds",
      status: "active",
      allocatedQuantity: 5,
      maxPerUser: 1,
    });

    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: expiredSale.itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "SALE_ENDED"
    );

    // 10 & 11: Sale marked status='active' in DB before start_time has been reached
    const earlySale = await createSaleWithItem({
      title: "Step65 Future Active Window",
      startOffsetSql: "+30 minutes",
      endOffsetSql: "+2 hours",
      status: "active",
      allocatedQuantity: 5,
      maxPerUser: 1,
    });

    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: earlySale.itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "SALE_NOT_STARTED"
    );

    // Authoritative DB check inside createReservation also blocks even if Redis item_meta claims in-window
    const spoofSale = await createSaleWithItem({
      title: "Step65 Cached Stale End Time",
      startOffsetSql: "-1 hour",
      endOffsetSql: "+2 seconds",
      status: "active",
      allocatedQuantity: 5,
      maxPerUser: 1,
    });
    // Populate item_meta cache before boundary
    await InventoryReservationService.getItemMeta(spoofSale.itemId);
    // Force end_time in DB to past without touching Redis item_meta cache
    await pool.query(
      `UPDATE flash_sales SET end_time = CURRENT_TIMESTAMP - INTERVAL '2 seconds' WHERE id = $1`,
      [spoofSale.saleId]
    );
    await assert.rejects(
      () =>
        InventoryReservationService.reserve({
          userId,
          flashSaleItemId: spoofSale.itemId,
          quantity: 1,
        }),
      (err) => err.statusCode === 409 && err.code === "SALE_ENDED"
    );
  });
});
