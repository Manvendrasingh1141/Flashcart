# FlashCart — Final Engineering & Production-Readiness Verification Report

**Audit Date:** 2026-12-02  
**Audit Scope:** Step 72 Final System Verification after Phases H–N (Steps 45–71)  
**Assessment Methodology:** Complete repository inspection (read-only), live test suite execution (unit, sequential integration, Razorpay Test Mode, frontend unit/build), high-concurrency service & HTTP load benchmarks, isolated worker failure verification, and end-to-end desktop/mobile browser walkthroughs (`1280×800` & `375×812`).

---

## 1. Executive Summary

FlashCart is an engineered high-concurrency flash-sale commerce platform (Express 5 + PostgreSQL + Redis/Lua + BullMQ + React 19 SPA) that has resolved its core Phase N correctness, security, state-machine, lock-ordering, quota-persistence, worker-isolation, Razorpay Test Mode, and frontend bag-deduplication blockers cleanly:

- **Inventory & Per-User Integrity (`PASS`)**: Redis atomic Lua gates paired with single-RTT writable CTE / `CHECK` constraints in PostgreSQL (`flash_sale_items`, `inventory_reservations`, `flash_sale_user_claims`) demonstrated zero overselling (`zeroOversellVerified: true`) across `10,000`-attempt bursts (`100` stock in `3,817.58ms`), `250`-way single-unit races (`1` winner in `318.40ms`), concurrent `2`-instance HTTP load (`150` requests / `20` stock / `0` errors), and cross-TTL lifetime quota enforcement (`>300s` & post-Redis-flush DB rehydration).
- **Razorpay Test Mode & FSM Correctness (`PASS` in Test Mode; Live-Money `NOT VERIFIED`)**: `RazorpayPaymentGatewayAdapter` (`rzp_test_*`), server-side Orders creation (`order_U7CSRYOmW2aPg8`, `order_U7CexkWS77MYmz`), dual HMAC verification (`RAZORPAY_KEY_SECRET` on `/verify` + untouched raw wire bytes with `RAZORPAY_WEBHOOK_SECRET` on `/webhook`), authorized-vs-captured separation, late-payment refunds, and `MockPaymentGatewayAdapter` CI compatibility are verified. **Live-money card/UPI transactions (`rzp_live_*`) remain explicitly disabled (`env.js`) and `NOT VERIFIED`.**
- **Full-Stack Verification Gaps Found Honestly in Final Gate**:
  1. During the 17.7-minute sequential `npm run test:integration` run (`173/176` passed, `1` skipped without `.env` Razorpay keys), `worker-runtime-lifecycle.test.js` subtest `5 & 6` timed out at `20s` due to overdue delayed jobs left in the shared Redis `reservation-expiry` queue by preceding test files (**passes `5/5` cleanly when run in isolation** and **passes `5/5` on `razorpay-checkout.test.js` when Test Mode credentials are supplied**).
  2. Synchronous PG `flash_sale_items` single-row locking bounds **winning PG commit throughput** (`~10–30 commits/sec` over remote WAN TLS vs `2,619 req/s` when Redis rejects `99%` sold-out requests), and ingress rate limiting caps burst traffic on `/api/v1/*`.
  3. Several minor security/operational/UI hardening items remain documented cleanly in Sections 14–16.

**Overall Decisions (Part J Summary):**
- **A. Local Development Readiness:** **GO**
- **B. FlashCart Demonstration Readiness:** **GO** (with Test Mode / Sandbox config)
- **C. Razorpay Test Mode Integration Readiness:** **GO**
- **D. Staging Deployment Readiness:** **CONDITIONAL GO** *(fix test-queue isolation & review operational items in Section 15 first)*
- **E. Live-Payment Production Readiness:** **NO-GO** *(Test Mode explicitly locked in `env.js`; requires dedicated live-gateway onboarding, PCI/compliance & settlement ops, co-located DB topology, webhook rate-limit tuning, and remaining defect fixes)*

---

## 2. Final Architecture

