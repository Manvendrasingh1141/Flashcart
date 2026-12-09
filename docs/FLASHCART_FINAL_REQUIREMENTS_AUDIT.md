# FlashCart — Final Flash-Sale Scenario Requirements Audit

**Audit Date:** 2026-12-02  
**Scope:** Full repository audit across backend (`server/`), frontend (`client/`), PostgreSQL schemas (`server/src/schema/`), Redis Lua scripts (`server/src/redis-scripts/`), background workers (`server/src/workers/`), CI/Docker config, tests, and documentation (`docs/`).  
**Audit Rule Compliance:** No application source code was modified during this audit. All claims are grounded strictly in inspected source files and executed tool/test/browser outputs. No secrets or credentials are exposed.

---

## 1. Executive Summary

FlashCart implements a substantial, well-structured transactional flash-sale engineering stack across development: Redis Lua atomic stock decrements backed by durable PostgreSQL transactions (`CHECK` constraints + partial unique indexes), `Idempotency-Key` checkout protection, HMAC webhook signature checking (for mock payloads), automated late-payment refund workflows, transactional outbox relay, BullMQ reservation expiry + email notification workers, scheduled reconciliation with Compare-And-Swap (CAS) Redis healing, and a React 19 + Vite SPA covering storefront, customer account, checkout/payment polling, and admin management.

However, independent end-to-end verification uncovered **critical functional defects, scalability limits, and production blockers** that prevent declaring the system production-ready today:

1. **Per-User Purchase Limit Reset Defect (`HIGH`)**: `PurchaseEligibilityService` (7-day claim tracking) is dead code never invoked by `InventoryReservationService.reserve()`. Instead, `RESERVE_INVENTORY_LUA` stores `user_claim` with a **300-second (5-minute) TTL**, and PostgreSQL's unique index (`uq_user_pending_item_reservation`) only constrains `status = 'pending'`. After a customer pays (`status = 'confirmed'`) and 5 minutes pass, they can reserve and purchase the same item again past `max_per_user`.
2. **Webhook Raw Body Parsing Bug (`CRITICAL`)**: `app.use(express.json())` runs globally before `paymentRouter` (`server/src/app.js`), rendering `express.raw({ type: "application/json" })` in `server/src/routes/payment.route.js` ineffective and falling back to `JSON.stringify(req.body)`. Real payment gateway webhooks requiring exact raw-byte HMAC signatures would fail verification.
3. **Mock-Only Payment Processing (`BLOCKER`)**: Only `MockPaymentGatewayAdapter` + non-production `POST /api/v1/payments/orders/:orderId/sandbox-complete` exist. No live gateway (Stripe/Razorpay) is integrated.
4. **10,000 req/s Peak Target Not Met (`BLOCKER`)**: Synchronous single-row PostgreSQL locks (`UPDATE flash_sale_items`) in the reservation hot path + default `pg.Pool` (`max: 10`) serialized winning writes at `6.26 req/s` (`max: 159.8s`) for `1000/510` and `301 req/s` (`max: 33.2s`, 99% Lua rejections) for `10000/100` against remote Neon PostgreSQL. HTTP load is also capped at `200 req/s` (`capacity: 500`) per sale by `saleGlobalRateLimiter`, and `app.js` lacks `trust proxy`.
5. **Security & Operational Blockers (`BLOCKER`)**: Admin authorization relies on email domain matching (`isAdminEmail`) instead of a DB role column; workers default off (`ENABLE_BACKGROUND_WORKERS` unset); `orders`/`inventory_reservations` lock order differs between settlement and expiry (`40P01` deadlock risk); CI omits frontend checks and integration suites.

**Final Decision:** **`D. PRODUCTION DEPLOYMENT BLOCKED`** *(Functionally complete for local sandbox demonstration, but blocked for production deployment and strict 10k RPS / payment / per-user quota guarantees).*

---

## 2. Original Flash-Sale Scenario and Requirements

| # | Original Scenario Requirement | Audit Outcome | Notes |
|---|---|---|---|
| 1 | Admin creates a flash sale | **PASS** | `POST /api/v1/admin/flash-sales` & `AdminFlashSalesPage` |
| 2 | Admin adds products, sale prices, quantities, limits, start/end times | **PASS** | Validated in backend (`flash-sale.validator.js`, `flash-sale.service.js`) & UI |
| 3 | Flash sale activates according to schedule | **PARTIAL** | Works when `ENABLE_BACKGROUND_WORKERS=true` (`flashSaleScheduler`); off by default in `.env.example` / local dev |
| 4 | Multiple customers compete for limited-stock item | **PARTIAL** | Verified in browser, integration suites, and service-level benchmark (`10,000` calls); HTTP multi-instance load not run |
| 5 | Application applies appropriate rate limits | **PARTIAL** | Implemented & tested in Redis; lacks Express `trust proxy` behind load balancers |
| 6 | Customer purchase request reserves inventory atomically | **PASS** | Redis Lua + PostgreSQL TX + compensating Lua rollback |
| 7 | Pending order is created | **PASS** | `POST /api/v1/checkout` with `Idempotency-Key` |
| 8 | Customer gets 5-minute window to complete payment | **PASS** | Server `DEFAULT_LEASE_TTL_SECONDS = 300`, persisted `expires_at`, live UI timer |
| 9 | Successful payment confirms order & converts reserved to sold | **PARTIAL** | Works cleanly via signed webhook & `/sandbox-complete`; real payment provider absent |
| 10 | Failed, cancelled, or expired payments release reserved inventory | **PASS** | Verified across `order-cancellation`, `inventory-release-worker`, `inventory-reconciliation` |
| 11 | Duplicate requests, webhooks, concurrent requests do not corrupt state | **PARTIAL** | Checkout & webhooks idempotent; `/reserve` lacks `requireIdempotency()`; settlement vs expiry lock order inverted |
| 12 | System prevents overselling | **PASS** | Zero oversell proved under DB `CHECK (reserved + sold <= allocated)` + Redis Lua + 10k/1k benchmarks |
| 13 | Background workers reliably process expiry and async ops | **PARTIAL** | Tested via worker unit/integration invocation; disabled unless `ENABLE_BACKGROUND_WORKERS=true` |
| 14 | Reconciliation recovers from partial failures and inconsistencies | **PASS** | CAS Redis heal, DB drift repair, overdue sweep verified in `inventory-reconciliation.test.js` |
| 15 | Frontend provides complete customer & admin experience connected to backend | **PARTIAL** | Storefront, flash drop reserve/checkout/sandbox-pay, account & admin connected; regular catalog cart cannot checkout |

---

## 3. Architecture Overview

