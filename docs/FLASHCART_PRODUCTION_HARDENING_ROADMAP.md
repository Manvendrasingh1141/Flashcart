# FlashCart — Phase N: Production Hardening Roadmap (Steps 63–72)

**Created:** 2026-12-02 (Step 62)  
**Baseline:** Backend Steps 1–44, Frontend Steps 45–61, Final Audit Decision: `D. PRODUCTION DEPLOYMENT BLOCKED`  
**Rule Compliance:** Strictly planning and documentation. Zero application source files modified in Step 62.

---

## 1. Verified Audit Findings & Priority Classification

All 13 prioritized issues were independently verified against live repository files:

| # | Priority | Finding | Verified Code Evidence |
|---|---|---|---|
| 1 | **P0 (Critical)** | Global `express.json()` precedes `paymentRouter`, overriding `express.raw()` for webhook HMAC checks | [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js#L79) vs [payment.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/payment.route.js#L8-L12) |
| 2 | **P0 (Blocker)** | No live payment processor integrated (`MockPaymentGatewayAdapter` + non-prod `/sandbox-complete` only) | [payment-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/payment-gateway.adapter.js), [payment.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/payments/payment.controller.js#L128-L208) |
| 3 | **P1 (High)** | Admin RBAC inferred from email domain (`isAdminEmail`), no persisted role column in `users.users` | [admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js#L9-L13), [users.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/users/users.sql) |
| 4 | **P1 (High)** | `max_per_user` resets 5 minutes after purchase (`PurchaseEligibilityService` dead code; `user_claim` TTL `300s`; partial index ignores `confirmed`) | [purchase-eligibility.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/purchase-eligibility.service.js), [inventory-reservation.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/inventory-reservation.script.js#L68), [reservation.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/reservations/reservation.schema.sql#L42-L44) |
| 5 | **P1 (High)** | PostgreSQL lock-order inversion: `settleSuccessfulPayment` locks `orders -> inventory_reservations`, whereas `expireReservationAndOrder` locks `inventory_reservations -> orders` | [payment.repository.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/repositories/payment.repository.js#L110-L150), [inventory-reservation.repository.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/repositories/inventory-reservation.repository.js#L139-L175) |
| 6 | **P1 (High)** | `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` omits `requireIdempotency()` | [flash-sale.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/flash-sale.route.js#L121-L126) |
| 7 | **P2 (Medium)** | `InventoryReservationService.reserve()` verifies `sale_status === "active"` without verifying `start_time <= NOW() < end_time` | [inventory-reservation.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/inventory-reservation.service.js#L112-L122) |
| 8 | **P2 (Medium)** | Background workers disabled unless `ENABLE_BACKGROUND_WORKERS=true` (`server.js`), unset in `.env` and `"false"` in `.env.example` | [server.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/server.js#L33-L45) |
| 9 | **P2 (Medium)** | `app.js` omits `app.set("trust proxy", ...)`, collapsing IP rate-limit buckets behind reverse proxies | [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js), [rate-limit.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/rate-limit.middleware.js#L50) |
| 10 | **P2 (Medium)** | `.github/workflows/ci.yml` omits `client/` test/build & PG/Redis integration tests; `npm run test:integration` hangs on open BullMQ handles without `--test-force-exit` | [.github/workflows/ci.yml](file:///Users/manvendrasingh/Desktop/FlashCart/.github/workflows/ci.yml), [server/package.json](file:///Users/manvendrasingh/Desktop/FlashCart/server/package.json) |
| 11 | **P1 (High Perf)** | Hot-row lock contention on `flash_sale_items` + default `pg.Pool` (`max: 10`) + 4 serial TX queries serialize winning reservations | [inventory-reservation.repository.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/repositories/inventory-reservation.repository.js#L45-L96), [postgres.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/postgres.js#L4-L9) |
| 12 | **P3 (Scope)** | Catalog bag has no backend checkout (`products` has no stock column; `orders.reservation_id` & `order_items.flash_sale_item_id` are `NOT NULL`) | [product.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/products/product.schema.sql#L42-L60), [order.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/orders/order.schema.sql#L7-L60) |
| 13 | **P3 (Minor UI)** | `ProductImage` SKU badge clips inside compact `/cart` thumbnails (`px-4`); `/cart` mounts trigger duplicate availability fetches | [ProductImage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductImage.jsx#L44-L53), [CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx#L120-L122) |

---

## 2. Mandatory Business Invariants & Multi-Layer Protections

| Invariant | PostgreSQL Enforcement | Redis / Lua Enforcement | Application & Test Enforcement |
|---|---|---|---|
| `reserved_quantity + sold_quantity <= allocated_quantity` | `CHECK (reserved_quantity + sold_quantity <= allocated_quantity)` on `flash_sale_items`; conditional `UPDATE ... WHERE reserved + sold + $1 <= allocated` | Atomic decrement check `if current_stock < requested_qty then ERR_SOLD_OUT` inside single-threaded Lua | `inventory-reservation.test.js`, `flash-sale-benchmark.js` auditing DB vs Redis parity |
| Inventory never negative (`allocated > 0`, `reserved >= 0`, `sold >= 0`) | Column `CHECK` constraints (`flash_sale.schema.sql`); `GREATEST(0, ...)` only paired with `status = 'pending'` guards | Lua decrements strictly when `current_stock >= requested_qty`; release checks `EXISTS resv_key` | Schema constraint tests (`flash-sale-schema.test.js`) |
| A reservation cannot be released twice | Conditional `UPDATE inventory_reservations SET status = 'expired'\|'cancelled' WHERE id = $1 AND status = 'pending'` (`rowCount === 1` wins) | `RELEASE_INVENTORY_LUA` checks `EXISTS resv_key` and executes `DEL resv_key` before adding stock back | `inventory-release-worker.test.js` (duplicate job no-op) |
| Confirmed purchases count toward `max_per_user` for the full item campaign lifetime | Authoritative `SELECT COALESCE(SUM(quantity), 0) FROM inventory_reservations WHERE user_id = $1 AND flash_sale_item_id = $2 AND status IN ('pending', 'confirmed')` inside locked reservation/claim TX | Persistent campaign-scoped Redis claim (`PurchaseEligibilityService` / non-expiring per-campaign hash cleared **only** on expire/cancel, never on `confirmed` settlement) | New Step 65 test: pay -> wait past 300s / expire claim TTL -> repeat attempt MUST return `409 USER_LIMIT_EXCEEDED` |
| Expired reservations never convert into `paid` orders without late-payment handling | `settleSuccessfulPayment` updates `orders WHERE id = $1 AND status = 'pending_payment'`; `rowCount === 0` branches to `_initiateLatePaymentRefund` | Expired BullMQ / reconciliation worker clears `resv_key` | `late-payment-refund.test.js` + Step 66 concurrency race tests |
| Payment success is never trusted solely from browser input | Order & intent transition to `paid` **only** after server verifies cryptographic Razorpay `razorpay_signature` or raw webhook `x-razorpay-signature` and validates `amount` & `currency` against `payment_intents` | Distributed refund lock `lock:payment:refund:*` + outbox events | `payment-webhook.test.js` + Step 70 Razorpay verify & spoof rejection tests |
| Matching `Idempotency-Key` + payload cannot create duplicate reservations or orders | `UNIQUE (reservation_id)` on `orders`; `uq_user_pending_item_reservation` on `inventory_reservations` | `requireIdempotency()` (`NX`/`PX` `IN_FLIGHT`, `RESOLVED` payload hash check -> `422` on mismatch) | `idempotent-checkout.test.js` + Step 66 `POST .../reserve` idempotency tests |
| Admin privileges derive strictly from trusted server RBAC state | `users.users.role` (`customer` \| `admin`) persisted & indexed in DB; public `/register` always creates `customer` | Auth session cache projects DB role cleanly | `authorizeAdmin` rejects any `role !== 'admin'` (even if email matches `@admin.flashcart.com`) in Step 64 tests |
| Background worker retries & crashes are safe | `FOR UPDATE SKIP LOCKED` on outbox, conditional `WHERE status = 'pending'`, stale `'processing'` recovery, `ON CONFLICT` refund deduplication | `lock:*` distributed mutexes, sent markers set **after** SMTP, CAS Lua stock healing | `outbox-publisher.test.js`, `order-notification-worker.test.js`, `inventory-reconciliation.test.js` |
| Flash-sale eligibility holds even if scheduler lags/stops | `end_time > start_time` check constraint + SQL window predicates | `item_meta` caches `start_time` & `end_time` | `InventoryReservationService.reserve()` checks `start_time <= now < end_time` in Step 65 |

---

## 3. Performance & Concurrency Engineering Analysis

### 3.1 Explicit Metric Decomposition (Do Not Conflate 10k Total Requests with 10k RPS)

The existing `10,000`-request benchmark (`BENCH_REQUESTS=10000 BENCH_STOCK=100 BENCH_CONCURRENCY=250`) ran **250 in-flight JS coroutines in a single Node process** directly calling `InventoryReservationService.reserve()` — **NOT** 10,000 simultaneous HTTP connections:

| Metric | 10k/100 Measured (`task-3364`) | 1k/510 Measured (`task-3281`) | Architectural Driver |
|---|---|---|---|
| **Total requests attempted** | `10,000` | `1,000` | Harness loop bound (`BENCH_REQUESTS`) |
| **Max concurrent in-flight** | `250` workers | `1,000` workers | Coroutine pool (`BENCH_CONCURRENCY`) |
| **Aggregate throughput** | `301 req/s` | `6.26 req/s` | Dominated by `99%` fast Redis rejects in Run 1 vs `51%` PG winners in Run 2 |
| **Redis Lua reject P50 / P95** | `2.97 ms` / `5.9 ms` | Tail drowned by PG winners | Local Redis Lua `EVAL` (`SOLD_OUT` exits before PG) |
| **Winner PG TX throughput** | `~3 req/s` (`100` in `33.2s`) | `~3.2 req/s` (`510` in `159.8s`) | **True DB bottleneck**: 1 locked row in `flash_sale_items` + WAN TLS to Neon US-East + `max: 10` pool |
| **HTTP `saleGlobalRateLimiter` (`429`)** | Bypassed (service-level) | Bypassed (service-level) | HTTP layer enforces `capacity: 500`, `200 req/s` ingress shield ([rate-limit.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/rate-limit.middleware.js#L202-L211)) |

### 3.2 Reservation Scaling Architecture Comparison

| Strategy | Durability & Recovery | Consistency & Oversell Risk | Throughput Gain | Complexity & Recommendation |
|---|---|---|---|---|
| **A. Current Synchronous Redis + 4-RTT PG TX** | Immediate PostgreSQL durability before `201` | Exact parity (`0` oversell); row lock serializes winners | Low (`~3–5` winners/s WAN, `~300–800` winners/s VPC) | Baseline (too many PG round-trips inside lock) |
| **B. Optimized Synchronous Single-RTT PG CTE + Explicit Pool (`pg.Pool` tuning / co-located DB)** | **Full synchronous durability before `201`** (no lost accepted wins on Redis crash) | **Zero oversell**: combines `INSERT inventory_reservations` + `UPDATE flash_sale_items` into **1 SQL round-trip (`WITH ins AS (...) UPDATE ...`)**, cutting row lock hold duration by `~4x` | **4x–6x** winner DB speedup within same VPC; preserves immediate `order` creation guarantees | **Recommended for Step 68**: zero architectural risk, keeps synchronous durability guarantee |
| **C. Redis + PG Inventory Bucketing / Partitioning (`N` Stock Sub-Slots per Item)** | Synchronous PostgreSQL durability across `N` independent `flash_sale_item_buckets` rows | Eliminates single-row lock contention (`N=8` splits lock queue 8 ways); requires shard-steal fallback on tail depletion & aggregate sum constraint checks | **5x–8x** DB winner concurrency under heavy win volume | High schema + reconciliation complexity; consider post-Phase N only if VPC CTE bottleneck reappears |
| **D. Asynchronous Queue / Stream Write-Behind** | **Risk if Redis loses write before consumer persists**: returning `201` before PG commit requires multi-AZ sync-replicated WAL/Kafka (`acks=all`) and checkout read-through/flush | Complex edge cases if checkout/reconciler reads DB before lag drains or consumer fails | Highest HTTP throughput (`10,000+` RPS) | **Rejected for FlashCart right now** (single-node Redis cannot uphold synchronous durable financial commitments without WAL queue infrastructure) |

> **Policy Rule:** Do **not** raise or disable `flashSalePurchaseRateLimiter` artificially just to inflate HTTP load numbers; keep documented ingress caps and report `429` shed counts transparently alongside concurrency results.

---

## 4. Payment Provider Decision: Razorpay Standard Checkout — TEST MODE ONLY

### 4.1 Existing Adapter Inspection
[payment-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/payment-gateway.adapter.js) defines `MockPaymentGatewayAdapter` with:
- `createPaymentIntent({ amount, currency, orderId, userId })` -> `{ paymentIntentId, clientSecret, amount, currency, status, orderId, userId }`
- `refundPaymentIntent({ paymentIntentId, amount, currency, reason })` -> `{ refundId, paymentIntentId, amount, currency, reason, status }`
- `constructWebhookEvent(payloadString, signature)` -> verified event payload

### 4.2 Target Step 70 Architecture (No Stripe; Preserve Mock Adapter for Tests)
1. **Provider Factory & Base Interface**:
   - Export `PaymentGatewayAdapter` contract and keep `MockPaymentGatewayAdapter` untouched for `tests/unit` & fast `tests/integration` tests.
   - Add `RazorpayPaymentGatewayAdapter` using official Razorpay REST / `razorpay` SDK (**Test Mode `rzp_test_*`** only).
   - Select adapter dynamically cleanly (`RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET` -> `RazorpayPaymentGatewayAdapter`, otherwise fallback only in `test`/mock runs, failing fast in `production` if configured to Razorpay without keys).
2. **Database & API Mapping**:
   - **Schema additions (`payments/razorpay.schema.sql` in `MIGRATION_ORDER`)**:
     - On `payment_intents`: add `provider VARCHAR(32) NOT NULL DEFAULT 'mock'`, nullable `provider_order_id VARCHAR(120)`, `provider_payment_id VARCHAR(120)`, `metadata JSONB`. (Keep `payment_intents.id` as internal/gateway key or `rzp_ord_*` order ID consistently — clean mapping: `createPaymentIntent` creates a Razorpay Order (`orders.create({ amount: Math.round(Number(order.total_amount) * 100), currency: order.currency, receipt: order.id })`) where `gatewayResult.paymentIntentId = razorpayOrder.id` and `provider = 'razorpay'`).
     - Note `client_secret` on `payment_intents` becomes nullable or stores a safe opaque client reference/order token (never exposing `RAZORPAY_KEY_SECRET`!).
   - **API Response to Frontend (`POST /api/v1/payments/orders/:orderId/payment-intent`)**:
     - Returns `{ provider: 'razorpay' | 'mock', payment_intent_id, provider_order_id, amount, amount_minor, currency, key_id: config.RAZORPAY_KEY_ID, status, order_id }` (browser gets **only** public `RAZORPAY_KEY_ID` + Razorpay `order_id`, **never** `RAZORPAY_KEY_SECRET` or `RAZORPAY_WEBHOOK_SECRET`).
   - **Browser Verification Endpoint (`POST /api/v1/payments/orders/:orderId/razorpay/verify`)**:
     - Authenticated owner submits `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }`.
     - Server fetches authoritative `payment_intents` + `orders` from PostgreSQL (never trusting client amount/status), verifies `HMAC-SHA256("${razorpay_order_id}|${razorpay_payment_id}", RAZORPAY_KEY_SECRET)` via `crypto.timingSafeEqual`, optionally verifies Razorpay order/payment fetch or proceeds identically through `PaymentService.handlePaymentSuccess(razorpay_order_id, { expectedAmount, expectedCurrency })`.
   - **Webhook Endpoint (`POST /api/v1/payments/webhook`)**:
     - Reads raw HTTP request Buffer preserved **before** `express.json()` and verifies header `x-razorpay-signature` using `crypto.timingSafeEqual` against `HMAC-SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)`.
     - Handles:
       - `payment.captured` (or `order.paid`): maps `payload.payment.entity.order_id` + converts `payload.payment.entity.amount / 100` -> `PaymentService.handlePaymentSuccess(...)` -> settles order OR triggers automated Razorpay refund if reservation expired/cancelled (`_initiateLatePaymentRefund` calls `razorpay.payments.refund(provider_payment_id, { amount, notes })`).
       - `payment.failed`: extracts `order_id` -> `PaymentService.handlePaymentFailure(...)`.
     - Records `event.id` / `x-razorpay-event-id` in `processed_webhooks` (`provider = 'razorpay'`) for strict idempotency so duplicate verify + webhook calls settle **once**.
   - **Frontend Checkout Flow ([PaymentPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/PaymentPage.jsx))**:
     - Dynamically loads `https://checkout.razorpay.com/v1/checkout.js`.
     - Launches `new window.Razorpay({ key: intent.key_id, order_id: intent.provider_order_id, amount: intent.amount_minor, currency: intent.currency, handler, modal: { ondismiss } })`.
     - Calls `/razorpay/verify` in `handler` and polls authoritative `GET /api/v1/checkout/:orderId` (`paid` / `refunded` / `expired` / `cancelled`).
     - Sandbox panel (`sandboxComplete`) renders **only** when `provider === 'mock'` (dev/test fallback).

### 4.3 Required Environment Variables (Placeholders Only)
```env
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
RAZORPAY_MODE=test
```

---

## 5. Corrective Engineering Roadmap (Steps 63–72)

Ordered strictly: **Security & Correctness -> Observability/Ops/CI -> Concurrency Optimization -> State Machine Pre-Check -> Razorpay Test Mode -> Frontend Polish -> Full Re-Audit**.

### Step 63 — Webhook Raw-Body Capture, Proxy Trust & Webhook Signature Timing Safety
- **Objective**: Preserve untouched raw HTTP bytes (`req.rawBody`) before `express.json()` parses payloads so HMAC signatures verify exact wire bytes; enforce `crypto.timingSafeEqual`; configure `TRUST_PROXY` cleanly for load-balanced `req.ip` rate limiting. *(Independent; prerequisite for Step 70).*
- **Existing Files**: `server/src/app.js`, `server/src/routes/payment.route.js`, `server/src/controllers/payments/payment.controller.js`, `server/src/adapters/payment-gateway.adapter.js`, `server/src/configs/env.js`.
- **Files to Modify**: `server/src/app.js`, `server/src/controllers/payments/payment.controller.js`, `server/src/adapters/payment-gateway.adapter.js`, `server/src/configs/env.js`, `server/.env.example`.
- **DB / Redis Changes**: None.
- **API Impact**: None on JSON endpoints; webhook verification now checks `req.rawBody` bytes (fixing silent re-serialization mutation).
- **Security**: Eliminates timing side-channel (`timingSafeEqual`) and X-Forwarded-For spoofing (`TRUST_PROXY` hop count / boolean validation).
- **Failure Scenarios**: Missing raw body returns `400`; altered whitespace/key order fails HMAC `401`.
- **Tests Required**: Update `payment-webhook.test.js` with out-of-order/pretty-printed JSON webhook signatures + spoofed proxy header unit test.
- **Rollback**: Revert middleware hook cleanly (`app.js`).

### Step 64 — Database Role-Based Admin Authorization (`users.users.role`)
- **Objective**: Replace email-domain privilege inference (`isAdminEmail`) with an explicit PostgreSQL `role` column (`'customer' | 'admin'`), propagating `role` / `is_admin` from durable DB state across login, refresh, `/me`, `authMiddleware`, and `authorizeAdmin`. *(Independent).*
- **Existing Files**: `server/src/schema/users/users.sql`, `server/scripts/migrate.js`, `server/src/middlewares/admin-auth.middleware.js`, `server/src/middlewares/access.middleware.js`, `server/src/controllers/users/auth.controller.js`, `server/src/controllers/users/register.controller.js`.
- **Files to Modify**: New idempotent migration `server/src/schema/users/002_user_roles.sql` (`MIGRATION_ORDER`), `server/scripts/migrate.js`, `admin-auth.middleware.js`, `access.middleware.js`, `auth.controller.js`, `register.controller.js`, `server/tests/integration/*.js` seeding admin roles explicitly.
- **DB Migration**: `ALTER TABLE users.users ADD COLUMN IF NOT EXISTS role VARCHAR(24) NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin'));` + backfill/admin seed script (`scripts/promote-admin.js`).
- **Redis Changes**: Cache `role` alongside `account_status` in `auth:user:<userId>`.
- **API / Security**: Public `/register` hardcodes `role = 'customer'`. Even `@admin.flashcart.com` signups receive `customer` unless promoted in DB.
- **Tests Required**: Non-admin email promoted -> `200` on `/admin`; `@admin.flashcart.com` non-promoted account -> `403` on `/admin` and `/api/v1/admin/*`.
- **Rollback**: Retain migration backward-compatible (`DEFAULT 'customer'`); revert middleware to prior branch only in non-prod.

### Step 65 — Lifetime Per-User `max_per_user` Enforcement & Authoritative Window Checks
- **Objective**: Fix the 300s Redis TTL quota reset bug and enforce campaign `start_time <= NOW() < end_time` inside `InventoryReservationService.reserve()` independent of scheduler ticks. *(Independent, runs before Step 66/70).*
- **Existing Files**: `server/src/services/inventory-reservation.service.js`, `server/src/redis-scripts/inventory-reservation.script.js`, `server/src/repositories/inventory-reservation.repository.js`, `server/src/services/purchase-eligibility.service.js`, `server/src/repositories/payment.repository.js`, `server/src/services/order.service.js`.
- **Files to Modify**: New partial index migration `server/src/schema/reservations/002_user_claim_index.sql`, `server/scripts/migrate.js`, `inventory-reservation.script.js`, `inventory-reservation.service.js`, `inventory-reservation.repository.js` (and remove unused/duplicate code cleanly or integrate `PurchaseEligibilityService`).
- **DB / Redis Changes**:
  - Index on `inventory_reservations (user_id, flash_sale_item_id) WHERE status IN ('pending', 'confirmed')`.
  - Redis `user_claim` key uses campaign lifetime (`end_time - now + buffer`, NOT 300s `lease_ttl`!), initialized/hydrated from DB confirmed+pending count on cache miss, decremented **only** on explicit expiry/cancel/rollback (preserving quota on `confirmed` settlement!).
  - Inside `InventoryReservationRepository.createReservation` (PG TX), double-check `SUM(quantity)` for `(user_id, flash_sale_item_id)` in `('pending', 'confirmed') <= max_per_user` atomically.
- **Failure Scenarios**: Paid shopper waits > 300s (or Redis restarts) -> Redis miss rehydrates `user_claim` from PostgreSQL -> second purchase rejected with `409 USER_LIMIT_EXCEEDED`. Cancelled/expired hold decrements quota allowing retry.
- **Tests Required**: New integration tests proving post-settlement + post-300s re-purchase is blocked (`409`), post-Redis-flush rehydration blocks repeat purchase, and expired/pre-start campaign returns `400/409` even with scheduler paused.
- **Rollback**: Revert Lua + repository quota guard.

### Step 66 — Canonical PG Transaction Lock Order & Reservation `Idempotency-Key`
- **Objective**: Eliminate `40P01` deadlock risk between `settleSuccessfulPayment` and `expireReservationAndOrder`; enforce `requireIdempotency()` on `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` across backend & frontend. *(Depends on Step 65).*
- **Existing Files**: `server/src/repositories/payment.repository.js`, `server/src/repositories/inventory-reservation.repository.js`, `server/src/routes/flash-sale.route.js`, `server/src/controllers/flash-sales/flash-sale.controller.js`, `client/src/api/flashSales.api.js`, `client/src/pages/customer/CheckoutPage.jsx`.
- **Files to Modify**: `payment.repository.js`, `inventory-reservation.repository.js`, `flash-sale.route.js`, `flashSales.api.js`, `CheckoutPage.jsx`.
- **Lock Order Standard**: Both settlement and expiry lock strictly: **`inventory_reservations` (`FOR UPDATE`) -> `orders` (`FOR UPDATE`) -> `flash_sale_items` (`FOR UPDATE`)**.
- **API Impact**: `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` requires `Idempotency-Key` header (>=8 chars) matching `/checkout`. Frontend sends key tied to pending reserve attempt.
- **Tests Required**: Parallel settle + expire promise race test (zero `40P01` deadlocks, strictly one terminal outcome); duplicate `POST .../reserve` with same `Idempotency-Key` returns cached `201` (`X-Cache-Idempotency: HIT`) and does not consume extra stock.
- **Rollback**: Revert route middleware + TX lock ordering.

### Step 67 — Worker Process Guarantees, Queue Teardown Hygiene & Full-Stack CI
- **Objective**: Resolve integration runner handle leaks (lazy/explicit BullMQ teardown so `npm run test:integration` exits `0` cleanly without forcing), surface worker liveness/config clearly, and expand GitHub Actions CI to cover `client` tests/build and PG/Redis integration tests. *(Independent).*
- **Existing Files**: `server/server.js`, `server/package.json`, `server/src/queues/*.js`, `server/.env.example`, `.github/workflows/ci.yml`.
- **Files to Modify**: `server/src/queues/*`, `server/tests/integration/*.js` (ensure `after()` closes queues), `.github/workflows/ci.yml`, `server/.env.example`.
- **CI Impact**: `.github/workflows/ci.yml` adds `postgres:16` + `redis:7` service containers for server integration suite + `client` job running `npm ci && npm test && npm run build`.
- **Tests Required**: `cd server && npm run test:integration` exits `0` cleanly without `--test-force-exit`; full CI pipeline validation.

### Step 68 — Inventory Hot-Row Contention Optimization & DB Pool Tuning
- **Objective**: Cut winning reservation PostgreSQL lock-hold duration by collapsing serial TX statements into 1 single round-trip CTE (`INSERT inventory_reservations` + conditional `UPDATE flash_sale_items` returning both), configure explicit bounded `pg.Pool` tuning (`PG_POOL_MAX`, `connectionTimeoutMillis`, `idleTimeoutMillis`), and benchmark fairly in co-located + local environments. *(Depends on Steps 65–66).*
- **Existing Files**: `server/src/configs/postgres.js`, `server/src/configs/env.js`, `server/src/repositories/inventory-reservation.repository.js`, `server/scripts/flash-sale-benchmark.js`.
- **Files to Modify**: `postgres.js`, `env.js`, `inventory-reservation.repository.js`, optionally `flash-sale-benchmark.js` + add controlled HTTP-layer load test (`scripts/http-sale-load.js`).
- **Expected Gain**: Collapses TX round-trips inside row lock from 4 (`BEGIN -> INSERT -> UPDATE -> COMMIT`) to minimal SQL calls (or `BEGIN; WITH ins... UPDATE...; COMMIT;` pipelined / single CTE), preserving 100% synchronous PostgreSQL durability without relaxing oversell or rate-limit invariants.
- **Tests Required**: Before/after latency comparison separating Redis fast-reject latency, winning DB commit latency, `429` shed rates, and HTTP-level multi-user load.

### Step 69 — Pre-Gateway Order & Payment State-Machine Hardening Check
- **Objective**: Exhaustively test and verify all order/intent/reservation state transitions (`pending_payment -> paid | cancelled | expired | refunded`) under concurrent retries, late captures, and reconciliation sweeps **before** swapping gateway adapters in Step 70. *(Depends on Steps 63–68).*
- **Files to Modify**: Integration test suite `tests/integration/order-payment-fsm.test.js` (no runtime changes unless edge bugs found).
- **Tests Required**: Verify terminal immutability (`paid` cannot become `cancelled`/`expired`; `refunded` idempotency; payment amount/currency mismatch always rejected).

### Step 70 — Razorpay Standard Checkout Integration (TEST MODE ONLY)
- **Objective**: Implement `RazorpayPaymentGatewayAdapter` (`orders.create`, checkout `razorpay_signature` verification, raw `x-razorpay-signature` webhook processing, late-payment `payments.refund`), keeping `MockPaymentGatewayAdapter` for deterministic offline/CI tests, and wire official Razorpay Checkout popup into `PaymentPage.jsx`. *(Depends strictly on Steps 63–69).*
- **Existing Files**: `server/package.json`, `server/src/configs/env.js`, `server/src/adapters/payment-gateway.adapter.js`, `server/src/services/payment.service.js`, `server/src/controllers/payments/payment.controller.js`, `server/src/routes/payment.route.js`, `server/src/schema/payments/payment.schema.sql`, `client/src/api/payments.api.js`, `client/src/pages/customer/PaymentPage.jsx`.
- **Files to Create / Modify**:
  - New `server/src/adapters/razorpay-gateway.adapter.js` (`razorpay` SDK dependency in `server/package.json`).
  - Migration `server/src/schema/payments/002_razorpay_fields.sql` adding `provider`, `provider_order_id`, `provider_payment_id` on `payment_intents` + `MIGRATION_ORDER`.
  - `server/src/configs/env.js` & `server/.env.example`: add `RAZORPAY_KEY_ID=`, `RAZORPAY_KEY_SECRET=`, `RAZORPAY_WEBHOOK_SECRET=`, `RAZORPAY_MODE=test` (validating `RAZORPAY_MODE=test` unless explicit live mode).
  - `payment.route.js` & `payment.controller.js`: add `POST /api/v1/payments/orders/:orderId/razorpay/verify`, update `createIntent` & `handleWebhook` to support `x-razorpay-signature` (`payment.captured`, `payment.failed`).
  - `client/src/api/payments.api.js` & `client/src/pages/customer/PaymentPage.jsx`: integrate `https://checkout.razorpay.com/v1/checkout.js` modal cleanly alongside existing server status polling.
- **Security**: Only `RAZORPAY_KEY_ID` + `provider_order_id` reach browser; `RAZORPAY_KEY_SECRET` & `RAZORPAY_WEBHOOK_SECRET` stay strictly server-side; all signatures checked with `crypto.timingSafeEqual`; amount/currency validated strictly against `payment_intents` in PostgreSQL (converting paise `amount * 100` <-> INR).
- **Tests Required**: Unit tests with mocked Razorpay SDK client (`orders.create`, `refund`, HMAC signature checks valid/invalid/tampered amount/duplicate webhook/late capture after 5-min expiry) + optional manual Razorpay Test Mode card/UPI verification via Checkout popup.
- **Rollback**: Flip gateway factory cleanly back to `MockPaymentGatewayAdapter` without dropping DB columns.

### Step 71 — Frontend Bag Polish, StrictMode Fetch Deduplication & Scope Alignment
- **Objective**: Resolve minor `/cart` UI issues and finalize product scope for non-flash-sale items (remove ambiguous "Add to Bag" on catalog pages OR keep labeled saved watchlist without cart confusion). *(Independent frontend cleanup; run before Step 72).*
- **Existing Files**: `client/src/components/domain/ProductImage.jsx`, `client/src/pages/public/CartPage.jsx`, `client/src/pages/public/ProductDetailPage.jsx`.
- **Fixes**: Adjust `ProductImage` compact fallback text truncation (`truncate max-w-full px-1.5` when `aspectClass` is small square) so SKU never clips vertically; eliminate redundant mount verification fetches on `/cart` via React Query (`useQueries`); clean stale lines in `api-endpoint-inventory.md`.
- **Tests Required**: `cd client && npm test && npm run build` + browser verification on Desktop & Mobile `/cart`.

### Step 72 — Final Production-Hardening Verification & Updated Sign-Off Audit
- **Objective**: Re-run full backend unit + integration suites (without `--test-force-exit`), HTTP concurrency & Razorpay Test Mode end-to-end journeys in live browser, update `docs/FLASHCART_FINAL_REQUIREMENTS_AUDIT.md`, and issue updated readiness decision. *(Depends on Steps 63–71).*
- **Status (`2026-12-02`)**: **COMPLETED** — Full final engineering audit and Go/No-Go sign-off published in [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md).

---

## 6. Dependency & Parallelism Graph

```text
Step 63 (Raw Webhook + Proxy) ──┐
Step 64 (DB Admin Role RBAC)  ──┼──► Step 69 (FSM Check) ──► Step 70 (Razorpay Test Mode) ──┐
Step 65 (Quota + Window) ──► Step 66 (Lock Order + /reserve Idemp) ──► Step 68 (DB Pool/CTE) ┼─► Step 72
Step 67 (Workers + Queue + CI) ──────────────────────────────────────────────────────────────┤
Step 71 (Frontend Cart Polish & Dedupe) ─────────────────────────────────────────────────────┘
```