```text
                        ┌─────────────────────────────────────────┐
                        │   React 19 SPA (Vite 8 + Tailwind v4)   │
                        │  - In-memory Access JWT + QueryClient   │
                        │  - Razorpay Standard Checkout (test)    │
                        └────────────────────┬────────────────────┘
                                             │ HTTPS / JSON (CORS + SameSite=Lax cookie on /api/auth)
                        ┌────────────────────▼────────────────────┐
                        │     Reverse Proxy (TRUST_PROXY tuned)   │
                        └────────┬───────────────────────┬────────┘
                                 │                       │
        ┌────────────────────────▼────────┐     ┌────────▼────────────────────────┐
        │  Express 5 API (server.js)      │     │  Razorpay Webhook Delivery      │
        │  - ENABLE_BACKGROUND_WORKERS=f  │     │  POST /api/v1/payments/webhook  │
        │  - Auth, DB-RBAC, Rate Limiters │     │  (bypass express.json -> raw)   │
        │  - Single-RTT CTE Reservation   │     └────────┬────────────────────────┘
        └───────┬────────────────┬────────┘              │
                │                │                       │
     ┌──────────▼──────┐   ┌─────▼───────────────────────▼──────┐
     │  Redis 7 (AOF)  │   │          PostgreSQL 16             │
     │  - Stock & Quota│   │  - Canonical Lock DAG TXs          │
     │  - Token Buckets│   │  - Flash Sales, Quotas, Idemp Keys │
     │  - BullMQ Queues│   │  - Orders, Payments, Outbox, Roles │
     └──────────┬──────┘   └─────▲───────────────────────▲──────┘
                │                │                       │
     ┌──────────▼────────────────┴──────┐                │
     │   Worker Process (worker.js)     │                │
     │   - InventoryReleaseWorker       │────────────────┘
     │   - InventoryReconciliation      │
     │   - FlashSaleSchedulerService    │
     │   - OutboxPublisher & Notifier   │
     │   - WORKER_HEALTH_PORT=3002      │
     └──────────────────────────────────┘
```

- **Decoupled Process Model**: [server.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/server.js) defaults to API-only (`ENABLE_BACKGROUND_WORKERS=false`) so horizontal API replicas never spawn conflicting background fleets, while [worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/worker.js) runs coordinated cluster-locked loops and BullMQ consumers ([worker-runtime.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/worker-runtime.js)) with dedicated `/health/live`, `/health/ready`, `/health/workers`, and `/metrics` on `WORKER_HEALTH_PORT=3002`.

---

## 3. Requirements Coverage Matrix

*(Only approved statuses used: `PASS`, `PARTIAL`, `FAIL`, `NOT VERIFIED`, `NOT APPLICABLE`.)*

| # | Requirement / Scenario | Status | Direct Evidence & Conditions |
|---|---|---|---|
| 1 | Admin creates flash sale & attaches products/inventory | **PASS** | `flash-sale-admin.test.js` (`11/11`), live UI `/admin/products` (`POST /products 201`) & `/admin/flash-sales` (`POST /admin/flash-sales 201`, item `#405` enrolled `201`) |
| 2 | Sale scheduling & activation work | **PASS** | `flash-sale-lifecycle.test.js` (`6/6`), `flash-sale-scheduler.test.js`, UI live campaign activation (`step72` `#437` visible on `/flash-sales`) |
| 3 | Customer browses eligible catalog & flash-sale items | **PASS** | UI `/products`, `/products/146`, `/flash-sales`, `/flash-sales/437`, `/cart` (deduplicated TanStack Query availability, `50/50` client tests) |
| 4 | Rate limiting protects APIs across instances | **PASS** | `distributed-rate-limit.test.js` (`4/4`), `auth-rate-limit.test.js`, `http-sale-load.js` (`2` instances shedding `120/150` burst via shared Redis `HTTP 429` at `p50=6.48ms`) |
| 5 | Durable per-user `max_per_user` quota | **PASS** | `reservations/002_user_claim_quotas.sql`, `persistent-quota-eligibility.test.js` (`5/5`: post-payment + >300s + Redis flush recovery + concurrent burst + multi-instance) |
| 6 | Atomic inventory reservation & pending order creation | **PASS** | Single-RTT writable CTE + Redis `RESERVE_INVENTORY_LUA`; `flash-sale-benchmark.js` (`10k/100` `0` oversell), UI `POST /reserve 201` + `POST /checkout 201` (`#589c95ad`) |
| 7 | `Idempotency-Key` protects reserve & checkout retries | **PASS** | `reservations/003_reservation_idempotency.sql`, `idempotent-checkout.test.js`, `lock-ordering-idempotency.test.js` (`5/5`), `CheckoutPage.jsx` persistent retry key |
| 8 | Five-minute reservation window (`expires_at`) | **PASS** | Server `300s` expiry, UI countdown ticking `04:39 -> 03:35`, `ReservationTimer.jsx`, `evaluateCheckoutHoldDisplay` (`cart.test.js`) |
| 9 | Razorpay Test Mode order creation & checkout modal | **PASS** | Live `order_U7CSRYOmW2aPg8` (`252.94ms`, `razorpay-checkout.test.js` `5/5`) and live UI `order_U7CexkWS77MYmz` (`rzp_test_U78IEpx7tboG1Q`) opening official Checkout iframe (`200`) |
| 10 | Checkout signature & raw-body webhook HMAC verification | **PASS** | `razorpay-checkout.test.js` (`5/5`), `payment-webhook.test.js`, `app.js` raw-body bypass + `crypto.timingSafeEqual` on both secrets |
| 11 | Independent payment status check (`authorized` vs `captured`) & settlement | **PASS** | `RazorpayPaymentGatewayAdapter.getPaymentStatus`, `razorpay-checkout.test.js` subtests `8-14` (`authorized` -> `processing`, `captured` -> `paid` + `confirmed`) |
| 12 | Live-money card/UPI settlement & real external card completion | **NOT VERIFIED** | `env.js` forbids live keys (`rzp_live_*`); automated browser sandbox redacts external `api.razorpay.com` iframe inputs and localhost lacks a public webhook tunnel from Razorpay servers |
| 13 | Expired/cancelled reservations release stock once & cancel safely | **PASS** | `inventory-release-worker.test.js`, UI `Cancel Order & Release Hold` returning `#405` to `Allocated: 10, Reserved: 0, Sold: 0` |
| 14 | Duplicate & out-of-order webhooks + late-payment refund workflow | **PASS** | `processed_webhooks` (`processing -> processed | failed`), `state-machine-verification.test.js` (`5/5`), `late-payment-refund.test.js`, `razorpay-checkout.test.js` subtests `15-19` |
| 15 | Workers, outbox & Redis/PG reconciliation recover from failures | **PARTIAL** | `inventory-reconciliation.test.js` (`4/4`), `outbox-publisher.test.js`, `worker-runtime-lifecycle.test.js` (`5/5` isolated); `worker-runtime-lifecycle.test.js` subtest `5` timed out inside 17.7-min full sequential CI run due to shared queue backlog from prior tests |
| 16 | Customer order history & Admin operations + DB RBAC | **PASS** | `rbac-admin-roles.test.js` (`5/5`), live UI `/account/orders`, `/admin` (`403` customer block, live KPIs, CRUD, orders audit) |
| 17 | Full-stack CI pipeline (unit, integration, frontend, Compose) | **PARTIAL** | `.github/workflows/ci.yml` executes all suites naturally without `--test-force-exit`, `npm test` (`50/50`), `vite build`, `npm run test:unit` (`60/60`), `docker compose config -q`; full `npm run test:integration` exited `1` in Step 72 audit on the isolated queue-backlog timeout above |