- **Frontend (`client/`)**: React 19, Vite 8 (`:5173` dev proxy for `/api` and `/health`), Tailwind CSS v4, React Router v7, TanStack Query, Axios (`withCredentials: true`, in-memory `accessToken`, single-flight `refreshSessionSingleFlight`), non-sensitive `localStorage` session hint (`flashcart_has_session`) and cart persistence (`CartProvider`). Code-splits admin shell (`/admin/*`).
- **Backend API (`server/`)**: Node.js + Express 5 (`:3001`), PostgreSQL (`pg` pool connecting to Neon/local PG), Redis (`ioredis` running atomic Lua scripts + BullMQ), Prometheus (`/metrics`), liveness/readiness probes (`/health/live`, `/health/ready`).
- **Async Workers (`server/src/workers/`)**: Enabled conditionally in `server/server.js` via `ENABLE_BACKGROUND_WORKERS=true`:
  - `FlashSaleSchedulerService` (10s cluster-locked sweep for `scheduled -> active` and `active/paused -> ended`).
  - `InventoryReleaseWorker` (BullMQ `"reservation-expiry"`, concurrency `5`).
  - `InventoryReconciliationWorker` (30s cluster-locked overdue sweep + PostgreSQL drift repair + Redis CAS).
  - `OutboxPublisherWorker` (2s poll via `FOR UPDATE SKIP LOCKED`, relays `outbox_events` -> BullMQ `"domain-events"`).
  - `OrderNotificationWorker` (BullMQ `"domain-events"`, Redis idempotency marker + HTML emails via `nodemailer`).

---

## 4. Requirement-by-Requirement Verification

### 4.1 Flash-Sale Management Audit (Section 2)

