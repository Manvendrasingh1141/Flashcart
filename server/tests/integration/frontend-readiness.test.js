import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

test("Step 46 — Frontend Integration Readiness & Security Contracts", async (t) => {
  let server;
  let baseUrl;
  let customerId;
  let adminId;
  let customerEmail;
  let adminEmail;
  let categoryId;
  let activeProductId;
  let draftProductId;
  let flashSaleId;
  let flashSaleItemId;
  const createdOrderIds = [];
  const password = "FlashCart!Pass123";

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;

    const passwordHash = await bcrypt.hash(password, 10);
    const suffix = Date.now();
    customerEmail = `fe_cust_${suffix}@flashcart.com`;
    adminEmail = `fe_admin_${suffix}@admin.flashcart.com`;

    const cRes = await pool.query(
      `INSERT INTO users.users (full_name, email, password_hash, account_status, email_verified_at)
       VALUES ('Frontend Customer', $1, $2, 'active', CURRENT_TIMESTAMP)
       RETURNING id`,
      [customerEmail, passwordHash]
    );
    customerId = cRes.rows[0].id;

    const aRes = await pool.query(
      `INSERT INTO users.users (full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ('Frontend Admin', $1, $2, 'admin', 'active', CURRENT_TIMESTAMP)
       RETURNING id`,
      [adminEmail, passwordHash]
    );
    adminId = aRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (name, slug, description, status)
       VALUES ('Audio Gear', $1, 'Studio hardware', 'active')
       RETURNING id`,
      [`audio-gear-${suffix}`]
    );
    categoryId = catRes.rows[0].id;

    const pActive = await pool.query(
      `INSERT INTO products (category_id, sku, name, description, price, currency, status)
       VALUES ($1, $2, 'Studio Headphones', 'Reference closed-back monitor', 12000.00, 'INR', 'active')
       RETURNING id`,
      [categoryId, `FE-ACT-${suffix}`]
    );
    activeProductId = pActive.rows[0].id;

    const pDraft = await pool.query(
      `INSERT INTO products (category_id, sku, name, description, price, currency, status)
       VALUES ($1, $2, 'Upcoming DAC Draft', 'Internal draft', 8500.00, 'INR', 'draft')
       RETURNING id`,
      [categoryId, `FE-DRF-${suffix}`]
    );
    draftProductId = pDraft.rows[0].id;

    const saleRes = await pool.query(
      `INSERT INTO flash_sales (title, description, start_time, end_time, status)
       VALUES ('Frontend Integration Drop', 'Limited hardware drop', CURRENT_TIMESTAMP - INTERVAL '5 minutes', CURRENT_TIMESTAMP + INTERVAL '2 hours', 'active')
       RETURNING id`
    );
    flashSaleId = saleRes.rows[0].id;

    const itemRes = await pool.query(
      `INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status)
       VALUES ($1, $2, 7999.00, 5, 0, 0, 2, 'active')
       RETURNING id`,
      [flashSaleId, activeProductId]
    );
    flashSaleItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(flashSaleItemId, 5);
  });

  t.after(async () => {
    if (flashSaleItemId) {
      await redisClient.del(
        InventoryReservationService.getStockKey(flashSaleItemId),
        InventoryReservationService.getItemMetaKey(flashSaleItemId),
        InventoryReservationService.getUserClaimKey(flashSaleItemId, customerId)
      );
    }

    const extraKeys = [
      ...(await redisClient.keys("flashcart:ratelimit:*")),
      ...(await redisClient.keys("flashcart:idempotency:*")),
      ...(await redisClient.keys("auth:session:*")),
      ...(await redisClient.keys("auth:user-sessions:*")),
      ...(await redisClient.keys("flashcart:flashsale:*")),
    ];
    if (extraKeys.length > 0) {
      await redisClient.del(...extraKeys);
    }

    if (createdOrderIds.length > 0) {
      await pool.query(`DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM payment_intents WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id LIKE 'evt_sandbox_%'`);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
      await pool.query(`DELETE FROM orders WHERE id = ANY($1::uuid[])`, [createdOrderIds]);
    }

    if (flashSaleId) {
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [flashSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [flashSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [flashSaleId]);
    }
    if (activeProductId || draftProductId) {
      await pool.query(`DELETE FROM products WHERE id = ANY($1::bigint[])`, [[activeProductId, draftProductId].filter(Boolean)]);
    }
    if (categoryId) {
      await pool.query(`DELETE FROM categories WHERE id = $1`, [categoryId]);
    }
    await pool.query(`DELETE FROM auth.refresh_tokens WHERE session_id IN (SELECT id FROM auth.sessions WHERE user_id IN ($1, $2))`, [customerId, adminId]);
    await pool.query(`DELETE FROM auth.sessions WHERE user_id IN ($1, $2)`, [customerId, adminId]);
    await pool.query(`DELETE FROM users.users WHERE id IN ($1, $2)`, [customerId, adminId]);

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("CORS permits allowed frontend origin with credentials and rejects unknown origin", async () => {
    const allowedRes = await fetch(`${baseUrl}/api/v1/categories`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.strictEqual(allowedRes.status, 200);
    assert.strictEqual(allowedRes.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.strictEqual(allowedRes.headers.get("access-control-allow-credentials"), "true");

    const catBody = await allowedRes.json();
    assert.ok(catBody.data.categories.some((c) => c.id === categoryId));

    const blockedRes = await fetch(`${baseUrl}/api/v1/categories`, {
      headers: { Origin: "https://malicious.example.com" },
    });
    assert.strictEqual(blockedRes.status, 403);
  });

  await t.test("Auth login -> /me -> refresh -> reserve -> checkout -> orders -> payment intent -> sandbox settlement -> admin APIs -> logout", async () => {
    // 1. Security checks without token
    const unauthReserve = await fetch(`${baseUrl}/api/v1/flash-sales/${flashSaleId}/items/${flashSaleItemId}/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(unauthReserve.status, 401);

    const unauthUsers = await fetch(`${baseUrl}/api/auth/get-all-users`);
    assert.strictEqual(unauthUsers.status, 401);

    const unauthOps = await fetch(`${baseUrl}/admin/redis`);
    assert.strictEqual(unauthOps.status, 401);

    // 2. Customer login returns JWT WITH session_id + HttpOnly refresh cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: customerEmail, password }),
    });
    assert.strictEqual(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.ok(loginBody.accessToken);
    assert.strictEqual(loginBody.user.is_admin, false);
    const setCookieHeader = loginRes.headers.get("set-cookie");
    assert.ok(setCookieHeader && setCookieHeader.includes("refreshToken="));
    const refreshCookiePair = setCookieHeader.split(";")[0];

    // 3. Direct call to /api/auth/me works immediately with login accessToken
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.strictEqual(meRes.status, 200);
    const meBody = await meRes.json();
    assert.strictEqual(meBody.user.email, customerEmail);
    assert.strictEqual(meBody.user.is_admin, false);

    // 4. Customer cannot access Admin endpoints (403 Forbidden)
    const forbiddenAdmin = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.strictEqual(forbiddenAdmin.status, 403);

    // 5. Refresh token rotates cookie and returns user + fresh accessToken
    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh-token`, {
      method: "POST",
      headers: { Cookie: refreshCookiePair },
    });
    assert.strictEqual(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.ok(refreshBody.accessToken);
    assert.strictEqual(refreshBody.user.email, customerEmail);

    const customerToken = refreshBody.accessToken;

    // 6. Customer reserves flash-sale item over HTTP (with mandatory Idempotency-Key)
    const reserveRes = await fetch(`${baseUrl}/api/v1/flash-sales/${flashSaleId}/items/${flashSaleItemId}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({ quantity: 1 }),
    });
    assert.strictEqual(reserveRes.status, 201);
    const reserveBody = await reserveRes.json();
    const reservationId = reserveBody.data.reservation.reservation_id;
    assert.ok(reservationId);

    // 7. Customer creates idempotent order from reservation
    const checkoutRes = await fetch(`${baseUrl}/api/v1/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({ reservation_id: reservationId }),
    });
    assert.strictEqual(checkoutRes.status, 201);
    const order = (await checkoutRes.json()).data.order;
    createdOrderIds.push(order.id);
    assert.strictEqual(order.status, "pending_payment");

    // 8. Customer orders history endpoint lists the created order
    const ordersRes = await fetch(`${baseUrl}/api/v1/orders`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.strictEqual(ordersRes.status, 200);
    const ordersBody = await ordersRes.json();
    assert.ok(ordersBody.data.orders.some((o) => o.id === order.id));

    // 9. Create payment intent + trigger server-side sandbox settlement
    const piRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({}),
    });
    assert.strictEqual(piRes.status, 201);

    const completeRes = await fetch(`${baseUrl}/api/v1/payments/orders/${order.id}/sandbox-complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({ outcome: "succeeded" }),
    });
    assert.strictEqual(completeRes.status, 200);
    const completeBody = await completeRes.json();
    assert.strictEqual(completeBody.data.order.status, "paid");

    // 10. Admin login + overview + admin products (includes draft) + admin flash sales + admin orders
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password }),
    });
    assert.strictEqual(adminLoginRes.status, 200);
    const adminLoginBody = await adminLoginRes.json();
    assert.strictEqual(adminLoginBody.user.is_admin, true);
    const adminToken = adminLoginBody.accessToken;

    const overviewRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(overviewRes.status, 200);
    const overviewBody = await overviewRes.json();
    assert.ok(overviewBody.data.orders_by_status.paid >= 1);

    const adminProductsRes = await fetch(`${baseUrl}/api/v1/admin/products?status=draft`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(adminProductsRes.status, 200);
    const adminProductsBody = await adminProductsRes.json();
    assert.ok(adminProductsBody.data.some((p) => p.id === draftProductId));

    const adminSalesRes = await fetch(`${baseUrl}/api/v1/admin/flash-sales?status=all`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(adminSalesRes.status, 200);
    const adminSalesBody = await adminSalesRes.json();
    assert.ok(adminSalesBody.data.flash_sales.some((s) => s.id === flashSaleId));

    const adminOrdersRes = await fetch(`${baseUrl}/api/v1/admin/orders`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(adminOrdersRes.status, 200);
    const adminOrdersBody = await adminOrdersRes.json();
    assert.ok(adminOrdersBody.data.orders.some((o) => o.id === order.id && o.customer_email === customerEmail));

    // 11. Logout revokes session so /me rejects subsequent calls
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.strictEqual(logoutRes.status, 200);

    const meAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.strictEqual(meAfterLogout.status, 401);
  });
});
