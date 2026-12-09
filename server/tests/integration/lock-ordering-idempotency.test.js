import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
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
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

test("Step 66 Integration — Canonical PG Lock Ordering & Durable Reservation Idempotency", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];
  const createdSaleIds = [];
  const createdProductIds = [];
  const createdItemIds = [];

  async function seedActiveUser(label) {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const email = `step66_${label}_${suffix}@flashcart.com`;
    const passwordHash = await bcrypt.hash("FlashCart!Pass123", 10);
    const userRes = await pool.query(
      `
      INSERT INTO users.users (full_name, email, password_hash, role, account_status, email_verified_at)
      VALUES ($1, $2, $3, 'customer', 'active', CURRENT_TIMESTAMP)
      RETURNING id, email, role;
      `,
      [`Step66 ${label}`, email, passwordHash]
    );
    const user = userRes.rows[0];
    createdUserIds.push(user.id);

    const sessionRes = await pool.query(
      `
      INSERT INTO auth.sessions (user_id, device_name, user_agent, status, idle_expires_at, absolute_expires_at)
      VALUES ($1, 'Step66', 'step66-test', 'active', NOW() + INTERVAL '1 day', NOW() + INTERVAL '7 days')
      RETURNING id;
      `,
      [user.id]
    );

    const token = jwt.sign(
      {
        user_id: user.id,
        email: user.email,
        role: user.role,
        session_id: sessionRes.rows[0].id,
      },
      config.JWT_SECRET,
      { expiresIn: "15m" }
    );

    return { userId: user.id, token };
  }

  async function seedFlashSaleItem({ allocatedQuantity = 20, maxPerUser = 3, status = "active", startOffset = "-5 minutes", endOffset = "1 hour" } = {}) {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const prodRes = await pool.query(
      `
      INSERT INTO products (name, description, price, sku, status)
      VALUES ($1, 'Lock Ordering & Idempotency Test Item', 1000.00, $2, 'active')
      RETURNING id;
      `,
      [`Step66 Hardware ${suffix}`, `SKU-S66-${suffix}`]
    );
    const productId = prodRes.rows[0].id;
    createdProductIds.push(productId);

    const saleRes = await pool.query(
      `
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES ($1, 'Concurrency & Idempotency Verification', CURRENT_TIMESTAMP + $2::interval, CURRENT_TIMESTAMP + $3::interval, $4)
      RETURNING id;
      `,
      [`Step66 Sale ${suffix}`, startOffset, endOffset, status]
    );
    const saleId = saleRes.rows[0].id;
    createdSaleIds.push(saleId);

    const itemRes = await pool.query(
      `
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES ($1, $2, 499.00, $3, 0, 0, $4, 'active')
      RETURNING id;
      `,
      [saleId, productId, allocatedQuantity, maxPerUser]
    );
    const itemId = itemRes.rows[0].id;
    createdItemIds.push(itemId);

    if (status === "active") {
      await InventoryReservationService.warmStock(itemId, allocatedQuantity);
    }

    return { saleId, itemId, productId };
  }

  async function createReservationOrderIntent({ userId, itemId, quantity = 1 }) {
    const resv = await InventoryReservationService.reserve({
      userId,
      flashSaleItemId: itemId,
      quantity,
    });
    const order = await OrderService.createOrderFromReservation({
      userId,
      reservationId: resv.reservation_id,
    });
    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId,
    });
    return { resv, order, intent };
  }

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  t.after(async () => {
    for (const itemId of createdItemIds) {
      await redisClient.del(
        InventoryReservationService.getStockKey(itemId),
        InventoryReservationService.getItemMetaKey(itemId)
      ).catch(() => {});
      for (const userId of createdUserIds) {
        await redisClient.del(InventoryReservationService.getUserClaimKey(itemId, userId)).catch(() => {});
      }
    }

    const idempKeys = await redisClient.keys("flashcart:idempotency:*");
    if (idempKeys.length > 0) {
      await redisClient.del(...idempKeys).catch(() => {});
    }

    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM reservation_idempotency_keys WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM payment_refunds WHERE order_id IN (SELECT id FROM orders WHERE user_id = ANY($1::uuid[]))`, [createdUserIds]);
      await pool.query(`DELETE FROM payment_intents WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE user_id = ANY($1::uuid[]))`, [createdUserIds]);
      await pool.query(`DELETE FROM orders WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
    }
    if (createdSaleIds.length > 0) {
      await pool.query(`DELETE FROM flash_sale_user_claims WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = ANY($1::bigint[])`, [createdSaleIds]);
      await pool.query(`DELETE FROM flash_sales WHERE id = ANY($1::bigint[])`, [createdSaleIds]);
    }
    if (createdProductIds.length > 0) {
      await pool.query(`DELETE FROM products WHERE id = ANY($1::bigint[])`, [createdProductIds]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("Concurrent Race 1: Settlement vs Expiry never deadlocks (0 40P01) and yields exact-once winner", async () => {
    const { saleId, itemId } = await seedFlashSaleItem({ allocatedQuantity: 20, maxPerUser: 2 });
    assert.ok(saleId);

    let settledWins = 0;
    let expiredWins = 0;

    for (let i = 0; i < 3; i += 1) {
      const { userId } = await seedActiveUser(`settle_exp_${i}`);
      const { resv, order, intent } = await createReservationOrderIntent({ userId, itemId, quantity: 1 });

      const deadlockEvents = [];
      const [settlement, expiry] = await Promise.all([
        PaymentRepository.settleSuccessfulPayment({
          paymentIntentId: intent.payment_intent_id,
          expectedAmount: intent.amount,
          expectedCurrency: intent.currency,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "settle", attempt, code: err.code }),
        }),
        InventoryReservationRepository.expireReservationAndOrder({
          reservationId: resv.reservation_id,
          flashSaleItemId: itemId,
          quantity: 1,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "expire", attempt, code: err.code }),
        }),
      ]);

      assert.strictEqual(deadlockEvents.length, 0, "Canonical lock order must prevent 40P01 deadlocks");
      assert.notStrictEqual(Boolean(settlement.settled), Boolean(expiry.expired), "Exactly one of settle or expire must win");

      const orderDb = (await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id])).rows[0];
      const resvDb = (await pool.query(`SELECT status FROM inventory_reservations WHERE id = $1`, [resv.reservation_id])).rows[0];

      if (settlement.settled) {
        settledWins += 1;
        assert.strictEqual(orderDb.status, "paid");
        assert.strictEqual(resvDb.status, "confirmed");
      } else {
        expiredWins += 1;
        assert.strictEqual(orderDb.status, "expired");
        assert.strictEqual(resvDb.status, "expired");
      }
    }

    const itemRow = (await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(itemRow.reserved_quantity, 0);
    assert.strictEqual(itemRow.sold_quantity, settledWins);
    assert.strictEqual(settledWins + expiredWins, 3);
  });

  await t.test("Concurrent Race 2: Expiry vs Cancellation yields single release with zero deadlocks or double decrement", async () => {
    const { itemId } = await seedFlashSaleItem({ allocatedQuantity: 10, maxPerUser: 2 });

    for (let i = 0; i < 3; i += 1) {
      const { userId } = await seedActiveUser(`exp_cancel_${i}`);
      const { resv, order } = await createReservationOrderIntent({ userId, itemId, quantity: 2 });

      const deadlockEvents = [];
      const [expiry, cancellation] = await Promise.all([
        InventoryReservationRepository.expireReservationAndOrder({
          reservationId: resv.reservation_id,
          flashSaleItemId: itemId,
          quantity: 2,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "expire", attempt, code: err.code }),
        }),
        OrderRepository.cancelOrderAndReservation({
          orderId: order.id,
          userId,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "cancel", attempt, code: err.code }),
        }),
      ]);

      assert.strictEqual(deadlockEvents.length, 0, "Canonical lock order must eliminate 40P01 deadlocks");
      assert.notStrictEqual(Boolean(expiry.expired), Boolean(cancellation.cancelled), "Only expiry OR cancellation may succeed");

      const claimRow = (await pool.query(
        `SELECT claimed_quantity FROM flash_sale_user_claims WHERE flash_sale_item_id = $1 AND user_id = $2`,
        [itemId, userId]
      )).rows[0];
      assert.strictEqual(claimRow.claimed_quantity, 0, "Quota must be released exactly once");
    }

    const itemRow = (await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(itemRow.reserved_quantity, 0);
    assert.strictEqual(itemRow.sold_quantity, 0);
  });

  await t.test("Concurrent Race 3: Settlement vs Cancellation never corrupts state or deadlocks", async () => {
    const { itemId } = await seedFlashSaleItem({ allocatedQuantity: 10, maxPerUser: 2 });

    let paidTotal = 0;
    for (let i = 0; i < 3; i += 1) {
      const { userId } = await seedActiveUser(`settle_cancel_${i}`);
      const { order, intent } = await createReservationOrderIntent({ userId, itemId, quantity: 1 });

      const deadlockEvents = [];
      const [settlement, cancellation] = await Promise.all([
        PaymentRepository.settleSuccessfulPayment({
          paymentIntentId: intent.payment_intent_id,
          expectedAmount: intent.amount,
          expectedCurrency: intent.currency,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "settle", attempt, code: err.code }),
        }),
        OrderRepository.cancelOrderAndReservation({
          orderId: order.id,
          userId,
          onDeadlockRetry: (err, attempt) => deadlockEvents.push({ op: "cancel", attempt, code: err.code }),
        }),
      ]);

      assert.strictEqual(deadlockEvents.length, 0, "Canonical lock order must prevent 40P01 deadlocks");
      assert.notStrictEqual(Boolean(settlement.settled), Boolean(cancellation.cancelled), "Settlement and cancellation must be mutually exclusive");

      if (settlement.settled) {
        paidTotal += 1;
      }
    }

    const itemRow = (await pool.query(`SELECT reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(itemRow.reserved_quantity, 0);
    assert.strictEqual(itemRow.sold_quantity, paidTotal);
  });

  await t.test("Reservation Idempotency: missing key, replay, Redis eviction durability, payload mismatch, and expiry isolation", async () => {
    const { userId, token } = await seedActiveUser("idemp_http");
    const { saleId, itemId } = await seedFlashSaleItem({ allocatedQuantity: 10, maxPerUser: 3 });
    const { itemId: secondItemId } = await seedFlashSaleItem({ allocatedQuantity: 10, maxPerUser: 3 });

    // 1. Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingRes = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(missingRes.status, 400);
    assert.strictEqual((await missingRes.json()).error.code, "IDEMPOTENCY_KEY_REQUIRED");

    // 2. First reservation with key K1 -> 201 MISS
    const key1 = crypto.randomUUID();
    const res1 = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key1,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(res1.status, 201);
    assert.strictEqual(res1.headers.get("x-cache-idempotency"), "MISS");
    const body1 = await res1.json();
    const reservationId1 = body1.data.reservation.reservation_id;
    assert.ok(reservationId1);

    // Confirm reservation association in DB
    const linkedResv = (await pool.query(`SELECT idempotency_key FROM inventory_reservations WHERE id = $1`, [reservationId1])).rows[0];
    assert.strictEqual(linkedResv.idempotency_key, key1);

    // 3. Repeated request with same key K1 + same payload -> Redis cache HIT returning identical reservation
    const resReplayRedis = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key1,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(resReplayRedis.status, 201);
    assert.strictEqual(resReplayRedis.headers.get("x-cache-idempotency"), "HIT");
    assert.strictEqual((await resReplayRedis.json()).data.reservation.reservation_id, reservationId1);

    // 4. Same key with DIFFERENT quantity OR DIFFERENT itemId -> 422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH
    const mismatchQtyRes = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key1,
      },
      body: JSON.stringify({ quantity: 2 }),
    });
    assert.strictEqual(mismatchQtyRes.status, 422);
    assert.strictEqual((await mismatchQtyRes.json()).error.code, "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");

    // 5. Evict Redis idempotency cache -> PG durable ledger still replays original 201 reservation & checks payload!
    await redisClient.del(`flashcart:idempotency:reserve:${userId}:${key1}`);

    const mismatchAfterEvictRes = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${secondItemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key1,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(mismatchAfterEvictRes.status, 422);
    assert.strictEqual((await mismatchAfterEvictRes.json()).error.code, "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");

    const replayAfterEvictRes = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key1,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(replayAfterEvictRes.status, 201);
    assert.strictEqual(replayAfterEvictRes.headers.get("x-cache-idempotency"), "HIT");
    assert.strictEqual((await replayAfterEvictRes.json()).data.reservation.reservation_id, reservationId1);

    // Inventory must still have consumed ONLY 1 unit
    const itemAfterReplays = (await pool.query(`SELECT reserved_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(itemAfterReplays.reserved_quantity, 1);

    // 6. Expire and purge idempotency record -> durable reservation history remains intact!
    await pool.query(
      `DELETE FROM reservation_idempotency_keys WHERE user_id = $1 AND idempotency_key = $2;`,
      [userId, key1]
    );
    const preservedResv = (await pool.query(`SELECT id, status, idempotency_key FROM inventory_reservations WHERE id = $1`, [reservationId1])).rows[0];
    assert.ok(preservedResv);
    assert.strictEqual(preservedResv.id, reservationId1);
    assert.strictEqual(preservedResv.status, "pending");
    assert.strictEqual(preservedResv.idempotency_key, key1);
  });

  await t.test("Simultaneous same-key requests, cross-user key isolation, and safe retry after transient failure", async () => {
    const userA = await seedActiveUser("simul_A");
    const userB = await seedActiveUser("simul_B");
    const { saleId, itemId } = await seedFlashSaleItem({ allocatedQuantity: 10, maxPerUser: 3 });

    // 1. Two simultaneous HTTP requests with the exact same key from User A
    const sharedKey = `shared-key-${crypto.randomUUID()}`;
    const [rA1, rA2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.token}`,
          "Idempotency-Key": sharedKey,
        },
        body: JSON.stringify({ quantity: 1 }),
      }),
      fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userA.token}`,
          "Idempotency-Key": sharedKey,
        },
        body: JSON.stringify({ quantity: 1 }),
      }),
    ]);

    const statuses = [rA1.status, rA2.status].sort((a, b) => a - b);
    assert.strictEqual(statuses[0], 201);
    assert.ok([201, 409].includes(statuses[1]));

    const userAReservations = await pool.query(
      `SELECT id FROM inventory_reservations WHERE user_id = $1 AND flash_sale_item_id = $2`,
      [userA.userId, itemId]
    );
    assert.strictEqual(userAReservations.rowCount, 1, "Simultaneous same-key requests must create at most 1 reservation");

    // 2. Simultaneous PG race bypassing Redis middleware -> durable unique key returns identical reservation & restores extra Redis decrement
    const directKey = `pg-race-${crypto.randomUUID()}`;
    const directHash = crypto.createHash("sha256").update(JSON.stringify({ q: 1 })).digest("hex");
    const userC = await seedActiveUser("pg_race_C");
    const [d1, d2] = await Promise.all([
      InventoryReservationService.reserve({
        userId: userC.userId,
        flashSaleItemId: itemId,
        quantity: 1,
        idempotencyKey: directKey,
        requestHash: directHash,
      }),
      InventoryReservationService.reserve({
        userId: userC.userId,
        flashSaleItemId: itemId,
        quantity: 1,
        idempotencyKey: directKey,
        requestHash: directHash,
      }),
    ]);
    assert.strictEqual(d1.reservation_id, d2.reservation_id);

    // 3. Different user (User B) sending the EXACT SAME Idempotency-Key succeeds independently
    const resB = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userB.token}`,
        "Idempotency-Key": sharedKey,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(resB.status, 201);
    const bodyB = await resB.json();
    assert.notStrictEqual(bodyB.data.reservation.reservation_id, userAReservations.rows[0].id);

    // 4. Verify total DB + Redis stock match exact 3 reservations (User A, User C, User B)
    const itemStats = (await pool.query(`SELECT allocated_quantity, reserved_quantity FROM flash_sale_items WHERE id = $1`, [itemId])).rows[0];
    assert.strictEqual(itemStats.reserved_quantity, 3);
    assert.strictEqual(await InventoryReservationService.getRedisStock(itemId), 7);

    // 5. Failed operation has safe retry behaviour: failed attempt before start window clears lock so retry succeeds once window opens
    const futureSale = await seedFlashSaleItem({
      allocatedQuantity: 5,
      maxPerUser: 1,
      status: "active",
      startOffset: "10 minutes",
      endOffset: "2 hours",
    });
    const retryUser = await seedActiveUser("retry_after_fail");
    const retryKey = `retry-safe-${crypto.randomUUID()}`;

    const failRes = await fetch(`${baseUrl}/api/v1/flash-sales/${futureSale.saleId}/items/${futureSale.itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${retryUser.token}`,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(failRes.status, 409);
    assert.strictEqual((await failRes.json()).error.code, "SALE_NOT_STARTED");

    // Campaign window opens and stale meta cache clears -> retrying with SAME Idempotency-Key succeeds
    await pool.query(`UPDATE flash_sales SET start_time = CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id = $1`, [futureSale.saleId]);
    await redisClient.del(InventoryReservationService.getItemMetaKey(futureSale.itemId));

    const successRetryRes = await fetch(`${baseUrl}/api/v1/flash-sales/${futureSale.saleId}/items/${futureSale.itemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${retryUser.token}`,
        "Idempotency-Key": retryKey,
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(successRetryRes.status, 201);
    assert.ok((await successRetryRes.json()).data.reservation.reservation_id);
  });
});
