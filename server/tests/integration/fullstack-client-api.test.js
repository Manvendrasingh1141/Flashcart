import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";
import { getResetOtpKey } from "../../src/services/password-reset-otp.service.js";
import { decryptOtp } from "../../src/utils/otp.js";

// Actual frontend client API modules and business helpers under test
import {
  apiClient,
  authApi,
  productsApi,
  flashSalesApi,
  checkoutApi,
  paymentsApi,
  adminApi,
  generateIdempotencyKey,
  setAccessToken,
} from "../../../client/src/api/index.js";
import { ApiError } from "../../../client/src/utils/errors.js";
import {
  buildProductPayload,
  getAllowedFlashSaleTransitions,
} from "../../../client/src/utils/admin.js";
import { evaluateFlashSaleEligibility } from "../../../client/src/utils/cart.js";
import { derivePaymentScreenState } from "../../../client/src/utils/payment.js";

test("Step 58 — Complete Full-Stack Customer & Admin Integration Journeys", async (t) => {
  let server;
  let baseUrl;
  let customerEmail;
  let adminEmail;
  let customerId;
  let adminId;
  let categoryId;
  let productId;
  let flashSaleId;
  let flashSaleItemId;
  const createdOrderIds = [];
  const password = "FlashCart!E2EPassword123";

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
    apiClient.defaults.baseURL = baseUrl;
    setAccessToken(null);

    const suffix = Date.now();
    customerEmail = `fs_cust_${suffix}@flashcart.com`;
    adminEmail = `fs_admin_${suffix}@admin.flashcart.com`;

    const catRes = await pool.query(
      `INSERT INTO categories (name, slug, description, status)
       VALUES ('Step58 Audio', $1, 'Full-stack E2E category', 'active')
       RETURNING id`,
      [`step58-audio-${suffix}`]
    );
    categoryId = catRes.rows[0].id;
  });

  t.after(async () => {
    setAccessToken(null);

    if (flashSaleItemId && customerId) {
      await redisClient.del(
        InventoryReservationService.getStockKey(flashSaleItemId),
        InventoryReservationService.getItemMetaKey(flashSaleItemId),
        InventoryReservationService.getUserClaimKey(flashSaleItemId, customerId)
      );
    }

    const keys = [
      ...(await redisClient.keys("flashcart:ratelimit:*")),
      ...(await redisClient.keys("flashcart:idempotency:*")),
      ...(await redisClient.keys("auth:session:*")),
      ...(await redisClient.keys("auth:user-sessions:*")),
      ...(await redisClient.keys("flashcart:flashsale:*")),
      ...(await redisClient.keys("flashcart:product:*")),
      ...(await redisClient.keys("otp:*")),
      ...(await redisClient.keys("auth:pwd-reset:*")),
    ];
    if (keys.length > 0) {
      await redisClient.del(...keys);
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
      await pool.query(`DELETE FROM processed_webhooks WHERE event_id LIKE 'evt_sandbox_%'`);
      await pool.query(`DELETE FROM order_items WHERE order_id = ANY($1::uuid[])`, [
        createdOrderIds,
      ]);
      await pool.query(`DELETE FROM orders WHERE id = ANY($1::uuid[])`, [createdOrderIds]);
    }

    if (flashSaleId) {
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [flashSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [flashSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [flashSaleId]);
    }
    if (productId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [productId]);
    }
    if (categoryId) {
      await pool.query(`DELETE FROM categories WHERE id = $1`, [categoryId]);
    }

    const userIds = [customerId, adminId].filter(Boolean);
    if (userIds.length > 0) {
      await pool.query(
        `DELETE FROM auth.refresh_tokens WHERE session_id IN (SELECT id FROM auth.sessions WHERE user_id = ANY($1::uuid[]))`,
        [userIds]
      );
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [userIds]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [userIds]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("Auth registration -> unverified 403 -> resend OTP -> activation -> login -> /me", async () => {
    // 1. Register customer using actual frontend authApi
    const reg = await authApi.register({
      full_name: "Step58 Buyer",
      email: customerEmail,
      password,
    });
    assert.ok(reg.user?.id || reg.accountStatus === "pending_verification");
    const cRow = await pool.query(`SELECT id FROM users.users WHERE email = $1`, [customerEmail]);
    customerId = cRow.rows[0].id;

    // 2. Unverified login fails cleanly with 403 ApiError
    await assert.rejects(
      () => authApi.login({ email: customerEmail, password }),
      (err) => err instanceof ApiError && err.status === 403
    );

    // 3. Resend OTP returns 202 and invalid OTP fails cleanly with 400
    const resend = await authApi.resendOtp({ email: customerEmail });
    assert.ok(resend.message);

    await assert.rejects(
      () => authApi.verifyEmail({ email: customerEmail, otp: "000000" }),
      (err) => err instanceof ApiError && err.status === 400
    );

    // Activate customer and seed active admin directly for downstream HTTP journeys
    await pool.query(
      `UPDATE users.users
       SET account_status = 'active', email_verified_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [customerId]
    );

    // Register & activate admin account via authApi + explicit DB role promotion
    await authApi.register({
      full_name: "Step58 Admin",
      email: adminEmail,
      password,
    });
    const aRow = await pool.query(`SELECT id, role FROM users.users WHERE email = $1`, [adminEmail]);
    adminId = aRow.rows[0].id;
    assert.strictEqual(aRow.rows[0].role, "customer");
    await pool.query(
      `UPDATE users.users
       SET role = 'admin', account_status = 'active', email_verified_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [adminId]
    );

    // 4. Customer signs in -> token set in apiClient memory -> /me succeeds
    const loginData = await authApi.login({ email: customerEmail, password });
    assert.strictEqual(loginData.user.is_admin, false);
    const me = await authApi.getMe();
    assert.strictEqual(me.email, customerEmail);

    // 5. Customer blocked (403) from admin endpoints
    await assert.rejects(
      () => adminApi.getOverview(),
      (err) => err instanceof ApiError && err.status === 403
    );
    await assert.rejects(
      () =>
        productsApi.createProduct(
          buildProductPayload({
            sku: "CUST-BLOCKED-1",
            name: "Blocked",
            price: "100",
            status: "active",
          })
        ),
      (err) => err instanceof ApiError && err.status === 403
    );
  });

  await t.test("Admin product CRUD -> flash-sale creation & enrollment -> FSM transitions", async () => {
    // Sign in as admin
    const adminLogin = await authApi.login({ email: adminEmail, password });
    assert.strictEqual(adminLogin.user.is_admin, true);

    const cats = await productsApi.listCategories();
    assert.ok(cats.some((c) => String(c.id) === String(categoryId)));

    // 1. Create product as draft using actual buildProductPayload sanitizer
    const sku = `S58-AUDIO-${Date.now()}`;
    const draftProduct = await productsApi.createProduct(
      buildProductPayload({
        category_id: String(categoryId),
        sku,
        name: "Step58 Studio Monitor",
        description: "Accurate monitoring speaker",
        price: "15000.00",
        currency: "INR",
        status: "draft",
      })
    );
    productId = draftProduct.id;
    assert.strictEqual(draftProduct.status, "draft");

    // Duplicate SKU yields 409 PRODUCT_SKU_ALREADY_EXISTS
    await assert.rejects(
      () =>
        productsApi.createProduct(
          buildProductPayload({
            category_id: String(categoryId),
            sku,
            name: "Dup SKU",
            price: "15000.00",
            currency: "INR",
            status: "active",
          })
        ),
      (err) => err instanceof ApiError && err.status === 409
    );

    // Draft hidden from public catalog, visible in admin catalog
    const publicDraftSearch = await productsApi.listProducts({ search: sku });
    assert.strictEqual(publicDraftSearch.products.length, 0);
    const adminDraftList = await productsApi.listAdminProducts({ status: "draft", search: sku });
    assert.strictEqual(adminDraftList.products.length, 1);

    // 2. Activate product -> appears in public search & detail
    const activeProduct = await productsApi.updateProduct(productId, { status: "active" });
    assert.strictEqual(activeProduct.status, "active");

    const publicFound = await productsApi.listProducts({ search: sku, sortBy: "price_low" });
    assert.strictEqual(publicFound.products.length, 1);
    const detail = await productsApi.getProductById(productId);
    assert.strictEqual(detail.sku, sku);

    // 3. Create scheduled flash sale -> reject bad discount -> enroll valid item -> activate
    const startIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const endIso = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    const createdSale = await flashSalesApi.createFlashSale({
      title: "Step58 Full-Stack Drop",
      description: "Live E2E drop",
      start_time: startIso,
      end_time: endIso,
      status: "scheduled",
    });
    flashSaleId = createdSale.id;
    assert.strictEqual(createdSale.status, "scheduled");

    await assert.rejects(
      () =>
        flashSalesApi.enrollItem(flashSaleId, {
          product_id: Number(productId),
          flash_price: 16000,
          allocated_quantity: 5,
          max_per_user: 1,
        }),
      (err) => err instanceof ApiError && err.status === 422
    );

    const enrolled = await flashSalesApi.enrollItem(flashSaleId, {
      product_id: Number(productId),
      flash_price: 9999,
      allocated_quantity: 5,
      max_per_user: 1,
    });
    flashSaleItemId = enrolled.id;

    // Scheduled sale is NOT eligible in cart helper or public active listing
    const scheduledSale = await flashSalesApi.getPublicFlashSaleById(flashSaleId);
    assert.strictEqual(
      evaluateFlashSaleEligibility(
        { flash_sale_item_id: flashSaleItemId, unit_price: 9999, quantity: 1 },
        scheduledSale
      ).eligible,
      false
    );

    // Activate via FSM transition helper
    assert.ok(
      getAllowedFlashSaleTransitions("scheduled").some((t) => t.target === "active")
    );
    const activated = await flashSalesApi.updateStatus(flashSaleId, "active");
    assert.strictEqual(activated.status, "active");
  });

  await t.test("Customer reserve -> idempotent checkout -> cancel -> re-reserve -> payment settlement -> admin audit -> logout", async () => {
    // 1. Customer logs in
    await authApi.login({ email: customerEmail, password });

    const liveSale = await flashSalesApi.getPublicFlashSaleById(flashSaleId);
    assert.strictEqual(
      evaluateFlashSaleEligibility(
        { flash_sale_item_id: flashSaleItemId, unit_price: 9999, quantity: 1 },
        liveSale
      ).eligible,
      true
    );

    // 2. Reserve 1 unit -> duplicate reserve exceeds max_per_user (409)
    const resv1 = await flashSalesApi.reserveFlashSaleItem(flashSaleId, flashSaleItemId, {
      quantity: 1,
    });
    assert.ok(resv1.reservation_id);
    assert.strictEqual(resv1.remaining_stock, 4);

    await assert.rejects(
      () => flashSalesApi.reserveFlashSaleItem(flashSaleId, flashSaleItemId, { quantity: 1 }),
      (err) => err instanceof ApiError && err.status === 409
    );

    // 3. Idempotent checkout replay with identical Idempotency-Key returns same order
    const idempKey = generateIdempotencyKey();
    const order1a = await checkoutApi.createOrder({
      reservation_id: resv1.reservation_id,
      idempotencyKey: idempKey,
    });
    createdOrderIds.push(order1a.id);

    const order1b = await checkoutApi.createOrder({
      reservation_id: resv1.reservation_id,
      idempotencyKey: idempKey,
    });
    assert.strictEqual(order1a.id, order1b.id);
    assert.strictEqual(order1a.status, "pending_payment");

    // 4. Customer cancels unpaid order -> releases stock back to 5
    const cancelled = await checkoutApi.cancelOrder(order1a.id);
    assert.strictEqual(cancelled.status, "cancelled");
    assert.strictEqual(derivePaymentScreenState({ order: cancelled }), "cancelled");

    // Wait 2.2s for userPurchaseRateLimiter token bucket (0.5 tokens/sec) to refill 1 token
    await new Promise((resolve) => setTimeout(resolve, 2200));

    // 5. Re-reserve, create order2, create payment intent, verify non-authoritative callback state, then settle
    const resv2 = await flashSalesApi.reserveFlashSaleItem(flashSaleId, flashSaleItemId, {
      quantity: 1,
    });
    const order2 = await checkoutApi.createOrder({
      reservation_id: resv2.reservation_id,
      idempotencyKey: generateIdempotencyKey(),
    });
    createdOrderIds.push(order2.id);

    const intent = await paymentsApi.createPaymentIntent(order2.id);
    assert.ok(intent.payment_intent_id.startsWith("pi_mock_"));

    // Even with redirect hint, order2 stays awaiting_confirmation while status === pending_payment
    assert.strictEqual(
      derivePaymentScreenState({ order: order2, awaitingServerConfirmation: true }),
      "awaiting_confirmation"
    );

    const settled = await paymentsApi.completeSandboxPayment(order2.id, { outcome: "succeeded" });
    assert.strictEqual(settled.order.status, "paid");

    const authoritativeOrder = await checkoutApi.getOrder(order2.id);
    assert.strictEqual(authoritativeOrder.status, "paid");
    assert.strictEqual(derivePaymentScreenState({ order: authoritativeOrder }), "paid");

    // 6. Customer order history returns paid order
    const myOrders = await checkoutApi.listMyOrders({ status: "paid", page: 1, limit: 10 });
    assert.ok(myOrders.orders.some((o) => o.id === order2.id));

    // 7. Admin audits overview + orders -> finds customer order & email
    await authApi.login({ email: adminEmail, password });
    const overview = await adminApi.getOverview();
    assert.ok(overview.orders_by_status.paid >= 1);

    const adminOrders = await adminApi.listOrders({ status: "paid", page: 1, limit: 20 });
    assert.ok(
      adminOrders.orders.some((o) => o.id === order2.id && o.customer_email === customerEmail)
    );

    // 8. Admin ends drop cleanly -> terminal FSM state
    const ended = await flashSalesApi.updateStatus(flashSaleId, "ended");
    assert.strictEqual(ended.status, "ended");
    assert.deepStrictEqual(getAllowedFlashSaleTransitions("ended"), []);

    // 9. Logout-all revokes admin session -> subsequent /me fails 401
    await authApi.logoutAll();
    await assert.rejects(
      () => authApi.getMe(),
      (err) => err instanceof ApiError && err.status === 401
    );

    // 10. Step 76 Full-Stack Auth Enhancement: Forgot-Password OTP Reset + OAuth Profile Fields
    // Trigger OTP request through frontend authApi
    const forgotRes = await authApi.requestPasswordReset({ email: customerEmail });
    assert.ok(forgotRes?.message);

    // Read encrypted OTP stored for async email delivery and verify via frontend authApi
    const otpRecord = await redisClient.hgetall(getResetOtpKey(customerId));
    assert.ok(otpRecord?.otp_ciphertext, "Expected password-reset encrypted OTP challenge in Redis");
    const plainOtp = decryptOtp({
      ciphertext: otpRecord.otp_ciphertext,
      iv: otpRecord.otp_iv,
      authTag: otpRecord.otp_auth_tag,
    });
    assert.match(plainOtp, /^\d{6}$/);

    const verifyRes = await authApi.verifyPasswordResetOtp({
      email: customerEmail,
      otp: plainOtp,
    });
    assert.ok(verifyRes?.resetToken);

    const nextPassword = "FlashCart!UpdatedPassword76";
    const resetRes = await authApi.resetPassword({
      resetToken: verifyRes.resetToken,
      newPassword: nextPassword,
      confirmPassword: nextPassword,
    });
    assert.ok(resetRes?.message);

    // Old password rejected, new password succeeds, and /me reports auth method metadata
    await assert.rejects(
      () => authApi.login({ email: customerEmail, password }),
      (err) => err instanceof ApiError && err.status === 401
    );

    const relogin = await authApi.login({ email: customerEmail, password: nextPassword });
    assert.strictEqual(relogin.user.email, customerEmail);
    const me = await authApi.getMe();
    assert.strictEqual(me.has_password, true);
    assert.deepStrictEqual(me.linked_providers, []);
    assert.strictEqual(
      authApi.getGoogleAuthUrl({ redirectTo: "/account" }),
      `${baseUrl}/api/auth/google?redirect=%2Faccount`
    );
  });
});