---

## 4. Corrective Changes Completed (Steps 63–71)

- **Step 63 — Webhook Wire-Bytes & Proxy Security**: Exempted `/api/v1/payments/webhook` from `express.json()` in [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js#L87-L93) so [payment.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/payment.route.js#L8-L12) parses untouched wire buffers via `express.raw()`, switched HMAC comparisons to `crypto.timingSafeEqual`, and configured validated `TRUST_PROXY` (`app.set("trust proxy", config.TRUST_PROXY)`).
- **Step 64 — Database-Backed Admin RBAC**: Migrated `users.users.role` (`users/002_user_roles.sql`) + `users.role_audit_logs`, eliminated email-domain admin inference (`isAdminEmail`), blocked `role`/`is_admin` assignment during `/register` ([register.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/register.controller.js#L25-L32)), added operator CLI `npm run role:set`, and enforced authoritative PG lookups inside `authorizeAdmin` ([admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js#L34-L83)).
- **Step 65 — Lifetime `max_per_user` & Window Checks**: Added `reservations/002_user_claim_quotas.sql` (`flash_sale_user_claims`), replaced the 300s claim TTL with campaign-lifetime TTL + cold-start PostgreSQL rehydration (`ERR_CLAIM_NOT_INITIALIZED` -> `warmUserClaim`), preserved confirmed quota across settlement, released only pending expiry/cancellations, and enforced DB `[start_time, end_time)` checks independent of scheduler lag.
- **Step 66 — Canonical PG Lock DAG & `/reserve` Idempotency**: Standardized multi-table transactions on `reservation_idempotency_keys -> inventory_reservations -> orders -> payment_intents -> flash_sale_user_claims -> flash_sale_items -> payment_refunds/outbox_events` with bounded `40P01` retries (`withTransaction`); added `reservations/003_reservation_idempotency.sql` and required `Idempotency-Key` on `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` paired with frontend key persistence in `CheckoutPage.jsx`.
- **Step 67 — Worker Process Isolation, Clean Shutdown & Full-Stack CI**: Added dedicated [worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/worker.js) / [worker-runtime.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/worker-runtime.js) (`WORKER_HEALTH_PORT=3002`), converted BullMQ queues & workers to lazy initialization + clean `closeAllQueues()` teardown, removed `--test-force-exit` from `test:integration`, updated `docker-compose.yml` & `server/Dockerfile`, and expanded [.github/workflows/ci.yml](file:///Users/manvendrasingh/Desktop/FlashCart/.github/workflows/ci.yml).
- **Step 68 — Single-RTT Reservation CTE, Hydration Coalescing & Pool Tuning**: Collapsed `createReservation` into a single-RTT writable CTE + autocommit ACID path (`check_quantity_balance` `23514` rollback), eliminated T=0 PG stampedes with batch claim seeding + `claims_hydrated` sentinel (`KEYS[4]`) + single-flight `warmStock`/`getItemMeta` coalescing, tuned `pg.Pool` (`PG_POOL_MAX=20`), and built multi-instance HTTP load harness [http-sale-load.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/scripts/http-sale-load.js).
- **Step 69 — State-Machine Formalization & Crash-Safe Webhooks**: Formalized transition matrices in [state-machines.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/state-machines.js), added `payments/002_webhook_processing_state.sql` (`processing -> processed | failed` with crash-lease reclaim), added conditional SQL settlement/intent guards, and decoupled independent `payment_refunds` state tracking before `orders.status = 'refunded'`.
- **Step 70 — Razorpay Standard Checkout (Test Mode Only)**: Applied `payments/003_razorpay_provider_fields.sql`, added [razorpay-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/razorpay-gateway.adapter.js) with `rzp_test_*` enforcement, string-safe `toCurrencySubunits`, separateCheckout vs Webhook HMAC verification, `/orders/:orderId/verify`, captured-vs-authorized handling, late-payment Razorpay refunds, and `PaymentPage.jsx` Checkout integration while retaining `MockPaymentGatewayAdapter`.
- **Step 71 — Frontend Bag Polish & Query Deduplication**: Fixed compact SKU clipping in [ProductImage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductImage.jsx) & [ProductCard.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductCard.jsx), migrated `/cart` verification in [CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx) from manual `useEffect` calls to shared-key TanStack `useQueries` (preserving `<StrictMode>` with `1` request per unique target and `0` canceled calls), fixed `375px` CSS Grid `min-w-0` containment, surfaced active/expired reservation hold notices, and clarified Saved Catalog (`Catalog Checkout Unavailable`) vs Flash-Drop checkout UX.

---

## 5. Security Verification (Part E)

| Control | Verification Result | Implementation Details |
|---|---|---|
| Admin RBAC (`users.users.role`) | **PASS** | Authoritative PostgreSQL query inside `authorizeAdmin`, healing stale Redis caches (`auth:user:<id>`). Live browser `/admin` returned `403` for newly registered customer. |
| Public registration privilege isolation | **PASS** | Rejects `role` or `is_admin` properties (`400`, `register.controller.js#L25-L32`); schema default `'customer'`. |
| Session security & refresh-token rotation | **PASS** | Short-lived access JWT in JS memory only (`10m`, bound to `session_id`); opaque 64-byte refresh tokens stored SHA-256 hashed in `auth.sessions`; single-flight refresh lock in `client/src/api/client.js`; `logout` & `logoutAll` revoke DB + Redis caches. |
| Cookie flags & CSRF posture | **PASS** *(same-origin / `Lax`)* | `refreshToken` cookie is `httpOnly: true`, `sameSite: "lax"`, `path: "/api/auth"`, `secure: NODE_ENV === "production"`. All mutation/commerce endpoints require `Authorization: Bearer` headers (not cookies), mitigating CSRF; cross-domain split deployments without reverse proxy must address `SameSite=Lax` cookie rules. |
| CORS & `TRUST_PROXY` | **PASS** | Explicit `allowedCorsOrigins` check (`403 CORS_ORIGIN_FORBIDDEN` for disallowed origins) with `credentials: true` + `app.set("trust proxy", config.TRUST_PROXY)`. |
| Rate-limit identity resolution | **PASS** | Uses authenticated `req.user?.user_id || req.ip`, SHA-256 hashed keys (`slice(0, 32)`), fail-closed options on sensitive routes, and verified spoofed `X-Forwarded-For` handling (`distributed-rate-limit.test.js`). |
| Payment signatures & secret hygiene | **PASS** *(see Low finding)* | Checkout (`order_id|payment_id` with `RAZORPAY_KEY_SECRET`) and Webhook (`X-Razorpay-Signature` raw wire bytes with `RAZORPAY_WEBHOOK_SECRET`) use `crypto.timingSafeEqual`; `client/.env.example` & `dist/` leaked zero secrets (`security-hygiene.test.js`). Minor finding: `hasValidAdminKey` uses `===` rather than `timingSafeEqual`. |
| Input validation, ownership & SQL parameterization | **PASS** | Validator allowlists (`rejectUnknownFields`), `user_id` ownership WHERE predicates across orders/checkout/payments, and parameterized `$1, $2...` queries across repositories. |
| Error sanitization & probes | **PASS** | `error.middleware.js` suppresses internal 5xx details in `NODE_ENV=production`; `/metrics` exposed on public listener requires network-level isolation in deployment. |

- **Unresolved P0 Vulnerabilities:** None found.
- **Unresolved P1 Vulnerabilities:** None found. *(Low P2/P3 hardening items listed in Section 14.)*

---

## 6. Payment Integration Verification (Part D)

1. **Test Tier Distinction (Mandatory Honest Boundary)**:
   - **Mock-Only Tests (`PAYMENT_PROVIDER=mock`)**: Exercise `MockPaymentGatewayAdapter`, local HMAC `mock_whsec_*`, `/sandbox-complete` (non-prod only), webhook failure/retry simulation, and outbox notifications inside CI integration suites (`173` passing assertions across full suite).
   - **Razorpay Test Mode Verification (`PAYMENT_PROVIDER=razorpay`, `RAZORPAY_MODE=test`, `rzp_test_U78IEpx7tboG1Q`)**: Verified live server-side Razorpay Orders API creation twice in this session (`order_U7CSRYOmW2aPg8` in `razorpay-checkout.test.js` `5/5`, and live browser E2E `order_U7CexkWS77MYmz` via `PaymentPage` opening `checkout.razorpay.com/v1/checkout.js` + `api.razorpay.com/v1/checkout/public`). Webhook raw-body signature (`X-Razorpay-Signature` + `X-Razorpay-Event-Id`), `/verify` signature + `GET /v1/payments/:id` capture/authorized checks, and late-payment refund timeout/recovery flows are verified cleanly via `razorpay-checkout.test.js` mocked gateway responses paired with real Express/Postgres/Redis execution.
   - **Live-Money Production Tests (`rzp_live_*`)**: **`NOT VERIFIED` and explicitly forbidden at startup by [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js#L87-L104).** Do not extrapolate Test Mode order creation/modal opening to live financial settlement, KYC/settlement reconciliation, or bank 3DS failures.

---

## 7. Inventory Correctness (Part C)

- **Atomic Allocation Guard**: `flash_sale_items` enforces `CHECK (allocated_quantity > 0)`, `CHECK (reserved_quantity >= 0)`, `CHECK (sold_quantity >= 0)`, and `CHECK (reserved_quantity + sold_quantity <= allocated_quantity)`. Redis `RESERVE_INVENTORY_LUA` atomically checks stock sufficiency before decrement; PostgreSQL re-enforces exact bounds synchronously inside single-RTT CTE + `23514` constraint rollback.
- **Exact-Once Release & Anti-Double-Spend**: `expireReservationAndOrder` and `cancelOrderAndReservation` conditionally transition `WHERE id = $1 AND status = 'pending'`; only `rowCount === 1` decrements `reserved_quantity` and executes `RELEASE_INVENTORY_LUA` (`EXISTS resv_key` + `DEL resv_key`).
- **Campaign Time Windows**: Checked against DB server clock (`start_time <= NOW() AND end_time > NOW()`) both in Redis reservation eligibility checks and synchronously in PostgreSQL, keeping gates enforced even if `FlashSaleSchedulerService` is down.
- **Lock Ordering**: Standardized canonical DAG (`reservation_idempotency_keys -> inventory_reservations -> orders -> payment_intents -> flash_sale_user_claims -> flash_sale_items -> payment_refunds/outbox_events`) yielded `0` `40P01` deadlocks under concurrent settle/expire/cancel storms (`lock-ordering-idempotency.test.js`).

---

## 8. Purchase-Limit Enforcement (Part C / Scenario 3)

- `flash_sale_user_claims (user_id, flash_sale_item_id)` tracks `pending_qty` and `confirmed_qty` durably in PostgreSQL, enforcing `pending_qty + confirmed_qty + requested_qty <= max_per_user` synchronously in PostgreSQL and in Redis `user_claim` hash with campaign-lifetime TTL (`end_time - db_now + 3600s`, min `300s`).
- Cold Redis cache misses (`ERR_CLAIM_NOT_INITIALIZED`) batch-rehydrate directly from `flash_sale_user_claims` (`getWarmSeed`) instead of resetting counters cleanly to zero.
- Confirmed purchases remain counted permanently for that item (`confirmed_qty`), whereas expired/cancelled reservations decrement only `pending_qty` (`persistent-quota-eligibility.test.js` `5/5`, `70.36s`).

---

## 9. Concurrency Measurements (Part G — Live Step 72 Runs)

> **Scope Distinction**: Service-layer `npm run bench` runs call `InventoryReservationService.reserve()` in-process (bypassing HTTP ingress/rate-limiters) against local Redis + remote Neon PostgreSQL (`PG_POOL_MAX=20`). HTTP `npm run load:http` exercises full Express middleware (`authMiddleware` + `requireIdempotency` + `flashSalePurchaseRateLimiter` + `publicRateLimiter`) across separate HTTP server listeners. Do **not** conflate `10,000` total attempts with `10,000` sustained RPS.

| Scenario | Test / Harness | Attempts | Max Concurrency | Duration | Throughput | Winners (`reserved`) | `SOLD_OUT` (`409`) | Rate-Limited (`429`) | Errors | Overall Latency (`p50` / `p95` / `p99` / `max`) | Winner Latency (`p50` / `max`) | Zero Oversell |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **1. Inventory Race (`10k/100`)** | Service `npm run bench` | `10,000` | `250` | `3,817.58 ms` | `2,619.46 req/s` *(99% Lua fast rejects)* | `100` | `9,900` | N/A | `0` | `3.18 / 6.48 / 415.79 / 3,812.31 ms` | `2,897.13 / 3,812.31 ms` | `true` (`dbReserved=100`, `redis=0`) |
| **2. Single-Unit Race (`250/1`)** | Service `npm run bench` | `250` | `250` | `318.40 ms` | `785.17 req/s` | `1` | `249` | N/A | `0` | `16.03 / 17.66 / 17.91 / 318.21 ms` | `318.21 / 318.21 ms` | `true` (`dbReserved=1`, `redis=0`) |
| **3. Per-User Quota Race** | `persistent-quota-eligibility.test.js` | Multiple `max=2` & multi-instance | Concurrent Promise bursts | `70,364.14 ms` *(full file)* | Integration assertions | Strict `<= max_per_user` | Remaining blocked | Verified HTTP multi-instance | `0` | Integration assertion pass | — | `5/5` passed |
| **4. Multi-Instance HTTP Load** | `npm run load:http` (`instances=2`, `stock=20`) | `150` | `50` | `10,453.77 ms` | `14.35 req/s` | `20` | `10` | `120` *(shared IP bucket `p50=6.48ms`)* | `0` | `6.94 / 8,390.03 / 10,154.01 / 10,439.44 ms` | `7,838.92 / 10,439.44 ms` | `true` (`dbReserved=20`, `redis=0`) |
| **5. Payment vs Expiry / Cancel Race** | `lock-ordering-idempotency.test.js` + `state-machine-verification.test.js` | Concurrent Promise pairs | Parallel settle/expire/cancel | `117.81s` + `125.55s` | Integration assertions | Exact-once terminal | — | — | `0` (`0` `40P01`) | Integration assertion pass | — | `10/10` suites passed |
| **6. Worker Restart & Redis Loss** | `inventory-reconciliation.test.js` + `worker-runtime-lifecycle.test.js` | Cold Redis flush + overdue sweep + restart | Cluster lock + BullMQ `concurrency:5` | `18.51s` + `28.89s` *(isolated)* | Worker sweeps & CAS heal | Repaired cleanly | — | — | `0` isolated (`1` queue-backlog timeout in full run) | Sub-30s isolated recovery | — | Verified DB/Redis parity |

---

## 10. Worker & Reconciliation Verification

- **Startup & Teardown**: `createWorkerRuntime` isolates scheduler, outbox, reconciliation, inventory release, notification, and email consumers (`WORKER_RUN_*` flags), cleanly exposing `/health/live`, `/health/ready`, `/health/workers` (`worker-runtime.js`), and graceful drain (`stop()`).
- **Resilience**: `InventoryReconciliationWorker` sweeps missed delayed expirations, repairs `reserved_quantity` drift against pending DB reservations, and heals cold/flushed Redis stock counters safely via `RECONCILE_STOCK_CAS_LUA` without overwriting concurrent decrements (`inventory-reconciliation.test.js` `4/4`).
- **Sequential Suite Finding**: See Defect #1 in Section 14 (`worker-runtime-lifecycle.test.js` subtest 5 timeout inside the 17.7-minute sequential integration suite due to shared BullMQ queue backlog).

---

## 11. Frontend Integration & Browser Verification (Part H)

- **Client Unit & Bundle Checks**: `npm test` (`50/50` passed in `382.36ms`, zero unsafe DOM/secret hygiene issues) + `vite build` (`390ms`, 30 code-split chunks).
- **Live Browser E2E Walkthrough (`http://localhost:5174` -> API `:3005` Razorpay Test Mode + Workers)**:
  - **Auth & RBAC**: Registered `step72_reg_e2e@flashcart.test` (`POST /api/auth/register -> 201`), verified email via OTP `831593` (`POST /verify-email -> 200`), logged in (`200`), confirmed customer `/admin` blocked with `403`.
  - **Discovery, Cart & Scope**: Browsed `/products` & `/products/146` (`Add to Bag`), verified `/cart` separates **Flash-Sale Drops** (`Checkout Drop` enabled) from **Saved Catalog Items** (`SAVED ONLY`, disabled `Catalog Checkout Unavailable`), and verified single-flight TanStack Query network behavior (`4` completed / `0` canceled requests for `4` unique items across Vite Dev & Preview in Step 71).
  - **Reservation, Timer, Razorpay Test Mode & Cancellation**: Reserved `Step72 Audit Monitor` (`#379` in `#437`), observed live 5-min timer (`04:39 -> 03:35`), created live Razorpay Test Mode payment intent (`order_U7CexkWS77MYmz`, `rzp_test_U78IEpx7tboG1Q`), opened official `checkout.razorpay.com/v1/checkout.js` modal (`api.razorpay.com/v1/checkout/public` `200`, redacted payment pane in sandbox), cancelled hold cleanly (`POST /cancel -> 200`, stock returned to `10` allocated / `0` reserved), and inspected `/account/orders` + `/account/orders/589c95ad-...`.
  - **Admin Operations & Responsive Mobile (`375×812`)**: Signed in as `step72_admin@flashcart.test`, verified live `/admin` KPIs (`₹8,238.00` confirmed paid revenue, `22` total orders), created product `#379` & campaign `#437`, inspected `/admin/orders` audit drawer, and verified zero horizontal overflow (`width = 375`) across `/account/orders`, `/cart`, `/flash-sales`, and `/admin` with `0` FlashCart application console errors.

---

## 12. CI Verification Results (Part F)

| Gate Command | Result | Duration / Scope | Natural Exit (No `--test-force-exit`) |
|---|---|---|---|
| `node --check` across 6 backend entry/script files | **PASS** | `0` syntax errors | Yes |
| `cd server && npm run migrate` (×2) | **PASS** | `15` migrations idempotently applied/skipped | Yes |
| `cd server && npm run test:unit` | **PASS** | `60 / 60` (`10` suites), `2,567.97 ms` | Yes |
| `cd server && npm run test:integration` | **FAIL (173 pass, 2 fail counts, 1 skip)** | Full sequential suite `1,063,510.87 ms`: subtest `5 & 6` of `worker-runtime-lifecycle.test.js` timed out at `20s` due to shared queue backlog from prior suites; Razorpay Live API test skipped cleanly when env keys omitted | Yes (exited cleanly) |
| `worker-runtime-lifecycle.test.js` (isolated re-run) | **PASS** | `5 / 5`, `28,888.87 ms` | Yes |
| `razorpay-checkout.test.js` (with `RAZORPAY_KEY_*`) | **PASS** | `5 / 5`, `97,672.33 ms` (incl. `order_U7CSRYOmW2aPg8`) | Yes |
| `cd client && npm test` | **PASS** | `50 / 50`, `382.36 ms` | Yes |
| `cd client && npm run build` | **PASS** | `390 ms`, 30 chunks (`client/dist`) | Yes |
| `docker compose config -q` | **PASS** | Manifest valid (`COMPOSE_VALID`; live container boot `NOT VERIFIED`) | Yes |

---

## 13. Performance Limitations

1. **Hot-Row PostgreSQL Serialization**: Synchronous ACID writes still lock one row in `flash_sale_items` per item ID; over remote WAN TLS (`Neon`), individual winner transactions run `~318ms` (uncontended) up to `~2.9–3.8s` queued (`20` max pool connections), bounding sustained **durable winning commits** well below Redis's `>2,600–37,000 req/s` reject rate. High-volume events require co-located PostgreSQL/VPC peering and/or multi-bucket inventory partitioning (`N` sub-slots per item).
2. **Ingress IP Throttling on Shared NAT / Webhook Bursts**: Shared Redis token-bucket rate limiters shed localhost/single-IP bursts aggressively (`HTTP 429` for `120/150` multi-instance requests). Real multi-client WAN traffic distributes across distinct IPs, whereas shared gateway webhooks remain exposed to IP-based throttling (Defect #4).
3. **Catalog Checkout Unsupported**: Because `products` has no stock table and `orders` enforces `NOT NULL` flash-sale foreign keys, checkout applies strictly to flash-sale drops.

---

## 14. Known Defects *(Documented Only — No Unapproved Changes Made)*

| # | Severity | Area & Affected Files | Reproduction Evidence | Recommended Corrective Work |
|---|---|---|---|---|
| 1 | **MEDIUM** | Integration Suite Queue Isolation — [worker-runtime-lifecycle.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/tests/integration/worker-runtime-lifecycle.test.js#L282-L345) & earlier suites scheduling 300s jobs in [reservation-expiry.queue.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/queues/reservation-expiry.queue.js) | Full `npm run test:integration` (`17.7 min`) leaves expired 300s jobs in Redis `bull:reservation-expiry`; when subtest `5 & 6` starts `createInventoryReleaseWorker`, backlog processing starves its `50ms` test job beyond the `20s` timeout (`Error: Expiry job timed out`). Isolated run passes `5/5`. | Cancel scheduled test expiry jobs in every test `after()` hook (`cancelReservationExpiryJob`) or drain `reservationExpiryQueue` cleanly at the start of `worker-runtime-lifecycle.test.js`. |
| 2 | **LOW (P2 Sec)** | Timing-Unsafe Admin Key Check — [admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js#L8-L12) | `adminKey === expectedAdminKey` uses standard JS string equality rather than `crypto.timingSafeEqual`. | Hash both values (or pad to equal length) and compare using `crypto.timingSafeEqual` matching `timingSafeSignatureEqual`. |
| 3 | **LOW (P2 Ops)** | Webhook Route Shared Under `publicRateLimiter` — [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js#L139) | `POST /api/v1/payments/webhook` runs through IP-scoped `publicRateLimiter` (`capacity: 30, 10 req/s`); bursty Razorpay webhook retries could hit `429`. | Mount `/api/v1/payments/webhook` before `publicRateLimiter` or exempt signed webhook traffic with a higher dedicated gateway rate policy. |
| 4 | **LOW (Ops)** | `pg.Pool` Option Key Typo — [postgres.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/postgres.js#L10-L12) | Sets `"ssl-mode": { rejectUnauthorized: false }` instead of `node-postgres`'s `ssl` option (actual TLS comes from `POSTGRES_URL`). | Replace `"ssl-mode"` with explicit env-configurable `ssl` semantics (`sslmode=verify-full` for verified CA certificates). |
| 5 | **LOW (UI)** | Post-Cancel Blank `Order Items` Card — [PaymentPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/PaymentPage.jsx#L246-L250) | Cancelling an order on `/payment/:orderId` writes the unjoined `POST /cancel` response into `["checkout", "order", orderId]` cache, omitting `items` so `Order Items` renders empty until manual reload. | Keep existing `prev?.items` when merging cancelled status into `setQueryData`, or await `orderQuery.refetch()`. |
| 6 | **LOW (UI)** | Admin UX Polish — [AdminProductsPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminProductsPage.jsx), [AdminOrdersPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminOrdersPage.jsx), [AdminFlashSalesPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminFlashSalesPage.jsx) | Rightmost columns on `/admin/products` (`Actions`) & `/admin/orders` (`Created`, `Audit`) rely on horizontal scroll at `1280×800`; `"Active immediately"` create form rejects non-future timestamps. | Tighten admin table column spacing on `1280px` and auto-nudge or adjust client/server validation when creating an immediately active drop. |
| 7 | **LOW (Auth UX)** | Transient Redirect on Hard Navigation (`page.goto`) — Browser E2E (`/account`) | Direct cold URL load via `page.goto('/account')` briefly showed `"Checking session..."` and redirected to `/login` once before re-authenticating cleanly. | Audit `AuthContext` initialization timing vs `ProtectedRoute` loading state during hard reloads. |

---

## 15. Deployment Requirements

1. **Processes**: Deploy `api` (`node server.js`, `ENABLE_BACKGROUND_WORKERS=false`) separately from `worker` (`node worker.js`, `WORKER_HEALTH_PORT=3002`), running `node scripts/migrate.js` cleanly as a pre-deploy job.
2. **Environment & Secrets (`NODE_ENV=production`)**: Must set non-default `JWT_SECRET` (`>=16 chars`), `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, `SMTP_*`, explicit `CORS_ORIGIN`, `TRUST_PROXY` matching LB hops (e.g., `1`), plus Razorpay credentials (`PAYMENT_PROVIDER=razorpay`, `RAZORPAY_MODE=test`, `RAZORPAY_KEY_ID=rzp_test_*`, `RAZORPAY_KEY_SECRET`, non-empty `RAZORPAY_WEBHOOK_SECRET`).
3. **Topology & Security**: Route `/api/*` and SPA static `client/dist/` under the **same origin** behind TLS (so `HttpOnly` + `SameSite=Lax` + `Secure` refresh cookies operate without cross-site rejection), isolate `/metrics` & `:3002` worker health probes from public Internet ingress, configure Redis with AOF persistence (`appendonly yes`) and `noeviction` memory policy for BullMQ + quota keys, and expose a public HTTPS endpoint for Razorpay webhook callbacks.

---

## 16. Remaining Production Blockers

1. **Live-Money Payment Compliance & Guarded Onboarding**: `env.js` intentionally hard-blocks `RAZORPAY_MODE=live` and `rzp_live_*` keys; live-money acceptance, KYC webhook endpoint provisioning, chargeback/settlement reconciliation alerts, and real card/UPI verification have not occurred.
2. **Integration CI Flake (Defect #1)**: Clean up BullMQ test-queue teardown so the full sequential `npm run test:integration` CI gate passes `100%` deterministically without queue starvation.
3. **Co-Located PostgreSQL & Webhook Rate-Limit Exemption**: Move DB into the same cloud VPC as compute (eliminating remote WAN latency) and exempt/separate `POST /api/v1/payments/webhook` from `publicRateLimiter` before sustained high-traffic launches.

---

## 17. Final Readiness Decisions (Part J)

| Target Environment / Scope | Decision | Rationale |
|---|---|---|
| **A. Local Development Readiness** | **GO** | Full backend/frontend stack, migrations (`15/15`), unit tests (`60/60` BE + `50/50` FE), Compose validation, and Vite HMR verified cleanly. |
| **B. FlashCart Demonstration Readiness** | **GO** | Complete Admin & Customer storefront journeys work end-to-end with verified zero-oversell inventory physics, Test Mode checkout modal, and clean responsive UX. |
| **C. Razorpay Test Mode Integration Readiness** | **GO** | Verified against live Razorpay Test APIs (`order_U7CSRYOmW2aPg8`, `order_U7CexkWS77MYmz`), dual timing-safe HMACs, authorized-vs-captured FSM, and late-payment refund workflows. |
| **D. Staging Deployment Readiness** | **CONDITIONAL GO** | Ready once **Defect #1** (test queue isolation in CI), **Defect #3** (webhook rate-limit path separation), public HTTPS webhook routing, same-origin reverse proxy, and isolated `/metrics` firewall rules are configured. |
| **E. Live-Payment Production Readiness** | **NO-GO** | Live-money Razorpay keys are explicitly blocked by `env.js`, real financial settlement / webhook delivery against public TLS was not executed (`NOT VERIFIED`), synchronous WAN DB lock throughput limits peak winning burst capacity, and Defects #1–#7 remain open pending approval. |