| Capability | Verification Detail | Files & Tests |
|---|---|---|
| Create flash sale & enroll eligible products | Admin creates campaigns (`scheduled` or `active`) with optional items; validates `product.status === 'active'`, `0 < flash_price < regular_price`, `allocated_quantity > 0`, `1 <= max_per_user <= allocated_quantity`, non-overlapping windows (`OVERLAPS`). | [flash-sale.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/flash-sale.service.js), [flash-sale.validator.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/validators/flash-sale.validator.js), [flash_sale.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/flash-sales/flash_sale.schema.sql), `flash-sale-admin.test.js` (11/11 passed) |
| Lifecycle FSM, concurrency & invalid transitions | `ALLOWED_TRANSITIONS` (`scheduled->active/cancelled`, `active->paused/ended/cancelled`, `paused->active/ended/cancelled`); `ended` and `cancelled` are terminal (`409`). Atomic conditional SQL `UPDATE ... WHERE status = ANY(...)` handles 10 concurrent transitions cleanly. | [flash-sale.repository.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/repositories/flash-sale.repository.js), `flash-sale-lifecycle.test.js` (6/6 passed) |
| Scheduled activation & expiration | `FlashSaleSchedulerService` acquires Redis cluster lock and transitions `start_time <= NOW()` and `end_time <= NOW()` + purges Redis caches. | [flash-sale-scheduler.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/flash-sale-scheduler.service.js), `flash-sale-scheduler.test.js` (6/6 passed) |
| Public visibility & admin protection | Public discovery (`GET /api/v1/flash-sales`, `/:id`) uses Redis Cache-Aside + stampede lock (`lock:flashsale:detail:*`). Admin endpoints require `adminAuthMiddleware` + `authorizeAdmin` (`401`/`403` enforced). | [flash-sale.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/flash-sale.route.js), [admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js) |
| **Remaining Gap** | `InventoryReservationService.reserve()` checks `sale_status === 'active'` only, not `end_time > NOW()` — if `ENABLE_BACKGROUND_WORKERS` is false or scheduler lags, expired-clock `active` sales still accept reservations. | [inventory-reservation.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/inventory-reservation.service.js#L112-L122) |

---

## 5. Rate-Limiting Audit (Section 3)

Implemented in [rate-limit.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/rate-limit.middleware.js) and [distributed-rate-limit.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/distributed-rate-limit.script.js):

- **Atomic Distributed Token Bucket**: Single Redis Lua `EVAL` using Redis authoritative `TIME` (avoiding Node clock drift), setting hash key TTL (`ceil(capacity / refill) + 60`).
- **Tiers Audited**:
  - `publicRateLimiter` (`capacity: 30`, `10/s`, `failMode: "open"`) on `/api/v1/{categories,products,flash-sales,orders,checkout,payments}`.
  - `adminRateLimiter` (`capacity: 50`, `10/s`, `failMode: "open"`) on `/api/v1/admin*`.
  - `authIpRateLimiter` (`capacity: 20`, `0.33/s`, `failMode: "open"`) on all `/api/auth/*`.
  - `loginIdentityRateLimiter` (`capacity: 5`, `0.05/s`, `failMode: "closed"`, hashed `email:<email>`) on `POST /api/auth/login`.
  - `otpSendRateLimiter` (`capacity: 3`, `0.01/s`, `failMode: "closed"`) & `otpVerifyRateLimiter` (`capacity: 5`, `0.03/s`, `failMode: "closed"`) on OTP endpoints.
  - `flashSalePurchaseRateLimiter` = `[saleGlobalRateLimiter (cap: 500, 200/s, fail-closed), userPurchaseRateLimiter (cap: 2, 0.5/s, fail-closed)]` on `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve`.
- **Headers & PII Protection**: Returns `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After` (on `429`), and SHA-256 (`slice(0, 32)`) hashes identifiers (`hashIdentifier`) so emails/IPs never appear verbatim in Redis keys.
- **Multi-Instance Coordination**: Verified across simulated instances in `distributed-rate-limit.test.js` (`3/3` passed) and `auth-rate-limit.test.js` (`2/2` passed).
- **Gaps**:
  1. `app.js` does not configure `app.set("trust proxy", ...)`: behind a reverse proxy/load balancer, `req.ip` resolves to the proxy address unless forwarded headers are trusted.
  2. `public`, `admin`, and `authIp` limiters use default `keyGenerator` (`req.user?.user_id || req.ip`), meaning unauthenticated anonymous traffic shares IP buckets, while `auth_ip` (`req.ip`) shares NAT IPs.

### Distinction of Core Mechanisms (Independent Verification)

1. **Rate Limiting**: Request velocity governor (`429 RATE_LIMIT_EXCEEDED`) using Redis Token Bucket Lua (`distributed-rate-limit.script.js`). Protects API/CPU/Redis ingress before business execution.
2. **Per-User Purchase Limits**: Business entitlement cap (`max_per_user`) per campaign item (`409 USER_LIMIT_EXCEEDED`). Independently designed in `PurchaseEligibilityService`, but **incompletely wired** in `InventoryReservationService` (300s claim TTL defect).
3. **Idempotency**: Safe duplicate-request replay (`requireIdempotency()` via `Idempotency-Key` in `flashcart:idempotency:<user>:<key>` with body SHA-256 tamper rejection `422`). Applied to `POST /api/v1/checkout`, **omitted** on `POST .../reserve`.
4. **Inventory Reservation**: Time-bounded atomic stock allocation (`RESERVE_INVENTORY_LUA` + PostgreSQL `inventory_reservations` + `flash_sale_items.reserved_quantity`).

---

## 6. Inventory Correctness and Overselling Prevention (Section 4)

### Multi-Layer Enforcement Model
1. **Layer 1 — Redis Atomic Gate (`RESERVE_INVENTORY_LUA`)** ([inventory-reservation.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/inventory-reservation.script.js)): Runs single-threaded inside Redis `EVAL` checking: (a) duplicate reservation key existence (`ERR_RESERVATION_EXISTS`), (b) initialized stock (`ERR_STOCK_NOT_INITIALIZED` -> lazy DB warm), (c) `current_stock >= requested_qty` (`ERR_SOLD_OUT`), and (d) `current_claim + requested_qty <= max_per_user`. Atomically decrements stock and sets `resv_key` + `user_claim_key` with `lease_ttl = 300s`.
2. **Layer 2 — PostgreSQL Durable Transaction & Relational Invariants** ([inventory-reservation.repository.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/repositories/inventory-reservation.repository.js), [flash_sale.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/flash-sales/flash_sale.schema.sql), [reservation.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/reservations/reservation.schema.sql)):
   - `INSERT INTO inventory_reservations` guarded by partial unique index `uq_user_pending_item_reservation` (`WHERE status = 'pending'`).
   - Conditional `UPDATE flash_sale_items SET reserved_quantity = reserved_quantity + $1 WHERE id = $2 AND reserved_quantity + sold_quantity + $1 <= allocated_quantity`.
   - Schema-level check constraints: `reserved_quantity >= 0`, `sold_quantity >= 0`, `CHECK (reserved_quantity + sold_quantity <= allocated_quantity)`.
3. **Layer 3 — Compensating Rollback & Recovery**: If PostgreSQL TX fails (`23505` duplicate or DB error), `catch` runs `RELEASE_INVENTORY_LUA` to delete `resv_key` (guarding against double-release), decrement `user_claim_key`, and restore Redis stock. If Redis loses state/restarts, `warmStock` or `InventoryReconciliationWorker` CAS recalculates `allocated - reserved - sold` from PostgreSQL.

### Defects Discovered
1. **Per-User Limit Expiration After 5 Minutes (`HIGH`)**: `RESERVE_INVENTORY_LUA` sets `EX lease_ttl` (`300s`) on `flashcart:flashsale:user_claim:<item_id>:<user_id>`. Once a reservation transitions from `pending` to `confirmed` (paid) and 300s elapse, Redis expires `user_claim_key`, `uq_user_pending_item_reservation` ignores `confirmed` rows, and `PurchaseEligibilityService` (7-day quota hash) is never called anywhere in `server/src/`. A customer can bypass `max_per_user` after 5 minutes.
2. **No DB-Only Fallback on Total Redis Outage**: If Redis is completely down, `InventoryReservationService.reserve` fails before reaching PostgreSQL (`500`).

---

## 7. Five-Minute Reservation Lifecycle (Section 5)

- **Window & Authority**: `DEFAULT_LEASE_TTL_SECONDS = 300` in `InventoryReservationService`; PostgreSQL computes `expires_at = CURRENT_TIMESTAMP + '300 seconds'::interval` (`check_reservation_expiry_window` constraint ensures `expires_at > created_at`). Frontend (`CheckoutPage`, `PaymentPage`, `OrderDetailPage`, `ReservationTimer`) computes remaining time strictly against server `expires_at` rather than trusting client timers.
- **Expiry Scheduling & Execution**: Upon commit, `scheduleReservationExpiry` schedules delayed BullMQ job `resv-expiry-<reservationId>` (`delay: 300000`, `attempts: 3`, exponential backoff `1000ms`). When processed by `processReservationExpiryJob`:
  - Runs `InventoryReservationRepository.expireReservationAndOrder`: atomically updates `inventory_reservations WHERE id = $1 AND status = 'pending'`, decrements `flash_sale_items.reserved_quantity`, and expires `orders WHERE reservation_id = $1 AND status = 'pending_payment'`.
  - If `rowCount === 0` (already paid/cancelled), returns `{ status: "SKIPPED" }` without altering Redis or DB.
  - Otherwise calls `RELEASE_INVENTORY_LUA`, which atomically deletes `resv_key` before restoring stock so duplicate/retry execution cannot restore stock twice.
- **Missed Jobs / Worker Crash**: `InventoryReconciliationWorker` (`runReconciliationCycle`) sweeps pending reservations overdue beyond `graceSeconds = 15` directly from PostgreSQL (`idx_reservations_pending_reaper`).
- **Late Payment Policy**: Explicit automatic refund implemented (`PaymentService._initiateLatePaymentRefund`): if `payment_intent.succeeded` arrives for an `expired` or `cancelled` order, server invokes `refundPaymentIntent`, inserts `payment_refunds` (`ON CONFLICT (payment_intent_id) DO NOTHING`), and marks order + intent `refunded` + enqueues `payment.refunded` outbox event.
- **Concurrency Risk (`MEDIUM`)**: `PaymentRepository.settleSuccessfulPayment` locks `orders` then updates `inventory_reservations`, whereas `InventoryReservationRepository.expireReservationAndOrder` locks `inventory_reservations` then updates `orders`. Under simultaneous microsecond execution on the same pair, PostgreSQL can raise deadlock `40P01`.

---

## 8. Checkout and Order Processing (Section 6)

- **Server-Side Authority**: [checkout.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/checkout.route.js) requires `authMiddleware` on all endpoints and `requireIdempotency()` on `POST /api/v1/checkout`.
- **Integrity Checks in [order.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/order.service.js)**:
  - Rejects unknown/unowned reservations (`resv.user_id !== userId` -> `403`).
  - Validates `reservation_status === 'pending'` (`409`) and `expires_at > NOW()` (`410 RESERVATION_EXPIRED`).
  - Enforces 1:1 reservation-to-order link via `uq_order_reservation`.
  - Computes `unitPrice`, `quantity`, `totalAmount`, and `currency` strictly from server `flash_sale_items` + `inventory_reservations` (`client` request body only supplies `reservation_id` — cannot tamper with prices or totals).
- **Cancellation**: `POST /api/v1/checkout/orders/:orderId/cancel` verifies `user_id` ownership (`403` for non-owners, verified in `order-cancellation.test.js`), cancels reservation + order atomically, restores Redis stock immediately, and cancels the BullMQ expiry job.
- **Note**: Regular catalog items added to `CartPage` cannot be checked out because `POST /api/v1/checkout` only converts `inventory_reservations` records.

---

## 9. Payment and Webhook Processing (Section 7)

- **Actual Provider Configured**: **Mock / Sandbox only** (`MockPaymentGatewayAdapter` in [payment-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/payment-gateway.adapter.js)). No Stripe, Razorpay, or real processor SDK/keys are configured.
- **Server-Side Intent & Amount Checks**: `POST /api/v1/payments/orders/:orderId/payment-intent` verifies `order.user_id === userId`, `status === 'pending_payment'`, unexpired window, and reuses or creates `payment_intents` with authoritative DB `total_amount`/`currency`. `PaymentRepository.settleSuccessfulPayment` validates `expectedAmount` & `expectedCurrency` against DB `payment_intents`.
- **Sandbox Execution**: `POST /api/v1/payments/orders/:orderId/sandbox-complete` simulates `succeeded`/`failed` outcomes server-side while rejecting `NODE_ENV === "production"` (`403 SANDBOX_DISABLED`).
- **Webhook Security & Defect (`CRITICAL`)**:
  - Signature check (`HMAC-SHA256` on `x-webhook-signature`) and `processed_webhooks` event-ID deduplication pass with `MockPaymentGatewayAdapter` (`payment-webhook.test.js`, `5/5` passed).
  - **Defect**: In [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js#L79), `app.use(express.json())` runs **before** `app.use("/api/v1/payments", ..., paymentRouter)` (line 125). Consequently, `express.raw({ type: "application/json" })` in [payment.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/payment.route.js#L8-L12) does not run, forcing `PaymentController.handleWebhook` to re-serialize `JSON.stringify(req.body)` instead of verifying exact raw bytes. Real gateway webhooks (whose whitespace/key ordering varies) will fail signature verification.

---

## 10. Background Workers and Reconciliation (Section 8)

| Worker | Responsibility & Pattern | Retry / DLQ / Shutdown | Files & Tests |
|---|---|---|---|
| `FlashSaleSchedulerService` | 10s sweep guarded by Redis cluster lock (`acquireLock`/`releaseLock`); auto-activates & completes campaigns; invalidates caches | Skips tick if locked; `stop()` clears interval | [flash-sale-scheduler.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/flash-sale-scheduler.service.js), `flash-sale-scheduler.test.js` (6/6 passed) |
| `InventoryReleaseWorker` | BullMQ `reservation-expiry` (`concurrency: 5`); conditionally expires pending reservations & restores Redis | `attempts: 3`, exponential `1000ms`; keeps failed jobs 7d/5000; `worker.close()` on shutdown | [inventory-release.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/inventory-release.worker.js), `inventory-release-worker.test.js` (4/4 passed) |
| `InventoryReconciliationWorker` | 30s cluster-locked sweep (`graceSeconds: 15`) + DB `reserved_quantity` audit/repair + CAS Lua Redis resync | Prevents concurrent overwrite via `RECONCILE_STOCK_CAS_LUA`; guards `inFlight` flag | [inventory-reconciliation.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/inventory-reconciliation.worker.js), `inventory-reconciliation.test.js` (5/5 passed) |
| `OutboxPublisherWorker` | 2s poll recovering `processing` events older than `60s`, claims via `FOR UPDATE SKIP LOCKED` (`batchSize: 50`), publishes to BullMQ `domain-events` | `maxRetries: 5`, exponential backoff `base 2s`, marks permanent `'failed'` (DLQ table state) | [outbox-publisher.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/outbox-publisher.worker.js), `outbox-publisher.test.js` (5/5 passed) |
| `OrderNotificationWorker` | BullMQ `domain-events` consumer; Redis lock + 7d `flashcart:notif:sent:*` idempotency marker; sends receipt emails | Only sets sent marker AFTER email succeeds so retries recover cleanly | [order-notification.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/order-notification.worker.js), `order-notification-worker.test.js` (4/4 passed) |

**Extended Worker Outage Behaviour**: If workers stop for several minutes, expirations stall temporarily until `InventoryReconciliationWorker` sweeps overdue holds (`expires_at <= NOW() - 15s`) and `OutboxPublisherWorker` relays accumulated `outbox_events` (`recoverStaleProcessingEvents` + `claimPendingEvents`) on restart. **Operational Gap**: `ENABLE_BACKGROUND_WORKERS` defaults to unset/`false` in `server/.env`, `server/.env.example`, and `docker-compose.yml` (`api` service), meaning a single-process local or misconfigured deployment runs without any workers active.

---

## 11. High-Concurrency Test Results (Section 9)

### Executed Benchmarks & Scenario Verification

| Scenario | Execution Scope & Command | Requests / Stock | Success / Rejected / Errors | Reserved / Sold / Redis Left | Latency & Throughput | Oversell / Dupes |
|---|---|---|---|---|---|---|
| **Scenario A (10,000 req / 100 units)** | **Service layer (`InventoryReservationService.reserve`)** single Node process, `concurrency: 250` against local Redis + remote Neon PG.<br>`BENCH_REQUESTS=10000 BENCH_STOCK=100 BENCH_CONCURRENCY=250 npm run bench` | `10,000` reqs / `100` stock | `100` reserved / `9,900` `SOLD_OUT` / `0` errors | PG reserved: `100` (`100` rows), sold: `0`, Redis remaining: `0` | **P50**: `2.97 ms`<br>**P95**: `5.9 ms`<br>**P99**: `1467.68 ms`<br>**Max**: `33218.99 ms`<br>**Throughput**: `301 req/s`<br>**Duration**: `33.22s` | **0** oversell (`zeroOversellVerified: true`). *(Note: HTTP/multi-instance 10k load NOT executed.)* |
| **Previous Burst Test (1,000 req / 510 units)** | Service layer, `concurrency: 1000`.<br>`BENCH_REQUESTS=1000 BENCH_STOCK=510 BENCH_CONCURRENCY=1000 npm run bench` | `1,000` reqs / `510` stock | `510` reserved / `490` `SOLD_OUT` / `0` errors | PG reserved: `510`, Redis remaining: `0` | **P50**: `5106.87 ms`<br>**P95**: `144080.58 ms`<br>**P99**: `157019.46 ms`<br>**Throughput**: `6.26 req/s`<br>**Duration**: `159.82s` | **0** oversell (`zeroOversellVerified: true`). Exposes PostgreSQL row-lock contention. |
| **Scenario B (Last-unit race)** | `node --test --test-force-exit tests/integration/e2e-lifecycle.test.js` & `inventory-reservation.test.js` | `5` concurrent for `1` unit; `20` concurrent for `3` units | `1` won / `4` rejected; `3` won / `17` rejected | Final Redis `0`, PG `reserved+sold = allocated` | Test durations: `2376 ms` (5 req), `10481 ms` (20 req) | **0** oversell (`0` HTTP multi-instance test at 1k scale) |
| **Scenario C (Same-user limits)** | `npm run test:unit` (`purchase-eligibility.test.js`: 10 concurrent claims on dead service); `inventory-reservation.test.js` (`pending` dupes blocked) | `10` concurrent (`PurchaseEligibilityService`); `2` serial (`InventoryReservationService`) | `1` allowed / `9` blocked (`Eligibility`); duplicate `pending` rejected `409` | N/A (`Eligibility` unused in prod path) | `2.83 ms` (`Eligibility` 10-call Redis Lua) | **PARTIAL/FAIL**: Post-payment 5-min TTL expiry allows re-purchase |
| **Scenario D (Idempotency)** | `node --test --test-force-exit tests/integration/idempotent-checkout.test.js` & `fullstack-client-api.test.js` | Missing key, valid key, replay, mismatched payload | `400` missing, `201 MISS`, replay `HIT`, `422` tamper rejected | Single order row per reservation (`uq_order_reservation`) | `14.73s` suite total | **0** duplicate orders on checkout; `/reserve` lacks idempotency |
| **Scenario E (Payment & expiry race)** | `inventory-release-worker.test.js`, `e2e-lifecycle.test.js`, `late-payment-refund.test.js` | Sequential boundary cases (`paid -> expiry`, `expired -> webhook`) | Expiry returns `SKIPPED`; late webhook initiates 1 auto-refund (`refunded`) | Redis & PG consistent | `13.7s` / `29.6s` / `37.2s` suite runs | True concurrent PG TX lock inversion (`40P01` risk) untested |
| **Scenario F (Worker & Redis failure)** | `inventory-reservation.test.js` (PG failure rollback), `inventory-reconciliation.test.js` (cold Redis, drift), `outbox-publisher.test.js` (crash recovery), `graceful-shutdown.test.js` (DB outage `503`) | Simulated unit/repo/service failure injections | Compensating rollback restored Redis; CAS recovered missing key; stale outbox recovered | Redis & PG reconciled | `22.0s` / `19.0s` / `17.0s` / `5.8s` | Live Redis outage failover during `/checkout` or `/reserve` NOT tested |

### 10,000 HTTP Requests Assessment (`NOT VERIFIED` at HTTP Layer)
While `BENCH_REQUESTS=10000` passed at `InventoryReservationService.reserve` with `zeroOversellVerified: true`, **10,000 concurrent HTTP requests** across multi-instance Express (`POST /api/v1/flash-sales/:saleId/items/:itemId/reserve`) remain **NOT VERIFIED** and **cannot pass without redesign**: `saleGlobalRateLimiter` sheds bursts above `500` (`429`), single-row PG locks throttle sustained winner commits (`~6–30 req/s` over WAN Neon, far below `10,000 req/s`), and Node HTTP cluster testing was not run.

---

## 12. Frontend & Backend Integration Audit (Section 10)

### Verification Evidence
- **Client Unit Tests**: `cd client && npm test` -> **43/43 passed** (`410.47ms`).
- **Production Bundle**: `cd client && npm run build` -> **Clean build** (`29` JS chunks, `562ms`, `index-*.js` 410.03 kB / 129.26 kB gzip).
- **Full-Stack API Integration**: `cd server && node --test --test-force-exit tests/integration/fullstack-client-api.test.js` -> **4/4 passed** (`51.74s`).
- **Live Browser Audit (`http://localhost:5173`)**: Verified on Desktop (`1440x900`) and Mobile (`390x844`): `0` console errors, `0` failed API calls, `0` unauthenticated `refresh-token` 401 calls, `0` horizontal scroll overflow on `/`, `/products`, `/flash-sales`, `/cart`, `/login`, and unauthenticated `/account/orders` + `/admin` cleanly redirect to `/login`. *(Minor UI issues observed: `ProductImage` SKU badge slightly wraps/clips inside the cart thumbnail square; duplicate `GET` calls observed on `/cart` mount).*

### Endpoint Coverage Classification
- **Fully Integrated (`31` endpoints)**:
  - Auth: `POST /api/auth/{register,verify-email,resend-otp,login,refresh-token,logout,logout-all}`, `GET /api/auth/me`
  - Public Catalog & Drops: `GET /api/v1/categories`, `GET /api/v1/products`, `GET /api/v1/products/:productId`, `GET /api/v1/products/sku/:sku` *(helper present in `products.api.js`, unused in SPA route)*, `GET /api/v1/flash-sales`, `GET /api/v1/flash-sales/:id`
  - Customer Reserve/Checkout/Orders/Pay: `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve`, `POST /api/v1/checkout`, `GET /api/v1/checkout/:orderId`, `POST /api/v1/checkout/orders/:orderId/cancel`, `GET /api/v1/orders`, `POST /api/v1/payments/orders/:orderId/payment-intent`, `POST /api/v1/payments/orders/:orderId/sandbox-complete` *(sandbox-only)*
  - Admin SPA: `GET /api/v1/admin/{overview,products,orders}`, `GET/POST /api/v1/admin/flash-sales`, `GET /api/v1/admin/flash-sales/:id`, `POST /api/v1/admin/flash-sales/:id/items`, `PATCH /api/v1/admin/flash-sales/:id/status`, `POST/PATCH/DELETE /api/v1/products*`
- **Partially Integrated / Scope Gaps**:
  - `GET /api/v1/products/sku/:sku` helper exists in `products.api.js` without dedicated frontend route.
  - `CartPage` supports adding regular catalog products alongside flash-sale drops, **but no backend catalog checkout endpoint exists** (UI clearly disables checkout for catalog items and restricts checkout to flash-sale drops).
  - Admin **Users listing** (`GET /api/auth/get-all-users`) is secured on backend with no UI screen (intentionally omitted or missing from Admin nav).
- **Internal / Not for Browser Use**: `POST /api/v1/payments/webhook` (server-to-server), `GET /metrics`, `GET /health/{live,ready}`, legacy SSR `/admin/{,redis,workers,postgres}` (now protected by `adminAuthMiddleware` + `authorizeAdmin`).
- **Placeholder / Sandbox Only**: `POST /api/v1/payments/orders/:orderId/sandbox-complete` + "Sandbox Payment Gateway (Mock Adapter)" panel on `PaymentPage` (403 disabled when `NODE_ENV=production`).

---

## 13. Security Assessment (Section 11)

- **Strengths Observed**:
  - Parameterized SQL queries across repositories (protecting against SQL injection).
  - Short-lived `accessToken` stored in memory only (zero `localStorage` tokens, verified by `security-hygiene.test.js`); `HttpOnly`, `SameSite=Lax` refresh cookies (`secure: true` in prod); single-use refresh token rotation with session revocation on reuse detection.
  - Argon2/bcrypt password hashing, OTP peppering & encryption (`server/.env`), fail-closed brute-force/OTP limits, anti-enumeration on OTP resend.
  - Ownership checks (`user_id` checked on reservations, checkout, orders, order cancel, payment intents).
  - Strict CORS allowlist (`CORS_ORIGIN`, `credentials: true`), error sanitizer hiding 5xx stack details in production (`error.middleware.js`).
- **Security Findings / Blockers**:
  1. **Email-Domain Admin Privilege (`HIGH`)**: `isAdminEmail` trusts `email === 'admin@flashcart.com' || email.endsWith('@admin.flashcart.com')` rather than a database RBAC `role` column; combined with open registration, anyone registering/verifying under that domain becomes admin.
  2. **Webhook Raw-Body Bypass Risk (`CRITICAL` for real gateways)**: Global `express.json()` precedes `paymentRouter` (`express.raw()` never captures unparsed bytes).
  3. **Development Default Secrets in Code & `.env` (`HIGH`)**: `env.js` ships hardcoded `DEV_DEFAULTS` matching `server/.env` values (though `validateEnv` rejects `DEV_DEFAULTS` when `NODE_ENV=production` and `.gitignore` ignores `.env`).
  4. **Missing `trust proxy` (`MEDIUM`)**: Proxy IPs collapse rate-limiting buckets behind cloud load balancers.
  5. **`SameSite=Lax` Cross-Origin Restriction (`MEDIUM`)**: If SPA and API deploy on separate domains rather than same-origin reverse proxy, cross-site `POST /api/auth/refresh-token` cookies will be dropped unless configured `SameSite=None; Secure`.

---

## 14. Performance Measurements (Section 14)

- **Redis Lua Fast Path**: Verified **`1.91 ms` min / `2.97 ms` P50 / `5.9 ms` P95** across `9,900` sold-out rejections in the `10,000`-request run.
- **PostgreSQL Write Contention Bottleneck**: Every winning reservation executes synchronous sequential `BEGIN` + `INSERT inventory_reservations` + `UPDATE flash_sale_items` (single-row lock) + `COMMIT` inside the request path on default `pg.Pool` (`max: 10`), degrading throughput to **`6.26 req/s`** (`max: 159.8s`) at `510` winners and `max: 33.2s` at `100` winners against remote Neon PostgreSQL.
- **Frontend Production Bundle**: `29` chunks, `410.03 kB` (`129.26 kB` gzip) main entry, route-level lazy loading for secondary pages and Admin bundle (`AdminLayout` + Admin pages split separately).

---

## 15. Missing Features and Implementation Gaps

1. **No Real Payment Processor Integration**: Only `MockPaymentGatewayAdapter` + `/sandbox-complete` exist; no Stripe/Razorpay order creation, client payment modal, or live settlement verification exists.
2. **No Catalog Checkout API**: `CartPage` allows saving non-flash-sale products alongside drops, but PostgreSQL/Express `checkout` only accepts `reservation_id` from flash-sale reservations.
3. **No Self-Service Password Reset / Admin Users UI**: Auth lacks forgot/reset password endpoints; `GET /api/auth/get-all-users` has no Admin UI view; `GET /api/v1/products/sku/:sku` client helper has no SPA route.
4. **No `Idempotency-Key` on `POST .../reserve`**: Only `POST /api/v1/checkout` enforces `requireIdempotency()`.
5. **CI Workflow Coverage Gap**: `.github/workflows/ci.yml` does not run `client/` tests/build or PostgreSQL/Redis integration suites.

---

## 16. Bugs and Risks Discovered

1. **`[CRITICAL]` Webhook Raw-Body Middleware Order Bug** (`server/src/app.js:79`, `server/src/routes/payment.route.js:8-12`): Global `app.use(express.json())` runs before `paymentRouter`, so `express.raw()` never captures raw JSON bytes and `PaymentController.handleWebhook` falls back to `JSON.stringify(req.body)`, breaking strict raw-byte HMAC checks for external gateways.
2. **`[HIGH]` Per-User Purchase Limit Expires After 5 Minutes** (`server/src/services/inventory-reservation.service.js`, `server/src/redis-scripts/inventory-reservation.script.js`, `server/src/services/purchase-eligibility.service.js`): `PurchaseEligibilityService` (7-day claim tracking) is dead code; `RESERVE_INVENTORY_LUA` expires `user_claim` at `lease_ttl = 300s`, and DB `uq_user_pending_item_reservation` only enforces `status = 'pending'`, letting paid shoppers repurchase once 5 minutes pass.
3. **`[HIGH]` Reservation Single-Row PG Lock Contention** (`server/src/repositories/inventory-reservation.repository.js`, `server/src/configs/postgres.js`): Synchronous `UPDATE flash_sale_items` row lock + default `pg.Pool` (`max: 10`) caps winner throughput (~`6.26 req/s` at `510` winners against Neon remote DB).
4. **`[HIGH]` Settlement vs Expiry Lock-Order Inversion** (`server/src/repositories/payment.repository.js`, `server/src/repositories/inventory-reservation.repository.js`): `settleSuccessfulPayment` locks `orders -> inventory_reservations`, whereas `expireReservationAndOrder` locks `inventory_reservations -> orders` (`40P01` deadlock risk).
5. **`[MEDIUM]` Scheduler Dependency on Reserve Eligibility**: `InventoryReservationService.reserve` validates `sale_status === 'active'` without verifying `end_time > NOW()` if scheduler/workers are disabled (`ENABLE_BACKGROUND_WORKERS` unset).
6. **`[MEDIUM]` Integration Runner Hang (`npm run test:integration`)**: Tests importing `server/src/app.js` eagerly instantiate BullMQ queue connections and hang without `--test-force-exit` unless all 3 queue clients close explicitly.
7. **`[LOW]` Frontend Cart Quirks**: `ProductImage` fallback SKU text wraps/clips inside small thumbnail boxes on `/cart`, and `/cart` verification fires duplicate GET requests on initial mount.

---

## 17. Production Deployment Blockers

1. Absence of a live payment provider adapter paired with the `express.json()` / `express.raw()` webhook signature bug.
2. Post-payment `max_per_user` quota bypass once the 300s reservation hold key expires in Redis.
3. Synchronous PostgreSQL single-row write locks in the reservation burst path (unable to sustain 10,000 peak HTTP RPS) + `app.js` missing `trust proxy` behind reverse proxies.
4. Email-domain-based admin authorization (`isAdminEmail`) instead of a persisted RBAC role in `users.users`.
5. Transaction lock-order mismatch (`orders` vs `inventory_reservations`), workers disabled by default in `.env.example`, and CI omitting client/integration verification.

---

## 18. Recommended Corrective Actions

1. **Webhook & Payment**: Move `express.raw({ type: "application/json" })` for `/api/v1/payments/webhook` **before** global `express.json()` in `server/src/app.js`; implement a real gateway adapter (e.g., Razorpay/Stripe) behind `defaultPaymentGateway`.
2. **Quota Enforcement**: Wire `PurchaseEligibilityService` or query durable confirmed + pending reservations in PostgreSQL so `max_per_user` persists across the full flash-sale lifecycle (even across Redis restarts).
3. **10,000 RPS Concurrency Redesign**: Decouple synchronous `UPDATE flash_sale_items` from the reservation HTTP hot path (Redis Lua + stream/batch DB writer + `pg.Pool`/PgBouncer + regional co-location + `app.set("trust proxy", 1)`).
4. **Lock Ordering & Security**: Acquire locks in identical table order (`orders` then `inventory_reservations`) in expiry & settlement TXs; migrate `isAdminEmail` to a `role` column in `users.users`; verify `SameSite`/`CORS` proxy topology.
5. **CI & Operability**: Close BullMQ queues cleanly in tests (or add `--test-force-exit`), add `client` test/build + Redis/PG service containers to `.github/workflows/ci.yml`, enforce `ENABLE_BACKGROUND_WORKERS=true` in worker manifests, and clean minor `/cart` UI polish.

---

## 19. Final Readiness Decision

### Decision: **D. PRODUCTION DEPLOYMENT BLOCKED**

- **Functional Completeness (Development / Demo)**: FlashCart successfully demonstrates the end-to-end flash-sale workflow in development — catalog & drop management, Redis Lua atomic holds with zero overselling, 5-minute countdown & BullMQ expiration, idempotent checkout, mock settlement with automatic late-payment refunds, transactional outbox notifications, reconciliation, and a cohesive React storefront + admin dashboard.
- **Production Readiness**: **Blocked** until a real payment gateway adapter + raw-body webhook middleware fix, persistent post-settlement `max_per_user` enforcement, database role-based admin authorization, async/batched reservation persistence for 10,000 RPS peak scale, transaction lock-order alignment, worker activation, and full CI gates are implemented and re-verified.

---

## Step 62 Clarifications & Approved Remediation Plan (2026-12-02)

*(Preserves all original audit findings and executed baseline measurements above; records additional code-verified clarifications from Step 62 planning.)*

1. **Catalog Checkout Structural Constraint (`product.schema.sql`, `order.schema.sql`)**: Confirmed `products` stores no inventory stock column and both `orders.reservation_id` and `order_items.flash_sale_item_id` are `NOT NULL` foreign keys. Regular catalog checkout is therefore structurally unsupported without schema expansion, and should either be scoped cleanly or decoupled from `/cart` purchase expectations.
2. **Migration Governance (`server/scripts/migrate.js`)**: Verified `tests/unit/deployment-readiness.test.js` asserts 1:1 parity between `server/src/schema/**/*.sql` and `MIGRATION_ORDER`. Every Phase N schema migration (`role`, quota index, Razorpay columns) must be registered sequentially in `MIGRATION_ORDER`.
3. **Minor Frontend Root Causes Confirmed**: `ProductImage.jsx` applies `px-4` padding without `truncate` inside square `/cart` thumbnails (causing long SKU wrap/clipping), and `CartPage.jsx` runs `verifyAllItems()` via `useEffect(..., [items.length])` (re-invoked by React 19 StrictMode on mount).
4. **Approved Payment Gateway Selection**: **Razorpay Standard Checkout — TEST MODE ONLY** (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_MODE=test`), preserving `MockPaymentGatewayAdapter` for deterministic offline unit/integration suites. Full remediation design is documented in [FLASHCART_PRODUCTION_HARDENING_ROADMAP.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_PRODUCTION_HARDENING_ROADMAP.md).

---

## Step 63–71 Hardening Progress Notes (Preserving Historical Baseline)

- **Step 63 (`VERIFIED`)**: Global `express.json()` now preserves `req.rawBody` and bypasses `/api/v1/payments/webhook` so `express.raw()` verifies exact wire bytes using `crypto.timingSafeEqual` (`payment-webhook.test.js` 7/7); `TRUST_PROXY` configures `app.set("trust proxy", ...)` (`distributed-rate-limit.test.js` 4/4).
- **Step 64 (`VERIFIED`)**: Added `users/002_user_roles.sql` (`users.users.role` defaulting to `'customer'` + `users.role_audit_logs`), removed `isAdminEmail()`, rejected `role`/`is_admin` tampering in `POST /api/auth/register`, enforced DB-backed role verification inside `authorizeAdmin` (immune to stale Redis caches), updated `/login`/`/refresh-token`/`/me` and `authMiddleware` to project `role`, and shipped explicit CLI `npm run role:set` (`scripts/set-user-role.js`).
- **Step 65 (`VERIFIED`)**: Added `reservations/002_user_claim_quotas.sql` (`flash_sale_user_claims` + backfill), replaced the 300s Redis `user_claim` expiry with campaign-scoped TTL and cold-start PostgreSQL rehydration (`ERR_CLAIM_NOT_INITIALIZED` -> `warmUserClaim`), enforced DB `max_per_user` limits across `pending` and `confirmed` states with exact-once release on expiry/cancellation, and added authoritative `[start_time, end_time)` time-window checks in `InventoryReservationService.reserve()` & `InventoryReservationRepository.createReservation`.
- **Step 66 (`VERIFIED`)**: Enforced canonical PG lock acquisition order (`reservation_idempotency_keys -> inventory_reservations -> orders -> payment_intents -> flash_sale_user_claims -> flash_sale_items -> payment_refunds/outbox_events`) across settlement, expiry, cancellation, refund, order creation, and reservation with `withTransaction` bounded `40P01` jitter retry; added `reservations/003_reservation_idempotency.sql`, enforced `Idempotency-Key` with Redis fast-path + durable PG replay/tamper checks on `POST .../reserve`, and integrated key persistence/reuse across retries in `CheckoutPage.jsx`.
- **Step 67 (`VERIFIED`)**: Separated production worker execution into `worker.js` + observable `worker-runtime.js` (`WORKER_HEALTH_PORT=3002`, selective `WORKER_RUN_*` toggles, updated `docker-compose.yml` & `server/Dockerfile`) while keeping `server.js` API-only by default; made BullMQ queues & `email.worker.js` lazy with clean `closeAllQueues()` / worker Redis teardown so `node --test` integration suites exit naturally without `--test-force-exit` (`--test-concurrency=1` for shared Redis test safety); expanded `.github/workflows/ci.yml` to run backend unit, PG/Redis migrations & integration, frontend unit & build, and Compose validation.
- **Step 68 (`VERIFIED`)**: Consolidated reservation persistence into a single-RTT writable CTE (`elig -> pending_lock -> claim_upsert -> ins_resv -> upd_item`) with a 1-RTT autocommit ACID path (`check_quantity_balance` `23514` atomic rollback + `withDeadlockRetry`), added single-flight `warmStock`/`getItemMeta` coalescing and batch claim pipeline hydration (`claims_hydrated` sentinel in Lua `KEYS[4]`) to eliminate T=0 PG stampedes, tuned `pg.Pool` (`PG_POOL_MAX=20`, `PG_POOL_CONNECTION_TIMEOUT_MS=15000`, `PG_POOL_IDLE_TIMEOUT_MS=30000`, `PG_STATEMENT_TIMEOUT_MS=10000`), and verified `10,000/100/250` (`948.09 req/s`), `5,000/0/250` sold-out (`37,462.47 req/s`), `200/180/100` high-winner (`31.85 req/s`), `2`-instance HTTP load (`http-sale-load.js`), unit (`50/50`), and regression integration (`22/22`) suites with zero oversell.
- **Step 69 (`VERIFIED`)**: Hardened all 5 transactional state machines (`inventory_reservations`, `orders`, `payment_intents`, `payment_refunds`, `processed_webhooks`) in [state-machines.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/state-machines.js) + additive migration `payments/002_webhook_processing_state.sql`; eliminated crash-drop webhook loss (`processing -> processed | failed` with retry reclaim & `409` active in-progress guard); tracked `'pending' | 'succeeded' | 'failed'` refunds independently before marking orders `'refunded'`; added conditional SQL transition guards & open-intent cancellation on expiry/user-cancel; verified via `test:unit` (54/54), `state-machine-verification.test.js` (6/6), payment/webhook/refund/cancellation/intent suites (24/24), `lock-ordering-idempotency.test.js` (6/6), and `e2e-lifecycle` + `transactional-outbox` (10/10).
- **Step 70 (`VERIFIED`)**: Integrated Razorpay Standard Checkout (Test Mode only) cleanly behind `PaymentGatewayAdapter` ([razorpay-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/razorpay-gateway.adapter.js)) while keeping `MockPaymentGatewayAdapter` intact; applied `payments/003_razorpay_provider_fields.sql`; enforced `RAZORPAY_MODE=test` & `rzp_test_*` validation, decimal-safe `toCurrencySubunits` INR->paise arithmetic, separate Checkout (`key_secret` + `POST /orders/:orderId/verify` + `GET /payments/:id` capture verification) and Webhook (`X-Razorpay-Signature` with separate `RAZORPAY_WEBHOOK_SECRET` + `X-Razorpay-Event-Id`) flows, late-payment Razorpay refund tracking (`pending` vs `processed` vs `failed` reconciliation), and `PaymentPage.jsx` Standard Checkout integration; verified client (`44/44` + `vite build`), server unit (`60/60`), `razorpay-checkout.test.js` (`5/5` incl. live Razorpay Test Mode order creation), and all 6 mock-gateway & FSM regression suites.
- **Step 71 (`VERIFIED`)**: Fixed `ProductImage.jsx` compact SKU overflow (`compact`, `truncate`, `title` tooltip, `role="img"`/`aria-label`, `min-w-0`), `ProductCard.jsx` long SKU truncation, and `CartPage.jsx` mobile `375px` CSS Grid `min-w-0` containment; eliminated duplicate availability GET requests by replacing manual `useEffect` verification with shared-key TanStack Query `useQueries` (keeping `<StrictMode>` enabled cleanly); added active/expired reservation hold banner (`evaluateCheckoutHoldDisplay`) and explicit Flash-Drop vs. Saved-Catalog (`Catalog Checkout Unavailable`) checkout scope separation; verified `client npm test` (`50/50`), `vite build` (`345ms`), and browser audits across Vite Dev (`:5173`) & Prod (`:4173`) (`4` requests / `0` canceled for `4` targets, `0` console errors, zero `375x812` overflow). *(Final full-stack Go/No-Go sign-off executed in Step 72.)*
- **Step 72 (`VERIFIED`)**: Executed final repository, database/Redis correctness, Razorpay Test Mode, security, CI, high-concurrency, and end-to-end browser verification in [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md). Updated readiness decisions: **Local Dev = GO**, **Demo = GO**, **Razorpay Test Mode = GO**, **Staging = CONDITIONAL GO**, **Live-Payment Production = NO-GO**. Documented 7 remaining findings cleanly without unapproved code edits.

---

## Mandatory Requirements Matrix

| Requirement | Expected behaviour | Actual implementation | Evidence / Files / Tests | Status | Remaining issue |
|---|---|---|---|---|---|
| Admin flash-sale CRUD & product enrollment | Create campaigns, validate prices/qty/overlap/dates, protect admin APIs | Implemented with validators, DB constraints, `adminAuthMiddleware` + `authorizeAdmin` | `flash-sale.service.js`, `flash-sale.validator.js`, `flash-sale-admin.test.js` (11/11), `fullstack-client-api.test.js` | **PASS** | Admin uses email-domain check instead of DB role column |
| Campaign lifecycle FSM & scheduler | Atomic `scheduled->active->paused->ended/cancelled` & timed auto-transitions | Atomic conditional SQL updates + cluster-locked `FlashSaleSchedulerService` | `flash-sale-lifecycle.test.js` (6/6), `flash-sale-scheduler.test.js` (6/6) | **PARTIAL** | Workers off unless `ENABLE_BACKGROUND_WORKERS=true`; reserve checks status only, not `end_time` |
| Distributed multi-tier rate limiting | IP, auth-identity, OTP, admin, purchase velocity limits with Redis Lua & `429` headers | `createRateLimiter` using SHA-256 keys, Redis `TIME`, `Retry-After`, fail-open/closed policies | `rate-limit.middleware.js`, `distributed-rate-limit.test.js` (3/3), `auth-rate-limit.test.js` (2/2), `npm run test:unit` (37/37) | **PARTIAL** | `app.js` missing `trust proxy`; global sale burst capped at 500 (`200/s`) |
| Atomic inventory reservation & zero oversell | Concurrent buys never oversell or go negative; DB + Redis consistent | `RESERVE_INVENTORY_LUA` + PG `CHECK` + compensating `RELEASE_INVENTORY_LUA` | `inventory-reservation.test.js` (7/7), `10,000/100` & `1,000/510` benchmarks (`zeroOversellVerified: true`) | **PASS** | Single-row PG lock limits throughput under high winner concurrency |
| Per-user purchase limits (`max_per_user`) | Enforced per campaign item across simultaneous & repeat attempts | Concurrent `pending` blocked; **300s Redis TTL expires post-payment** (`PurchaseEligibilityService` dead code) | `purchase-eligibility.service.js` (unused), `inventory-reservation.script.js` (`EX lease_ttl`) | **FAIL** | Paid buyers can bypass `max_per_user` once 5-min TTL expires |
| Idempotent reserve & checkout | Retries return original result without duplicate reservations or orders | Checkout enforces `requireIdempotency()` + `uq_order_reservation`; `/reserve` lacks idempotency | `idempotent-checkout.test.js` (4/4), `checkout.route.js`, `flash-sale.route.js` | **PARTIAL** | `POST .../reserve` does not implement `Idempotency-Key` |
| 5-minute reservation expiry & recovery | Server TTL `300s`, expiry worker releases stock once, retries safe | `InventoryReleaseWorker` + `expireReservationAndOrder` + `RELEASE_INVENTORY_LUA` | `reservation-expiry-queue.test.js` (4/4), `inventory-release-worker.test.js` (4/4) | **PASS** | Lock-order inversion vs `settleSuccessfulPayment` (`40P01` risk) |
| Checkout & order price/ownership integrity | Server calculates amounts/currency; only owner can view/pay/cancel | Enforced in `OrderService`, `CheckoutController`, `PaymentService` | `e2e-lifecycle.test.js` (4/4), `order-cancellation.test.js` (4/4) | **PASS** | Regular catalog cart items have no checkout backend |
| Payment gateway & webhook security | Real payment processing, raw-body HMAC verification, idempotency, auto-refund | `MockPaymentGatewayAdapter` + `/sandbox-complete`; `express.json()` breaks `express.raw()` | `payment-webhook.test.js` (5/5), `payment-success-settlement.test.js` (3/3), `late-payment-refund.test.js` (5/5) | **FAIL** | Mock-only payment (no Stripe/Razorpay); raw webhook signature bug in `app.js` |
| Workers, outbox & reconciliation | Reliable async relay, DLQ, crash recovery, CAS Redis/PG healing | `OutboxPublisherWorker` (`SKIP LOCKED`), `OrderNotificationWorker`, `InventoryReconciliationWorker` | `outbox-publisher.test.js` (5/5), `order-notification-worker.test.js` (4/4), `inventory-reconciliation.test.js` (5/5) | **PASS** | `ENABLE_BACKGROUND_WORKERS` off by default in local/API configs |
| 10,000 req/sec production concurrency target | Sustain 10,000 peak HTTP RPS cleanly | Service-layer `10,000/100` passed (`301 req/s`, 99% Lua fail); `1,000/510` dropped to `6.26 req/s`; HTTP not run | `flash-sale-benchmark.js` runs (`task-3364`, `task-3281`) | **NOT VERIFIED** | Synchronous PG row lock + `200 req/s` limiter block true 10k HTTP RPS |
| Full-stack frontend & responsive UI | Complete storefront, checkout/payment UI, account & admin connected to real APIs | React 19 SPA verified via unit tests, build, API integration & desktop/mobile browser | `client` `43/43`, `vite build`, `fullstack-client-api.test.js` (4/4), browser (`1440x900` & `390x844`) | **PARTIAL** | Payment uses sandbox endpoint; catalog bag has no checkout; minor `/cart` SKU image wrap |
| Production security, CI & deployment ops | Secure RBAC, raw webhook check, proxies, CI full-stack + integration gates | Parameterized SQL, memory JWT + HttpOnly cookies, `/health/ready`, Prometheus; email RBAC & partial CI | `graceful-shutdown.test.js` (4/4), `deployment-readiness.test.js`, `.github/workflows/ci.yml` | **FAIL** | Email-based admin role, missing `trust proxy`, partial CI, `test:integration` hang |
