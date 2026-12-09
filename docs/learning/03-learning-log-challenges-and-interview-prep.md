# 03 — Learning Log, Challenges & Interview Prep

## 1. Step 11 & Step 12 Audit Findings & Technical Debt Resolved

During the baseline audit in Step 11 and remediation in Step 12, we encountered and resolved several real-world issues:

### Resolved 1: Circular / Duplicate Export Syntax Error in `cache.metrics.js`
- **Location**: `server/src/services/cache.metrics.js`
- **Problem**: The file imported `recordCacheRequest` from itself at line 1, while defining and exporting it at line 149.
- **Fix**: Removed self-import; clean named export definitions established. Verified via `node --check`.

### Resolved 2: Missing Metrics Import in `product.service.js`
- **Location**: `server/src/services/product.service.js`
- **Problem**: `measureRedisOperation`, `recordCacheRequest`, and `measureDatabaseFallback` were invoked without being imported.
- **Fix**: Added explicit named imports at top of file.

### Resolved 3: `ioredis` vs `node-redis` SET Expiration Syntax Error
- **Location**: `server/src/services/product.service.js` (line 181)
- **Problem**: The code executed `redis.set(cacheKey, JSON.stringify(product), { EX: PRODUCT_CACHE_TTL })`. In `ioredis` (which powers FlashCart), passing an options object to `.set()` passes `"[object Object]"` as the 3rd argument to Redis, triggering `Redis SET failed: ERR syntax error`.
- **Root Cause**: `node-redis` (the `redis` package) accepts `{ EX: seconds }`, whereas `ioredis` strictly expects positional arguments: `redis.set(key, value, "EX", seconds)`.
- **Fix**: Converted to `redis.set(cacheKey, JSON.stringify(product), "EX", PRODUCT_CACHE_TTL)`.
- **What We Learned**: Always check the specific client library API conventions when mixing or migrating Redis clients.

### Resolved 4: Centralized Error Middleware & 404 Route Handling
- **Location**: `server/src/middlewares/error.middleware.js` and `server/src/app.js`
- **Solution**: Created `errorHandler` and `notFoundHandler` returning uniform JSON responses and mounted `GET /metrics`.

### Resolved 5: Open Connection Handles Preventing Test Runner Exit
- **Location**: `server/tests/integration/product-cache.test.js`
- **Problem**: When running `npm test`, the integration suite finished all assertions successfully, but the Node process remained open without returning to the shell prompt.
- **Root Cause**: By inspecting active handles using `process._getActiveHandles()`, we discovered an open socket handle (`::1:6379`) originating from `emailQueue`'s producer Redis connection initialized at application module load time.
- **Fix**: Imported `closeEmailQueue()` in the integration test `after()` block alongside `server.close()`, `redis.quit()`, and `pool.end()`.
- **What We Learned**: Always audit background connection pools and queues when authoring integration tests. Singletons that initiate persistent connections on import must expose graceful close handlers.

### Resolved 6: Thundering Herd on Cold Cache Startup
- **Location**: `server/src/services/product.service.js` and `server/src/utils/lock.js`
- **Problem**: Firing 20 concurrent requests against a cold product endpoint triggered 20 parallel PostgreSQL queries.
- **Solution**: Implemented Redis mutex lock with polling backoff. Verified in `tests/integration/stampede.test.js` where all 20 concurrent requests succeeded with 200, while only the single lock winner queried the database and all remaining 19 requests resolved from Redis cache.

### Resolved 7: Rate Limiter Token Bucket Precision and Self-Eviction
- **Location**: `server/src/redis-scripts/rate-limit.script.js` and `server/src/middlewares/rate-limit.middleware.js`
- **Problem**: Naive rate limiters accumulate unused keys indefinitely in Redis, causing memory leaks over days of traffic.
- **Solution**: Computed dynamic expiration TTL based on the maximum refill time plus a 60-second buffer. The Lua script automatically applies `redis.call("EXPIRE", key, ttl)` on every evaluation, guaranteeing that inactive client buckets are completely purged from Redis without background cron jobs.

### Resolved 8: Enforcing Impossible Overselling at the Database Storage Engine
- **Location**: `server/src/schema/flash-sales/flash_sale.schema.sql` and `server/tests/integration/flash-sale-schema.test.js`
- **Challenge**: Guaranteeing zero overselling even if distributed application locks fail or network packets are duplicated.
- **Resolution**: Designed the `check_quantity_balance` check constraint in PostgreSQL. Verified via integration test that attempting to update `reserved_quantity` and `sold_quantity` beyond `allocated_quantity` throws PostgreSQL error `23514` and cleanly rolls back the query.

### Resolved 9: Multi-Instance Clock Skew in Distributed Rate Limiting
- **Location**: `server/src/redis-scripts/distributed-rate-limit.script.js` and `server/tests/integration/distributed-rate-limit.test.js`
- **Problem**: In a containerized environment, Node.js server system clocks drift by tens to hundreds of milliseconds, leading to unpredictable token refills and potential negative replenishment.
- **Solution**: Migrated Lua script to invoke `redis.call("TIME")` internally. Tested across two independent live HTTP server instances sharing Redis, verifying seamless cross-instance token synchronization and quota exhaustion.

### Resolved 10: Defending Against Distributed Credential Stuffing & Toll Fraud
- **Location**: `server/src/middlewares/rate-limit.middleware.js` and `server/src/routes/user.route.js`
- **Challenge**: Rotating IP proxy networks bypass IP rate limiting on login and OTP generation.
- **Resolution**: Designed dual-layer rate limiting. Requests must pass both IP volumetric screening and deterministic target account screening (`SHA-256(email)`). Verified via integration tests that even if a client varies headers or rotates requests, attempts targeting the same account are blocked with HTTP 429 after 5 attempts, and OTP dispatches are capped at 3 per 5 minutes.

### Resolved 11: Decoupling Purchase Velocity Throttling from Business Limits
- **Location**: `server/src/middlewares/rate-limit.middleware.js` and `server/tests/unit/purchase-rate-limit.test.js`
- **Problem**: Treating purchase rate limiting as purchase limit checks leads to fragile coupling between HTTP middleware and database inventory transactions.
- **Solution**: Built independent `userPurchaseRateLimiter` (2 requests/2s) and `saleGlobalRateLimiter` (500 capacity, 200/s refill). Verified through automated unit tests that rapid-fire purchase attempts from a single user are throttled with HTTP 429 after 2 requests, while permitting independent concurrent users to purchase without interference.

### Resolved 12: Anti-Hoarding Partial Unique Constraints for Temporary Reservations (Step 21)
- **Location**: `server/src/schema/reservations/reservation.schema.sql` and `server/tests/integration/reservation-schema.test.js`
- **Problem**: Malicious bots open multiple checkout sessions in parallel to hoard all available flash sale stock under `pending` reservations, starving other users. Applying a standard `UNIQUE(user_id, item_id)` constraint permanently prevents users from buying again even after a previous reservation expired or completed.
- **Solution**: Implemented a PostgreSQL partial unique index:
  `CREATE UNIQUE INDEX uq_user_pending_item_reservation ON inventory_reservations (user_id, flash_sale_item_id) WHERE status = 'pending';`
  Enforces strictly one pending hold at a time. Verified via integration tests that concurrent duplicate pending reservations are blocked with PostgreSQL SQLSTATE `23505`, while transitioning status to `confirmed` or `expired` immediately allows new legitimate reservations. Also verified SQLSTATE `23001` (`restrict_violation`) when attempting to delete parent records referenced by active reservations.

### Resolved 13: Parallel Test Interference via Shared Redis Rate Limiter Keys (Step 22)
- **Location**: `server/src/app.js` and `server/src/middlewares/rate-limit.middleware.js`
- **Problem**: Mounting `authRateLimiter` on `/api/v1/admin/flash-sales` caused admin tests and auth rate limiting tests to consume tokens from the identical Redis key (`ratelimit:auth_ip:127.0.0.1`), leading to test flakiness under Node's native parallel test runner.
- **Solution**: Decoupled rate-limiting tiers by creating an explicit `adminRateLimiter` (`prefix: "admin"`) with a dedicated key namespace (`ratelimit:admin:*`). This ensures parallel test suites running on `localhost` never pollute each other's rate limits. All 63 tests across 17 suites pass cleanly and deterministically.

### Resolved 14: Protecting Public Catalog Discovery from Database Stampedes (Step 23)
- **Location**: `server/src/services/flash-sale.service.js` and `server/tests/integration/flash-sale-public.test.js`
- **Problem**: During viral sale openings, thousands of users refresh the catalog concurrently. When cache keys expire, simultaneous PostgreSQL lookups cause connection pool exhaustion and query timeouts.
- **Solution**: Implemented distributed lock-gated cache-aside: on cache miss, requests attempt to acquire `lock:flashsale:detail:<id>`. Only the lock owner hits PostgreSQL and populates Redis with a jittered TTL (60s ±20%), while remaining threads back off with exponential retries and read from cache. Verified under 20 concurrent burst requests on a cold cache that all 20 succeed with zero connection errors and subsequent reads return in <2ms.

### Resolved 15: Atomic Concurrency and Cache Coherence in Lifecycle State Machine (Step 24)
- **Location**: `server/src/services/flash-sale.service.js` and `server/tests/integration/flash-sale-lifecycle.test.js`
- **Problem**: In concurrent multi-worker environments, an administrator pausing a sale and a background worker ending the same sale could interleave, overwriting status updates or reviving terminal states (`ended`, `cancelled`). Furthermore, if status changes without cache invalidation, shoppers could see stale "active" sales for up to a minute after an emergency pause.
- **Solution**: Built atomic conditional SQL updates (`UPDATE flash_sales SET status = $1 WHERE id = $2 AND status = ANY($allowedSources)`). If `rowCount === 0`, the service cleanly returns HTTP 409 Conflict without database locking contention. Coupled with instant Redis cache key eviction (`flashcart:flashsale:v1:detail:<id>` and `flashcart:flashsale:v1:list:*`), guaranteeing instant status visibility for shoppers. Verified across 10-thread parallel race tests and cache invalidation integration tests.

### Resolved 16: Advisory Lock Re-Entrancy under Connection Poolers (PgBouncer/Supabase) (Step 25)
- **Location**: `server/src/services/flash-sale-scheduler.service.js` and `server/tests/integration/flash-sale-scheduler.test.js`
- **Problem**: When attempting to use PostgreSQL session-level advisory locks (`pg_try_advisory_lock`) to elect a single scheduler worker instance, connection poolers operating in transaction mode multiplex distinct `pg.Pool` client connections onto the exact same backend server process (`SELECT pg_backend_pid() === 5380`). Because session advisory locks are re-entrant per server PID, distinct clients both evaluated `true`, defeating mutual exclusion.
- **Solution**: Coordinated background scheduler cluster mutual exclusion using Redis distributed locks (`acquireLock("lock:flashsale:scheduler:cluster", 8000)` / `releaseLock`) with atomic Lua ownership verification. Pair this with authoritative database clock transitions (`start_time <= CURRENT_TIMESTAMP` and `end_time <= CURRENT_TIMESTAMP`) and instant public cache invalidation. Verified with 6 integration tests proving zero duplicate execution and atomic campaign progression.

### Resolved 17: Eliminating Phantom Stock Leaks with Compensating Lua Rollbacks (Step 26)
- **Location**: `server/src/services/inventory-reservation.service.js` and `server/tests/integration/inventory-reservation.test.js`
- **Problem**: When reserving inventory in a dual-tier system (Redis fast path + PostgreSQL durable record), if Redis decrements stock but PostgreSQL aborts (e.g., connection timeout, foreign key violation, or partial unique index violation), Redis is left with depleted stock for items that were never actually reserved—a phantom stock leak.
- **Solution**: Implemented an automated compensating rollback mechanism. In the `catch` block of the PostgreSQL transaction, the service triggers `RELEASE_INVENTORY_LUA`, restoring the decremented stock counter, rolling back the user claim, and deleting the reservation key. Verified with integration tests where forced DB failures immediately restore Redis counters to their exact original values.

### Resolved 18: Preventing Reservation Multiplexing in Draft Orders (Step 27)
- **Location**: `server/src/schema/orders/order.schema.sql` and `server/tests/integration/order-creation.test.js`
- **Problem**: Without strict relationship constraints, an authenticated attacker holding a valid 5-minute reservation could submit multiple concurrent order creation requests, attempting to create multiple distinct orders from a single unit reservation.
- **Solution**: Enforced a physical unique constraint `uq_order_reservation UNIQUE (reservation_id)` in the PostgreSQL orders schema coupled with service-level ownership checks (`resv.user_id === userId`) and temporal expiry validation (`resv.expires_at > CURRENT_TIMESTAMP`). Verified with integration tests that duplicate attempts are rejected with HTTP 409 (`ORDER_ALREADY_EXISTS`) and cross-user theft is rejected with HTTP 403 (`UNAUTHORIZED_RESERVATION`).

### Resolved 19: Payload Fingerprinting in Idempotent Checkout Replays (Step 28)
- **Location**: `server/src/middlewares/idempotency.middleware.js` and `server/tests/integration/idempotent-checkout.test.js`
- **Problem**: When clients reuse idempotency keys across different mutation calls or tamper with the payload, simple key-based matching can erroneously return the cached response of a completely different order or reservation.
- **Solution**: Generated a SHA-256 hash of the incoming request body and stored it alongside the cached idempotency record in Redis. When a replay arrives with a matching key, the middleware compares the hash; if mismatched, it rejects the request with HTTP 422 (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`). Verified with integration tests that legitimate retries receive `X-Cache-Idempotency: HIT` while tampered payloads are blocked.

### Resolved 20: Precise & Resilient Timers with BullMQ Delayed Jobs (Step 29)
- **Location**: `server/src/queues/reservation-expiry.queue.js` and `server/tests/integration/reservation-expiry-queue.test.js`
- **Problem**: Releasing expired reservations using Redis keyspace `expired` events is lossy because Pub/Sub provides no delivery guarantees, while database cron polling puts excessive query load on PostgreSQL.
- **Solution**: Configured BullMQ delayed jobs (`reservation-expiry-queue`) backed by Redis Sorted Sets. Designed deterministic deduplication using `jobId: "resv-expiry-" + reservationId` and hooked automatic scheduling into the reservation transaction. Added job cancellation hooks (`cancelReservationExpiryJob`) for settled orders. Verified with integration tests that duplicate submissions do not duplicate jobs and delays are registered accurately to the millisecond.

### Resolved 21: Eliminating Double-Release Races on Expiration (Step 30)
- **Location**: `server/src/workers/inventory-release.worker.js` and `server/tests/integration/inventory-release-worker.test.js`
- **Problem**: When a customer's payment confirmation webhook races with the BullMQ expiration timer, both processes could attempt conflicting transitions, leading to active orders having their stock erroneously released back to the general pool.
- **Solution**: Guarded Redis stock restoration behind an atomic PostgreSQL conditional update (`UPDATE inventory_reservations SET status = 'expired' WHERE id = $1 AND status = 'pending'`). If payment confirms first, the row is no longer `pending`, resulting in `rowCount === 0`. The release worker detects this, skips execution, and leaves the Redis stock untouched. Verified via integration tests that settled reservations are never restored or marked expired.

### Resolved 22: Eliminating Client-Side Payment Tampering via Server-Authoritative Intents (Step 31)
- **Location**: `server/src/services/payment.service.js` and `server/tests/integration/payment-intent.test.js`
- **Problem**: Allowing clients to pass prices, currency, or promotion codes during payment intent creation creates severe financial vulnerabilities, allowing malicious actors to alter charge amounts.
- **Solution**: Designed the payment service to read the `total_amount` and `currency` directly from the immutable `orders` table. Validates order ownership (`order.user_id === userId`), status (`pending_payment`), and temporal validity (`order.expires_at > CURRENT_TIMESTAMP`). Verified with integration tests that expired orders or cross-user payment attempts are cleanly rejected.

### Resolved 23: Replay Attack Defense & Raw-Body Webhook Verification (Step 32)
- **Location**: `server/src/controllers/payments/payment.controller.js` and `server/tests/integration/payment-webhook.test.js`
- **Problem**: When payment gateways retry webhooks due to temporary downstream delays, re-running payment handlers can trigger duplicate order processing. Furthermore, express JSON body parsers alter JSON string whitespace, causing HMAC signature verification to fail.
- **Solution**: Applied `express.raw({ type: "application/json" })` strictly on webhook routes to preserve the exact raw byte stream for cryptographic validation. Coupled with atomic PostgreSQL deduplication (`INSERT INTO processed_webhooks ... ON CONFLICT (event_id) DO NOTHING`). Verified with integration tests that valid webhooks succeed, duplicate deliveries return HTTP 200 with `duplicate_skipped`, and tampered signatures are rejected with HTTP 401.

### Resolved 24: Atomic Multi-Table Settlement on Payment Success (Step 33)
- **Location**: `server/src/repositories/payment.repository.js` and `server/tests/integration/payment-success-settlement.test.js`
- **Problem**: When payment succeeds, updating orders and inventory in disconnected queries can lead to partial failure states (e.g. order marked paid, but inventory counters not updated, creating inventory leaks).
- **Solution**: Built an ACID settlement transaction: serializes payment intent rows with `FOR UPDATE`, atomically transitions `orders` to `paid`, confirms `inventory_reservations`, decrements `reserved_quantity`, and increments `sold_quantity`. Cancels the BullMQ delayed timer to eliminate redundant background jobs. Verified with integration tests that duplicate calls safely skip and database check constraints are strictly preserved.

### Resolved 25: Immediate Stock Recovery on User Cancellation & Payment Failure (Step 34)
- **Location**: `server/src/services/order.service.js` and `server/tests/integration/order-cancellation.test.js`
- **Problem**: In viral sales, waiting for 5-minute delayed job expiry when a user intentionally cancels or a payment method is declined creates unnecessary inventory deadlocks.
- **Solution**: Created `POST /api/v1/checkout/orders/:orderId/cancel` and wired `payment_intent.payment_failed` webhook handling to trigger immediate cancellation. Conditionally updates PostgreSQL `orders` where `status = 'pending_payment'`, marks the reservation `cancelled`, and immediately runs `RELEASE_INVENTORY_LUA` to restore Redis fast stock and clean user holds. Verified via integration tests that stock is instantly restored to full capacity and delayed BullMQ timers are cleanly removed.

### Resolved 26: Safe Auto-Refunds & Dangling BullMQ Teardown in Integration Tests (Step 35)
- **Location**: `server/src/services/payment.service.js`, `server/src/repositories/payment.repository.js`, and `server/tests/integration/late-payment-refund.test.js`
- **Problem**: Late-arriving `payment_intent.succeeded` webhooks after reservation expiration or cancellation cannot fulfill inventory without overselling. Additionally, importing `app.js` registers the `emailQueue` BullMQ producer connection, which prevents `node --test` from exiting after `Redis connection closed` unless `closeEmailQueue()` is called in `t.after`.
- **Solution**: Built server-side amount/currency validation and Redis mutex-guarded automated refunds (`payment_refunds` table with `UNIQUE (payment_intent_id)`), transitioning `orders` and `payment_intents` to `refunded` while keeping inventory untouched. Added `await closeEmailQueue()` to test teardown so the event loop exits cleanly. Verified all 4 test cases pass with zero overselling and idempotent replay safety.

### Resolved 27: Eliminating Dual-Write Event Loss with the Transactional Outbox (Step 36)
- **Location**: `server/src/schema/outbox/outbox.schema.sql`, `server/src/repositories/outbox.repository.js`, `server/src/repositories/payment.repository.js`, `server/src/repositories/order.repository.js`, and `server/tests/integration/transactional-outbox.test.js`
- **Problem**: Enqueuing async notification or downstream jobs directly to Redis after a PostgreSQL commit risks losing events if the process crashes or Redis is momentarily unavailable between commit and enqueue.
- **Solution**: Added `outbox_events` with partial index `WHERE status = 'pending'` and `uq_outbox_aggregate_event` deduplication, plus `OutboxRepository.enqueueEvent(..., client)` executed on the same transactional `client` as `order.paid`, `order.cancelled`, and `payment.refunded` mutations. Verified with 5 passing integration tests including explicit transaction rollback atomicity and duplicate suppression.

### Resolved 28: Eager `redisClient` Connection & `SKIP LOCKED` Outbox Relay (Step 37)
- **Location**: `server/src/queues/domain-events.queue.js`, `server/src/workers/outbox-publisher.worker.js`, `server/src/repositories/outbox.repository.js`, and `server/tests/integration/outbox-publisher.test.js`
- **Problem**: Importing `createBullMQProducerConnection` from `configs/redis.js` also initializes the module-level `redisClient`, causing standalone queue tests that omit `redisClient.quit()` to hang in teardown before printing output. Additionally, outbox workers must scale horizontally without double-claiming pending events.
- **Solution**: Implemented `FOR UPDATE SKIP LOCKED` batch claiming (`pending` -> `processing`), deterministic BullMQ `outbox-<id>` publishing, exponential retry backoff, dead-letter `'failed'` transitions, and stale `'processing'` crash recovery. Ensured test teardown closes both `domainEventsQueue` (plus its producer connection) and `redisClient`. All 5 integration assertions pass cleanly with exit code 0.

### Resolved 29: Preventing Duplicate Order Receipts on BullMQ At-Least-Once Retries (Step 38)
- **Location**: `server/src/services/mailer.js`, `server/src/workers/order-notification.worker.js`, and `server/tests/integration/order-notification-worker.test.js`
- **Problem**: When sending transactional emails asynchronously from `domain-events`, transient crashes or worker restarts after SMTP submission cause BullMQ retries that can spam shoppers with duplicate confirmation receipts.
- **Solution**: Added `buildOrderLifecycleEmailContent` / `sendOrderLifecycleEmail` (HTML-escaped templates for `order.paid`, `order.cancelled`, `payment.refunded`) and built `OrderNotificationWorker` with Redis distributed lock protection + post-delivery `flashcart:notif:sent:<outboxEventId>` markers. Verified all 3 integration scenarios pass: end-to-end `order.paid` outbox -> BullMQ -> escaped HTML email, cancellation/refund templates, and retry recovery after simulated SMTP failure.

### Resolved 30: Race-Free CAS Inventory Reconciliation & `closeReservationExpiryQueue` Socket Leak (Step 39)
- **Location**: `server/src/workers/inventory-reconciliation.worker.js`, `server/src/redis-scripts/inventory-reservation.script.js`, `server/src/queues/reservation-expiry.queue.js`, and `server/tests/integration/inventory-reconciliation.test.js`
- **Problem**: Unconditionally calling `SET` while reconciling Redis stock from PostgreSQL can overwrite live concurrent reservation decrements. Additionally, `closeReservationExpiryQueue()` only called `queue.close()` without calling `producerConnection.quit()`, leaving an open `IORedis` socket in integration tests.
- **Solution**: Implemented `RECONCILE_STOCK_CAS_LUA` (atomic compare-and-swap against observed Redis state), cluster-locked 3-phase reconciliation (overdue sweep + DB `reserved_quantity` repair + CAS Redis recovery), and added `producerConnection.quit()` to `closeReservationExpiryQueue()`. All 5 integration assertions passed in 25.16s with exit code 0.

### Resolved 31: Removing Pre-Lua PostgreSQL Reads Under 10,000-Request Bursts (Step 40)
- **Location**: `server/src/services/inventory-reservation.service.js`, `server/src/services/flash-sale.service.js`, `server/scripts/flash-sale-benchmark.js`, and `server/tests/integration/flash-sale-benchmark.test.js`
- **Problem**: `InventoryReservationService.reserve` originally queried PostgreSQL for item metadata and called `redisClient.exists()` on every attempt prior to running `RESERVE_INVENTORY_LUA`, forcing losing `SOLD_OUT` traffic onto `pg.Pool`.
- **Solution**: Added short-TTL Redis `item_meta` caching (evicted on campaign status changes) and lazy warming triggered only on `ERR_STOCK_NOT_INITIALIZED`. Verified via `npm run bench` (10,000 requests, 50 stock, 250 concurrency): `572.27 req/s`, `p50: 4.57ms`, `p99: 25.63ms`, `50` winners, `9,950` `SOLD_OUT`, `0` unexpected errors, and `zeroOversellVerified: true`.

### Resolved 32: Unified Prometheus Operational Metrics & W3C Trace Correlation (Step 41)
- **Location**: `server/src/services/metrics.service.js`, `server/src/middlewares/observability.middleware.js`, `server/src/app.js`, and `server/tests/integration/observability-metrics.test.js`
- **Problem**: `/metrics` initially only exposed product-cache counters with no HTTP latency histograms, checkout/webhook/outbox domain counters, or trace ID correlation in 5xx error logs.
- **Solution**: Built `observabilityMiddleware` (W3C `traceparent` + `X-Request-Id` + normalized route labels preventing 404 cardinality explosion) and registered HTTP + domain metrics onto `metricsRegistry`. Verified end-to-end with 8 passing unit and integration tests in 16.17s (exit code 0).

### Resolved 33: Single-Flight Connection Draining & Readiness Probes (Step 42)
- **Location**: `server/src/lifecycle/shutdown.js`, `server/src/app.js`, `server/server.js`, and `server/tests/integration/graceful-shutdown.test.js`
- **Problem**: `server.js` lacked `SIGTERM`/`SIGINT` draining and `/health/*` readiness probes, leaving active requests and BullMQ/DB handles vulnerable during restarts.
- **Solution**: Added rate-limit-exempt `/health/live` & `/health/ready` probes (`SELECT 1` + `PING` with bounded timeout and `503` on draining/degradation) plus idempotent single-flight `createShutdownManager` draining workers -> HTTP -> BullMQ queues -> Redis -> PostgreSQL pool. Verified all 4 integration assertions pass cleanly in 6.11s (exit code 0).

### Resolved 34: Production Secret Hardening & Atomic SQL Migration Wrapping (Step 43)
- **Location**: `server/src/configs/env.js`, `server/scripts/migrate.js`, `server/Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, and `server/tests/unit/deployment-readiness.test.js`
- **Problem**: Development fallback secrets (`test-admin-secret`, `mock_whsec_secret_123`) were active regardless of `NODE_ENV`, and raw `.sql` schema files contained explicit `BEGIN;/COMMIT;` blocks that would prematurely terminate an outer transaction in a migration runner.
- **Solution**: Enforced fail-fast secret checks in `validateEnv` for `NODE_ENV=production`, normalized boundary `BEGIN;/COMMIT;` wrappers inside `scripts/migrate.js` with `schema_migrations` tracking, created a non-root multi-stage `Dockerfile` and separated `api`/`worker` Compose stack with Redis AOF, and verified 37 unit tests + idempotent `npm run migrate` + `docker compose config -q`.

### Resolved 35: End-to-End Pipeline & Token-Bucket Refill Timing in Full Suite (Step 44)
- **Location**: `server/tests/integration/e2e-lifecycle.test.js` and `docs/operations/production-runbook.md`
- **Problem**: When combining the complete Golden Path (which took ~20.4s across remote PostgreSQL/Redis round-trips) with purchase velocity throttling (`0.5 tokens/sec`), the buyer's token bucket refilled cleanly back to capacity during the payment step, meaning two subsequent rapid clicks succeeded before the third click triggered HTTP `429`.
- **Solution**: Dedicated a contiguous 3-request rapid burst on a distinct test shopper to verify `429 RATE_LIMIT_EXCEEDED` deterministically alongside last-unit contention races, duplicate purchase/webhook handling, expiry race skipping, and emergency admin pause cache eviction. Documented operational recovery procedures in `docs/operations/production-runbook.md`.

---

## 2. Real-World Engineering Scenarios

### Scenario: The Dangerous Unsafe Lock Release
- **What happens**: Worker A acquires lock with a 3-second TTL. Worker A encounters an unexpected GC pause or long DB query taking 3.5 seconds. The lock expires. Worker B acquires the lock. Worker A resumes and executes `redis.del(lockKey)`. Worker A has now mistakenly deleted Worker B's lock! Worker C now acquires the lock while Worker B is still working, resulting in dual concurrent database querying.
- **Production Resolution**: Always generate a unique cryptographic token (`crypto.randomUUID()`) when acquiring the lock, and release it strictly using a Lua script that checks whether the stored value still matches the caller's UUID before executing `del`.

### Scenario: The "Silent Dual-Write" Fallacy
- **What happens**: A developer writes to PostgreSQL inside a transaction and then updates Redis cache in the same block. If the server crashes or network drops after the PostgreSQL commit but before the Redis update, Redis now has stale or wrong data permanently.
- **Production Resolution**: Always use cache invalidation (`DEL`) after the database commit, or rely on a transactional outbox / CDC (Change Data Capture) pattern for asynchronous cache updates. Furthermore, always set a TTL on cached values so that any inconsistency is self-healing over time.

---

## 3. Interview Preparation — Core Questions & Answers

### Q1: How do you handle session revocation in a distributed system without hitting the database on every request?
**Answer**:
"We implement a hybrid approach:
1. Issue short-lived JWT access tokens that carry the `session_id` and `user_id`.
2. On every request, verify the JWT cryptographic signature locally.
3. Check Redis for a cached session record with a short TTL (e.g., 30 seconds).
4. If the session is in Redis and active, allow the request. If it is a cache miss, query PostgreSQL and populate Redis.
5. On logout or account ban, immediately delete or update the Redis session key and mark the database session revoked. Even if Redis cache invalidation encounters a partial failure, the session becomes invalid as soon as the 30-second TTL expires."

### Q2: Why is deleting a cache entry preferred over updating a cache entry on a database write?
**Answer**:
"Updating the cache directly after a database write introduces concurrency race conditions:
Imagine Request A updates the DB with value 1, and Request B updates the DB with value 2. Due to network latency or thread scheduling, Request B might write to Redis first, and Request A writes second. The cache would now hold value 1 while the database holds value 2 — a permanent silent data corruption until the key expires.
By simply deleting (`DEL`) the cache key after the DB transaction commits, the next read will fetch the latest authoritative data from PostgreSQL and populate the cache cleanly."

### Q3: What is the difference between rate limiting, idempotency, and inventory reservation in an e-commerce flash sale?
**Answer**:
- **Rate Limiting**: Protects infrastructure and network boundaries by limiting the request frequency per IP or user (e.g. 10 requests per second via Token Bucket).
- **Purchase Limits**: Business rules restricting how many units a single customer can buy across a promotion (e.g. max 1 unit per customer).
- **Idempotency**: Guarantees that repeating the exact same network request (e.g. network retries with the same `Idempotency-Key`) does not execute the business operation twice (prevents double charging or duplicate orders).
- **Inventory Reservation**: Holds stock temporarily in a fast store (like Redis) for a short window (e.g. 5 minutes) while payment is pending. If payment succeeds, it becomes a permanent order; if expired, stock is restored.

### Q4: Why use a PostgreSQL Partial Unique Index instead of a standard unique constraint for inventory reservations?
**Answer**:
"A standard `UNIQUE(user_id, flash_sale_item_id)` constraint prevents duplicate rows forever across the table's entire lifespan. If a customer's 5-minute reservation expires or they cancel payment, they would be permanently blocked from trying again because the row already exists in history.
By using a Partial Unique Index:
```sql
CREATE UNIQUE INDEX uq_user_pending_item_reservation
ON inventory_reservations (user_id, flash_sale_item_id)
WHERE status = 'pending';
```
PostgreSQL only indexes and enforces uniqueness on rows that currently have `status = 'pending'`. The moment a row transitions to `confirmed`, `expired`, or `cancelled`, it exits the index filter, allowing the user to initiate a fresh reservation if their overall promotion purchase limit permits. It also keeps the index structure small and fast because terminal rows do not bloat the index."

### Q5: How do you prevent promotional pricing collisions where the same product is scheduled in two overlapping flash sales?
**Answer**:
"We enforce temporal non-overlap using PostgreSQL's native `OVERLAPS` operator:
```sql
SELECT fs.id, fs.title FROM flash_sales fs
JOIN flash_sale_items fsi ON fs.id = fsi.flash_sale_id
WHERE fsi.product_id = $1
  AND fs.status IN ('scheduled', 'active', 'paused')
  AND (fs.start_time, fs.end_time) OVERLAPS ($2::timestamptz, $3::timestamptz);
```
Checking this during item enrollment within a transactional boundary prevents overlapping campaigns for the same product, eliminating pricing ambiguity and split inventory counters before the sale goes live."

### Q6: How do you handle cache stampedes when a viral flash sale catalog page expires?
**Answer**:
"We combine Distributed Locks (`SET key uuid PX ttl NX`) with Cache-Aside:
1. When a read misses the Redis cache, instead of having every thread query PostgreSQL, requests attempt to acquire a short-lived distributed mutex (`lock:flashsale:detail:<id>`).
2. The single thread that acquires the lock queries PostgreSQL, calculates computed fields (discount percentages, remaining stock), writes to Redis with a jittered TTL (to prevent synchronized future expirations), and releases the lock via an atomic Lua script.
3. The other concurrent threads detect that the lock is held, back off briefly with exponential delay (40ms, 60ms, 90ms), and re-read from Redis, which has now been refreshed by the winner.
4. If Redis completely fails, the system fails open and queries PostgreSQL directly as a fallback."

### Q7: Why use conditional atomic SQL rather than in-memory state machine checks for lifecycle transitions?
**Answer**:
"In-memory state checks (`if (sale.status === 'active') { sale.status = 'paused'; await save(); }`) are fundamentally vulnerable to Time-Of-Check to Time-Of-Use (TOCTOU) race conditions in distributed systems. Between the read and the write, another thread or worker could change the status.
By using conditional atomic SQL:
```sql
UPDATE flash_sales
SET status = 'paused', updated_at = CURRENT_TIMESTAMP
WHERE id = $1 AND status = ANY(ARRAY['active'])
RETURNING *;
```
The database storage engine evaluates the condition and applies the row lock at the exact microsecond of update. If another process altered the status in between, `rowCount` is 0, allowing the application to safely return a `409 Conflict` without data inconsistency or table-level locking."

### Q8: Why can PostgreSQL session advisory locks fail to provide mutual exclusion under connection poolers like PgBouncer?
**Answer**:
"PostgreSQL session advisory locks (`pg_try_advisory_lock`) are bound to the specific PostgreSQL backend server process (PID) handling the connection and are re-entrant within that session.
When an application uses a connection pooler in transaction pooling mode (such as PgBouncer, Supabase, or AWS RDS Proxy), the pooler multiplexes multiple incoming client connections from your Node.js `pg.Pool` onto a shared pool of backend server processes. If two scheduler instances check out connections that map to the same backend PID, both calls to `pg_try_advisory_lock` will return `true` because the backend PID sees it as the same session re-entering the lock.
To solve this in cloud-native microservices:
1. Use a dedicated distributed lock manager such as Redis (`SET lock_key uuid PX ttl NX`) with Lua-verified release.
2. If PostgreSQL advisory locks must be used, use transaction-level advisory locks (`pg_try_advisory_xact_lock`) within an explicit transaction block (`BEGIN ... COMMIT`), which automatically release at transaction end and do not persist across pooled sessions."

### Q9: How do you prevent inventory overselling during a 10,000 req/sec flash sale?
**Answer**:
"We implement a multi-layered defence:
1. **In-Memory Gating via Redis Lua**: Stock is initialized in Redis. When checkout requests arrive, an atomic Lua script evaluates both available stock and the user's `max_per_user` purchase quota in a single CPU execution cycle on Redis's single thread. If stock is insufficient, the request is rejected immediately (`ERR_SOLD_OUT`), deflecting 99% of excess traffic without touching the database.
2. **Durable Persistence with Compensating Rollback**: For winning requests, the backend writes a durable record into `inventory_reservations` and increments `reserved_quantity` in PostgreSQL within a transaction. If the database transaction fails for any reason, a compensating Lua script executes in Redis to restore the decremented stock counter immediately.
3. **Database Check Constraints**: At the storage engine level, `flash_sale_items` enforces `CHECK (reserved_quantity + sold_quantity <= allocated_quantity)`. Even if the cache tier were completely bypassed, PostgreSQL physically rejects any transaction that would cause an oversell."

### Q10: Why must orders snapshot item prices and have a 1:1 unique relation with reservations?
**Answer**:
"1. **Snapshotting Invariant**: In e-commerce flash sales, product prices and promotional discounts are volatile. If an order only stored foreign keys (`product_id`) and looked up current catalog pricing at billing time, a price increase or promotion completion would alter the final checkout charge unexpectedly. Persisting `unit_price`, `product_name`, and `sku` in `order_items` creates an immutable legal contract for that transaction.
2. **1-to-1 Reservation Invariant**: A temporary inventory reservation holds exactly N units of stock. If multiple orders could link to the same reservation ID, a customer could spawn multiple unpaid orders and attempt concurrent payments at a gateway, bypassing the allocation ceiling. A PostgreSQL unique constraint `UNIQUE (reservation_id)` physically prevents more than one order from being created per reservation hold."

### Q11: How do you design an idempotent checkout API capable of handling client retries and network drops safely?
**Answer**:
"We implement a three-state idempotency pattern backed by Redis:
1. **Pre-Flight In-Flight Lock**: When `POST /api/v1/checkout` is called with an `Idempotency-Key` header, the middleware executes `SET flashcart:idempotency:<userId>:<key> 'IN_FLIGHT' NX PX 30000`. If the key already exists as `IN_FLIGHT`, concurrent duplicate requests are rejected with `409 Conflict`.
2. **Payload Fingerprinting**: A SHA-256 hash of the request body is stored. If a client attempts to reuse the same idempotency key with different parameters, the API rejects it with `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`).
3. **Cached Response Replay**: When the order is successfully created in PostgreSQL, the complete response envelope (`statusCode`, `body`) is cached in Redis under state `RESOLVED` with a 24-hour TTL (`EX 86400`). Subsequent retries return the cached response immediately with `X-Cache-Idempotency: HIT` without re-executing business logic or creating duplicate database rows.
4. **Failure Cleansing**: If the server encounters an internal 500 error or connection failure before resolution, the in-flight key is deleted, allowing legitimate client retries."

### Q12: Why use BullMQ delayed jobs instead of Redis TTL key expiration events for inventory release?
**Answer**:
"1. **Lossy Delivery**: Redis keyspace expiration events (`__keyevent@*__:expired`) operate on Redis Pub/Sub, which is strictly fire-and-forget. If our backend instance crashes or is restarting when the 5-minute key expires, the notification is lost forever, resulting in permanently leaked/unreleased inventory.
2. **Non-Deterministic Timing**: Redis does not guarantee that a key expiration event fires the exact millisecond TTL reaches zero. Redis purges expired keys either when they are passively read or during random background sampling cycles, which can delay expiration events by tens of seconds or minutes.
3. **BullMQ Reliability**: BullMQ stores delayed jobs in Redis Sorted Sets (`zset`) with the execution timestamp as the score. It provides durable job persistence, automatic retries with exponential backoff on consumer failure, dead-letter tracking, and deterministic deduplication via custom `jobId`s."

### Q13: How do you handle race conditions between payment webhooks and expiration workers?
**Answer**:
"We resolve the race in PostgreSQL using conditional atomic SQL before executing any cache or third-party operations:
```sql
UPDATE inventory_reservations
SET status = 'expired', updated_at = CURRENT_TIMESTAMP
WHERE id = $1 AND status = 'pending'
RETURNING *;
```
1. If the payment webhook arrived first, it transitioned status to `confirmed`. When the expiration worker fires, `status = 'pending'` evaluates to false; the query updates `0` rows.
2. The expiration worker detects `rowCount === 0`, rolls back its transaction, and aborts without touching Redis stock counters.
3. Conversely, if the expiration worker fires first, it updates the row to `expired` (`rowCount === 1`), decrements `flash_sale_items.reserved_quantity`, marks any pending draft order `expired`, and restores Redis fast counters via Lua. When the late payment webhook subsequently arrives, it sees status `expired` and safely routes the transaction to the automated refund workflow (Step 35)."

### Q14: Why must payment intent amounts be derived strictly server-side?
**Answer**:
"Allowing the client to pass the payment amount in request parameters opens the system to critical price-tampering attacks where an attacker alters the payload to pay $1 instead of $599.
By enforcing that the backend looks up the immutable order record in PostgreSQL:
1. The server asserts that the order exists and belongs to the authenticated user.
2. The server verifies that the order is in `pending_payment` status and has not expired.
3. The server communicates directly with the payment gateway adapter, passing the snapshotted `order.total_amount` and `currency`. The client is only provided an opaque `client_secret` to complete payment with the gateway UI."

### Q15: How do you prevent replay attacks and race conditions on payment webhooks?
**Answer**:
"1. **Cryptographic HMAC Signature Verification**: Every webhook payload must be signed by the gateway using a shared secret. We verify the signature against the exact untouched raw byte stream (`express.raw()`) using constant-time string comparison or HMAC-SHA256 digests.
2. **Durable Idempotency Table (`processed_webhooks`)**:
   Before executing business logic, the application records `(event_id, provider, event_type)` into PostgreSQL:
   ```sql
   INSERT INTO processed_webhooks (event_id, provider, event_type, payload)
   VALUES ($1, $2, $3, $4)
   ON CONFLICT (event_id) DO NOTHING
   RETURNING id;
   ```
   If `rowCount === 0`, the event was already received; the server immediately responds `200 OK` (`duplicate_skipped`) without re-executing any order confirmations or sending duplicate customer notifications."

### Q16: How do you guarantee inventory conservation when transitioning a reserved item to sold?
**Answer**:
"In our relational schema, `flash_sale_items` enforces a durable check constraint:
`CHECK (reserved_quantity + sold_quantity <= allocated_quantity)`.
When a payment succeeds, the settlement transaction executes an atomic update:
```sql
UPDATE flash_sale_items
SET reserved_quantity = GREATEST(0, reserved_quantity - $qty),
    sold_quantity = sold_quantity + $qty,
    updated_at = CURRENT_TIMESTAMP
WHERE id = $itemId;
```
Because `reserved_quantity` decrements by the exact amount that `sold_quantity` increments, the net available stock is conserved without leaving any gap for overselling. Furthermore, if the reservation had already been released by an expiration timer, `reserved_quantity` is already 0, and the order status is no longer `pending_payment`, which causes the transaction to safely abort."

### Q17: Why should user cancellation synchronously restore Redis stock rather than waiting for background expiry?
**Answer**:
"During peak flash sale traffic, every single unit of inventory has high immediate liquidity.
1. If a user clicks 'Cancel Order' at minute 1 of their 5-minute lease, waiting for the BullMQ delayed timer leaves that stock unusable for the remaining 4 minutes.
2. By handling cancellation synchronously:
   - PostgreSQL updates `orders` to `cancelled` and marks `inventory_reservations` `cancelled`.
   - The backend immediately executes `RELEASE_INVENTORY_LUA` in Redis, restoring the available count in <1ms.
   - The user's quota key is cleared, allowing them to make a new reservation if desired.
   - The BullMQ delayed timer is cancelled via `job.remove()`, preventing wasted worker cycles."

### Q18: How do you handle a payment webhook that succeeds *after* the 5-minute reservation already expired?
**Answer**:
"Once the expiry worker releases the reservation back to the shared pool, another customer may buy that exact unit—so fulfilling the expired order would cause overselling.
1. **Atomic Gate**: Our settlement transaction updates `orders` strictly `WHERE status = 'pending_payment'`. Because the order is already `expired` or `cancelled`, `rowCount` is `0`.
2. **Compensating Auto-Refund**: `PaymentService` acquires a Redis mutex (`lock:payment:refund:<intentId>`), verifies no prior refund exists in `payment_refunds`, invokes `refundPaymentIntent` on the gateway adapter using the database's authoritative `amount` and `currency`, and inserts a durable audit record into `payment_refunds` (`UNIQUE (payment_intent_id)`) while transitioning both `orders` and `payment_intents` to `refunded`.
3. **Gateway Acknowledgement**: We return HTTP `200 OK` (`status: 'refund_initiated'`) so the gateway stops retrying while the customer automatically receives their money back."

### Q19: Why use the Transactional Outbox Pattern instead of publishing directly to BullMQ inside a service?
**Answer**:
"Publishing to PostgreSQL and Redis/BullMQ in the same request is a non-atomic dual-write across two separate storage engines (no 2PC):
1. **Crash Consistency**: If PostgreSQL commits `orders.status = 'paid'` and the Node process crashes before `queue.add(...)` reaches Redis, the event is lost forever. Writing to `outbox_events` using the exact same DB transaction `client` guarantees both commit or roll back together.
2. **No Phantom Events**: If an error triggers `ROLLBACK` later in the transaction, the outbox row vanishes automatically—no downstream consumer ever acts on rolled-back data.
3. **At-Least-Once Relay**: A separate relay worker (Step 37) polls `outbox_events` via a partial index (`WHERE status = 'pending'`) and pushes jobs into BullMQ with idempotent job IDs."

### Q20: How does `FOR UPDATE SKIP LOCKED` enable horizontal scaling in an outbox publisher worker?
**Answer**:
"When multiple outbox publisher replicas poll PostgreSQL concurrently:
1. Plain `SELECT ... WHERE status = 'pending'` causes workers to read the same rows and publish duplicate jobs.
2. `SELECT ... FOR UPDATE` avoids duplicates but forces Worker B to block waiting on Worker A's transaction.
3. `SELECT ... FOR UPDATE SKIP LOCKED` tells PostgreSQL to immediately skip any row locked by another worker and claim the next unlocked rows, committing `status = 'processing'` quickly before making any Redis/BullMQ network calls. Combined with stale `'processing'` recovery (`updated_at <= NOW() - 60s`), the cluster scales horizontally without blocking or stranding events on worker crashes."

### Q21: How do you prevent duplicate confirmation emails when a BullMQ worker retries after a partial failure?
**Answer**:
"1. **Idempotent Event Keying**: Every job carries the immutable `outboxEventId` from PostgreSQL.
2. **Mutex + Sent Marker Ordering**: Before calling SMTP, `OrderNotificationWorker` checks `flashcart:notif:sent:<outboxEventId>` and acquires a short Redis lock (`lock:notif:<outboxEventId>`). Crucially, the sent marker is persisted **only after** `sendMail()` succeeds—so SMTP errors remain retryable, while post-SMTP crashes or duplicate job deliveries return `ALREADY_SENT` safely without resending."

### Q22: How can a background inventory reconciliation worker repair Redis without causing overselling under live checkout load?
**Answer**:
"A naive `SET stock_key db_available` after reading PostgreSQL races with live `reserve_inventory.lua` calls: if a shopper decrements stock in the millisecond between DB read and Redis `SET`, the reconciliation write restores that unit and allows overselling.
We prevent this using **Compare-And-Swap (CAS) in Redis Lua** (`RECONCILE_STOCK_CAS_LUA`):
1. The worker reads `observedRaw` from Redis (or `__NIL__` if missing).
2. Inside Lua, it verifies `redis.call('GET', key) == observedRaw` before writing the PostgreSQL authoritative count.
3. If any concurrent shopper altered the Redis key in the meantime, Lua aborts with `ERR_CONCURRENT_MODIFICATION`, preserving exact real-time stock accuracy."

### Q23: How did load-testing 10,000 concurrent requests uncover and fix a subtle PostgreSQL bottleneck in FlashCart?
**Answer**:
"Even when Redis Lua gates inventory atomically, checking item/sale eligibility via a PostgreSQL query *before* executing Lua still sends all 10,000 requests to PostgreSQL—defeating Redis's load-shedding benefit for the 9,950 rejected buyers.
By caching item metadata in Redis (`item_meta` with 10s TTL + invalidation on admin FSM transitions) and removing the redundant pre-Lua `EXISTS` RTT (warming lazily only on `ERR_STOCK_NOT_INITIALIZED`), 99.5% of losing traffic terminated in Redis with `p50: 4.57ms` and `p99: 25.63ms`, zero DB errors, and verified zero overselling across all 10,000 attempts."

### Q24: Why must Express Prometheus HTTP metrics normalize route labels and collapse 404 paths?
**Answer**:
"Prometheus stores a distinct time series in memory for every unique combination of metric name and label values. If raw `req.originalUrl` is used as a `route` label, UUIDs (`/orders/a1b2...`) or internet bot scanners hitting random paths create millions of unique label values—exhausting Prometheus RAM (a label-cardinality explosion). Recording `(req.baseUrl || '') + req.route.path` for matched routes and `"__not_found__"` for 404 responses guarantees strictly bounded cardinality alongside accurate p50/p95/p99 endpoint latency."

### Q25: In what strict order must resources be torn down during graceful shutdown of a Node.js backend, and why?
**Answer**:
"1. **Mark readiness `503` (`draining`) first**: Stop load balancers from routing new traffic to the pod while keeping liveness green until teardown finishes.
2. **Stop background workers & schedulers**: Prevent new BullMQ jobs or cron ticks from starting mid-shutdown while letting running jobs finish.
3. **Drain HTTP (`server.close`)**: Wait for active checkout/webhook requests to finish processing and write responses.
4. **Close queues & Redis clients**: Only after HTTP handlers and workers are idle.
5. **Drain `pg.Pool` last**: Closing PostgreSQL earlier would cause active HTTP/worker transactions to fail mid-commit."

### Q26: Why separate `api` and `worker` containers in Docker Compose while sharing the same codebase/image?
**Answer**:
"Separating `api` (`ENABLE_BACKGROUND_WORKERS=false`) and `worker` (`ENABLE_BACKGROUND_WORKERS=true`) from a single immutable multi-stage image brings three production benefits:
1. **Independent Horizontal Scaling**: During flash-sale openings you can scale HTTP API pods from 2 to 20 behind a load balancer without spinning up 20 redundant scheduler/outbox/reconciliation loops.
2. **Fault Isolation**: A heavy batch or email retry spike inside the `worker` container cannot starve the Express event loop serving checkout HTTP requests.
3. **Zero-Drift Deployments**: One pre-flight `migrate` container applies ordered DDL via `schema_migrations` before either `api` or `worker` boots."

### Q27: Summarize how FlashCart achieves correctness across high concurrency, partial failures, and webhooks.
**Answer**:
"1. **High Concurrency Load Shedding**: Short-TTL Redis `item_meta` caching + single-RTT `RESERVE_INVENTORY_LUA` defects sold-out buyers in ~4.6ms p50 (`572.27 req/s` across a 10,000-request burst with 250 concurrency) while only winning buyers open PostgreSQL transactions.
2. **ACID & Constraint Guardrails**: Partial unique indexes prevent concurrent pending hoarding, `UNIQUE (reservation_id)` binds orders 1:1, conditional SQL `WHERE status = ...` stops expiry-vs-payment races, and `CHECK (reserved + sold <= allocated)` blocks oversell at the database engine.
3. **Resilience & Observability**: Compensating Lua rollbacks heal DB aborts, `OutboxPublisherWorker` + `OrderNotificationWorker` prevent lost or duplicate receipts, late webhooks auto-refund cleanly via `payment_refunds`, CAS reconciliation repairs Redis drift safely, `/metrics` exposes normalized Prometheus golden signals, and `createShutdownManager` drains connections in strict order."

---

## Phase N — Production Hardening Analysis & Interview Prep (Step 62)

### 1. System Defects, Root Causes & Proposed Fixes

1. **Webhook Raw-Body Override (`express.json()` before `express.raw()`)**:
   - *Root cause*: Mounting `app.use(express.json())` globally parses incoming JSON streams before route-level `express.raw()` executes on `/api/v1/payments/webhook`. Re-serializing `JSON.stringify(req.body)` changes whitespace/key ordering and breaks external HMAC verification (`x-razorpay-signature`).
   - *Proposed fix*: Capture raw bytes (`verify` hook or mount `express.raw()` ahead of `express.json()`) and compare digests using `crypto.timingSafeEqual`.
2. **5-Minute TTL Reset on `max_per_user`**:
   - *Root cause*: `PurchaseEligibilityService` (7-day claim tracking) was never wired into `InventoryReservationService.reserve()`. Meanwhile, `RESERVE_INVENTORY_LUA` expires `user_claim` at `lease_ttl = 300s` and DB unique index `uq_user_pending_item_reservation` inspects only `status = 'pending'`.
   - *Proposed fix*: Enforce lifetime claim totals across `pending` + `confirmed` rows in PostgreSQL + campaign-TTL Redis tracking, decrementing claimed quota only on cancellation/expiry (never on confirmation).
3. **PostgreSQL Lock-Order Inversion (`40P01` Deadlock Risk)**:
   - *Root cause*: `PaymentRepository.settleSuccessfulPayment` updates `orders` then `inventory_reservations`, whereas `InventoryReservationRepository.expireReservationAndOrder` updates `inventory_reservations` then `orders`.
   - *Proposed fix*: Acquire `FOR UPDATE` locks in identical canonical table order (`inventory_reservations -> orders -> flash_sale_items`) in both transactions.
4. **Email-Domain Admin Authorization**:
   - *Root cause*: `isAdminEmail` inspects string suffixes instead of database RBAC, exposing admin escalation if public registration accepts `@admin.flashcart.com`.
   - *Proposed fix*: Add `users.users.role` (`customer` | `admin`), force `customer` on public signup, and check DB-backed role inside `authorizeAdmin`.
5. **Single-Row Reservation Lock Contention**:
   - *Root cause*: Synchronous 4-round-trip PG transactions (`BEGIN`, `INSERT`, `UPDATE flash_sale_items`, `COMMIT`) on one row over default `pg.Pool` (`max: 10`) serialized winners (`6.26 req/s` on `1000/510` over Neon WAN TLS).
   - *Proposed fix*: Collapse DB TX work into a single SQL CTE (`WITH ins AS (...) UPDATE ...`), tune bounded `pg.Pool` size, co-locate PG/Redis/API in one VPC, and isolate heavy Redis Lua rejections (`p50: 2.97ms`) from winning commit throughput metrics.

### 2. Engineering Trade-Offs Evaluated
- **Gateway Adapter Abstraction (`PaymentGatewayAdapter`)**: Preserving `MockPaymentGatewayAdapter` while introducing `RazorpayPaymentGatewayAdapter` (Test Mode first) lets CI test complex webhook/refund invariants deterministically offline while production uses official Orders/Signature/Webhook verification without touching core `OrderService`.
- **Synchronous Single-RTT CTE vs. Async Queue Persistence**: Moving DB persistence completely off the HTTP path raises max theoretical RPS to 10k+, **but** single-node Redis cannot safely guarantee zero lost reservations under sudden Redis crash without multi-AZ WAL streaming (Kafka/replicated Streams). Optimizing synchronous PG TXs (CTE + pool tuning + regional DB) retains immediate financial durability without speculative oversell recovery gaps.
- **Rate Limiting vs. Per-User Limit vs. Idempotency**: Keeping all three layers separate ensures bots hitting HTTP limits (`429`) cannot starve Redis/DB, retries with the same `Idempotency-Key` replay cleanly (`201 HIT`), and genuine multi-purchase abuse fails business quotas (`409 USER_LIMIT_EXCEEDED`).

### 3. Production-Hardening Interview Questions & Answers

**Q28: Why did mounting `express.raw()` inside `payment.route.js` still fail to capture raw webhook bytes?**  
**Answer**: In Express middleware execution order, `app.use(express.json())` registered earlier consumes the readable HTTP stream (`req`) and sets `req.body` as a parsed JS object. By the time the sub-router's `express.raw()` runs, the stream is already ended, so `Buffer.isBuffer(req.body)` is false and `JSON.stringify(req.body)` produces bytes that may differ from the payment gateway's wire payload — invalidating the HMAC signature.

**Q29: Why is distinguishing 10,000 total requests at 250 concurrency from a 10,000 RPS SLO critical in performance engineering?**  
**Answer**: Across 10,000 attempts against 100 items, 99% fail fast in Redis Lua (`p50: 2.97ms`), yielding an aggregate throughput of `301 req/s`. However, if 510 out of 1,000 attempts *win* and hit a single PostgreSQL row lock over high-latency TLS, throughput collapses to `6.26 req/s`. Measuring aggregate RPS on mostly-rejected traffic hides write-lock contention; you must separately track Lua rejection throughput, winning PostgreSQL TX commit rate, rate-limit `429` shedding, and concurrent in-flight saturation.

**Q30: Why can opposite lock acquisition orders between `settleSuccessfulPayment` and `expireReservationAndOrder` deadlock PostgreSQL even though both use conditional `WHERE` clauses?**  
**Answer**: PostgreSQL acquires row-level `FOR UPDATE` / write locks at statement execution time inside an `MVCC` transaction. If Transaction A (settlement) locks `orders(id)` first and blocks waiting for `inventory_reservations(id)` while Transaction B (expiry) concurrently locked `inventory_reservations(id)` and now requests `orders(id)`, both hold what the other wants — forcing PostgreSQL's deadlock detector to abort one with `40P01`. Enforcing a strict total order on lock acquisition (`inventory_reservations -> orders -> flash_sale_items`) eliminates circular waits completely.

**Q31: Why must Razorpay Checkout frontend success callbacks (`handler`) still be verified on the backend before marking an order `paid`?**  
**Answer**: Browser JavaScript runs in an untrusted user environment where attackers can spoof or replay HTTP requests with fake payment statuses or modified rupee amounts. The backend fetches authoritative `total_amount` and `currency` from PostgreSQL, computes Razorpay Orders in minor units (`paise`), validates `HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)` (plus raw-body webhook signatures with `RAZORPAY_WEBHOOK_SECRET`), and settles state exclusively on the server.

---

## Step 64 — Database-Backed RBAC Deep Dive & Interview Prep

### Core Concepts
- **Authentication vs. Authorization (`AuthN` vs. `AuthZ`)**: *Authentication* verifies *who* the caller is (via signed JWT + active PostgreSQL/Redis session `authMiddleware`). *Authorization* verifies *what* that identity is allowed to do (`authorizeAdmin`). Confusing the two (e.g., relying on registration input like email domain) breaks least-privilege boundaries.
- **Role-Based Access Control (RBAC)**: Privileges derive from an explicit durable role (`customer` vs `admin` in `users.users.role` constrained by `CHECK (role IN ('customer', 'admin'))`), not derived client claims or domain heuristics.
- **Why Email-Domain Admin Checks Are Unsafe**: With open public registration, anyone claiming an address or registering under `@admin.flashcart.com` (or exploiting MX/DNS misconfiguration) escalates to administrator without operator approval.
- **Role Cache Invalidation & Split-Brain Defense**: Updating roles via `UserRoleService.setUserRole` writes PostgreSQL + `users.role_audit_logs` atomically inside a transaction, then deletes `auth:user:<id>` and `auth:session:<sid>` in Redis across all Node instances. Even if Redis retains stale `role: 'admin'` data (or misses invalidation), `authorizeAdmin` verifies `users.users.role` authoritatively in PostgreSQL and evicts drifted cache keys immediately — ensuring zero window of stale admin access.
- **Safe First-Admin Provisioning**: No admin email or password is ever hardcoded in migrations or application code. Public registration hardcodes `'customer'` and rejects `role`/`is_admin` fields. Operators bootstrap the first admin by running `npm run migrate`, completing normal OTP verification, and running `npm run role:set -- --email <verified-email> --role admin`.
- **Real-World Privilege Escalation Scenarios Prevented**:
  1. **Mass Assignment on Signup**: Sending `{ role: "admin" }` or `{ is_admin: true }` to `POST /api/auth/register` -> blocked (`400`) + SQL always writes `'customer'`.
  2. **Domain Spoofing**: Registering `attacker@admin.flashcart.com` -> receives `'customer'` role and `403 Forbidden` on `/api/v1/admin/*`.
  3. **Post-Demotion Token / Cache Replay**: A demoted admin reusing an unexpired JWT or stale Redis `auth:user:<id>` cache -> immediately denied `403` by PostgreSQL check in `authorizeAdmin`; subsequent `/api/auth/refresh-token` also projects `role: 'customer'`.

### Interview Questions & Follow-Ups
- **Q32: Why read PostgreSQL inside `authorizeAdmin` instead of relying purely on Redis `auth:user:<id>` cache (even with cache invalidation)?**  
  *A*: Cache invalidation is best-effort over the network and subject to Redis restarts, multi-step race conditions, or manual SQL role updates outside the app. Since admin endpoints represent `<0.1%` of traffic, reading `users.users.role` from PostgreSQL inside `authorizeAdmin` guarantees zero-delay revocation consistency across all instances while keeping high-traffic customer routes fast via Redis cache. *(Follow-up: How do you ensure existing customer JWTs don't stay stale for UX? Invalidate `auth:user:<id>` and `auth:session:<sid>` upon role update and inside `refreshTokenController`, and heal drifted Redis keys automatically when detected.)*
- **Q33: Why shouldn't an `admin` role claim live inside a long-lived JWT as the sole source of authorization?**  
  *A*: Stateless JWT claims cannot be revoked before expiry (`ACCESS_TOKEN_TTL = 10m`). If an admin is terminated or compromised, keeping only identity (`user_id`, `session_id`) in the JWT and checking server-side `users.users.role` ensures revocation takes effect immediately on the very next request.
- **Q34: How do you audit and safely roll back accidental admin promotion?**  
  *A*: Every transition logs `target_user_id`, `previous_role`, `new_role`, `actor`, `reason`, and `created_at` in `users.role_audit_logs` inside the same database transaction as `UPDATE users.users`. Demotion runs the exact same audited path via `npm run role:set -- --email <email> --role customer` (never logging secrets or tokens).

---

## Step 65 — Persistent `max_per_user` Enforcement & Window Eligibility

### Key Concepts
- **Inventory Availability vs. Per-User Eligibility**: *Inventory availability* (`allocated - reserved - sold`) protects global physical supply against overselling across all shoppers. *Per-user eligibility* (`claimed_quantity <= max_per_user`) enforces fairness for a single account across an entire campaign item. Even when 100 units remain in stock, a user who already bought `max_per_user` must be rejected cleanly with `409 USER_LIMIT_EXCEEDED`.
- **Why PostgreSQL Must Be the Source of Truth (`flash_sale_user_claims`)**:
  - Keeping quota only in Redis with a 300s reservation-hold TTL causes confirmed buyers to regain full quota 5 minutes after paying.
  - A partial unique index on `inventory_reservations` (`pending, confirmed`) only handles `max_per_user = 1`, not arbitrary `max_per_user > 1`.
  - Migration `reservations/002_user_claim_quotas.sql` adds `flash_sale_user_claims` (`UNIQUE (flash_sale_item_id, user_id)`, `CHECK (claimed_quantity >= 0)`). Every reservation atomically runs `INSERT ... ON CONFLICT DO UPDATE ... WHERE claimed_quantity + EXCLUDED.claimed_quantity <= max_per_user` inside the reservation DB transaction.
- **Lifecycle Policy & Exact-Once Release**:
  - **Pending hold**: Increments `claimed_quantity`.
  - **Confirmed payment**: Leaves `claimed_quantity` intact for the full campaign lifetime.
  - **Expired hold / User cancellation / Payment failure**: Conditional `WHERE status = 'pending'` transitions release quota **once** inside the same DB transaction before restoring Redis.
  - **Refund (late capture after expiry/cancellation)**: Does **not** re-release quota because expiry/cancellation already freed that hold's quota.
- **Redis as Fast Accelerator & Safe Rehydration**:
  - `RESERVE_INVENTORY_LUA` checks inventory sufficiency (`ERR_SOLD_OUT`) **before** `user_claim` existence so 99% sold-out traffic sheds in `<3 ms` without DB lookups.
  - Eligible requests missing `user_claim` (`ERR_CLAIM_NOT_INITIALIZED` after cold Redis start/eviction) call `warmUserClaim()` using `SET ... NX` populated from authoritative PostgreSQL `GREATEST(ledger_claimed, reservation_claimed)` and campaign-end TTL (`end_time - db_now + 3600s`).
  - `InventoryReconciliationWorker` repairs global stock without lowering user claim ledgers.
- **Independent Time-Window Enforcement (`start_time <= db_now < end_time`)**:
  - Both cached fast-path checks (`db_offset_ms`-adjusted clock) and PostgreSQL TX checks (`CURRENT_TIMESTAMP`) reject pre-start and post-end attempts (`409 SALE_NOT_STARTED` / `SALE_ENDED`) even when `FlashSaleSchedulerService` is disabled or lagging, while `updateFlashSaleStatus('active')` sets `start_time = LEAST(start_time, CURRENT_TIMESTAMP)` for explicit "Activate Now" launches.

### Interview Questions & Follow-Ups
- **Q35: Why does Redis Lua check `ERR_SOLD_OUT` before checking `ERR_CLAIM_NOT_INITIALIZED`?**  
  *A*: During a 10,000-user flash drop for 100 units, checking `stock_key` first drops all 9,900 sold-out attempts inside Redis Lua in milliseconds with zero PostgreSQL reads. Only when inventory actually remains does cold-user claim rehydration ever query `flash_sale_user_claims`.
- **Q36: What happens if two parallel requests from a cold-cache user race during `warmUserClaim()`?**  
  *A*: First, `warmUserClaim()` uses Redis `SET key value EX ttl NX`, so it never overwrites a concurrent winner's increment. Second, even if Redis were somehow bypassed or poisoned to `0`, PostgreSQL's atomic `INSERT ... ON CONFLICT (flash_sale_item_id, user_id) DO UPDATE ... WHERE claimed_quantity + EXCLUDED.claimed_quantity <= max_per_user` serializes the user's TXs on that unique row and rolls back Redis via compensating `RELEASE_INVENTORY_LUA`.
- **Q37: Why can't relying solely on `FlashSaleSchedulerService` protect campaign end times?**  
  *A*: Schedulers run on intervals (`10s`), may experience network pauses, or can be disabled (`ENABLE_BACKGROUND_WORKERS=false`). Checking authoritative PostgreSQL `CURRENT_TIMESTAMP` inside both cached metadata offsets and the durable reservation transaction enforces `[start_time, end_time)` on the exact millisecond regardless of worker liveness.
- **Q38: Should Redis `SET ... EX` use a fixed 300s TTL for `user_claim` or campaign-end-aware TTL?**  
  *A*: Hold metadata (`resv_key`) uses 300s matching the checkout payment lease, whereas `user_claim` must use campaign-end-aware TTL (plus safety buffer) backed by durable PostgreSQL `flash_sale_user_claims` so confirmed purchases remain enforced across the entire drop and survive Redis restarts.

---

## Step 66 — Canonical PostgreSQL Lock Ordering & Reservation Idempotency

### Key Concepts
- **PostgreSQL Row-Level Locks**: Explicit `SELECT ... FOR UPDATE`, `UPDATE`/`DELETE` statements, and Foreign Key child `INSERT`s (`FOR KEY SHARE` on referenced parent rows) acquire transactional row locks held until `COMMIT` or `ROLLBACK`.
- **Deadlock Formation (`SQLSTATE 40P01`)**:
  - Previously, `settleSuccessfulPayment` locked `payment_intents -> orders -> inventory_reservations -> flash_sale_items` while `expireReservationAndOrder` locked `inventory_reservations -> flash_sale_items -> orders` and `cancelOrderAndReservation` locked `orders -> inventory_reservations -> flash_sale_items`. Under concurrent webhook settlement and hold expiry/cancellation for the same checkout, transactions blocked in opposite orders (classic AB-BA cycle).
  - Similarly, `createReservation` previously updated `flash_sale_user_claims` *before* inserting `inventory_reservations` (which contends on `uq_user_pending_item_reservation` held by concurrent expiry/cancellation before touching `flash_sale_user_claims`).
- **Lock-Ordering Discipline & Bounded Deadlock Retry**:
  - Every multi-table transaction obeys one strict global DAG: `reservation_idempotency_keys -> inventory_reservations -> orders -> payment_intents -> flash_sale_user_claims -> flash_sale_items -> payment_refunds / outbox_events`.
  - Operations keyed by downstream IDs (`orderId` in cancellation/refund, `paymentIntentId` in settlement/failure) perform a fast unlocked read to resolve `reservation_id` first, then lock rows in canonical top-down order.
  - Shared helper [`withTransaction`](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/db-transaction.js) pairs canonical ordering with a bounded (max 3 attempts) exponential backoff + random jitter retry specifically for transient `40P01` deadlocks.
- **Idempotency Keys & Request Replay Semantics**:
  - `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` enforces `Idempotency-Key` via `requireIdempotency` (`scope: 'reserve'`). Missing/short keys return `400 IDEMPOTENCY_KEY_REQUIRED`.
  - Requests are fingerprinted via SHA-256 of `{ endpoint, saleId, itemId, body }` so reusing a key with different `quantity`, `saleId`, or `itemId` returns `422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`.
  - Records are isolated per `userId`; two different users sending the same `Idempotency-Key` operate independently.
  - Concurrent in-flight requests return `409 CONCURRENT_IDEMPOTENT_REQUEST` in Redis (or serialize cleanly via `uq_reservation_idempotency_user_key` in PG with compensating Redis rollback if they race past Redis).
- **Durable vs. Temporary Idempotency Records**:
  - Redis holds short-lived locks (`30s` `IN_FLIGHT`) and 24-hour fast HTTP replay snapshots. Because Redis can evict keys or fail between PostgreSQL `COMMIT` and cache population, migration `reservations/003_reservation_idempotency.sql` stores durable records in `reservation_idempotency_keys` (`UNIQUE (user_id, idempotency_key)`) plus `inventory_reservations.idempotency_key`.
  - `reservation_idempotency_keys.reservation_id` references `inventory_reservations(id) ON DELETE SET NULL`, and expired key cleanup only deletes from `reservation_idempotency_keys WHERE expires_at <= CURRENT_TIMESTAMP` — ensuring expired idempotency cleanup **never destroys reservation history**.
- **Client Retry Integration & Safe Failure Recovery**:
  - [CheckoutPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/CheckoutPage.jsx) and [checkout.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/checkout.js) persist `getOrCreateReserveIdempotencyKey` per `(saleId, itemId, quantity)` across transient retries and rotate/clear it only on parameter change, cancellation, expiry, or completed checkout.
  - On `/reserve`, `cacheClientErrors: false` deletes temporary Redis locks on `4xx`/`429`/`5xx` before DB commit so transient errors (e.g., temporary `429` or `SALE_NOT_STARTED`) can safely retry using the exact same `Idempotency-Key`.
- **Race-Condition Testing**:
  - [lock-ordering-idempotency.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/tests/integration/lock-ordering-idempotency.test.js) executes parallel `Promise.all` PostgreSQL transactions for settle-vs-expire, expire-vs-cancel, settle-vs-cancel, simultaneous same-key HTTP & DB races, and Redis-eviction fallback; [db-transaction-idempotency.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/tests/unit/db-transaction-idempotency.test.js) verifies SQLSTATE `40P01` injection recovery and client retry key persistence.

### Interview Questions & Follow-Ups
- **Q39: If `cancelOrderAndReservation(orderId)` or `settleSuccessfulPayment(paymentIntentId)` doesn't receive `reservationId`, how do you avoid locking `orders` or `payment_intents` before `inventory_reservations`?**  
  *A*: Execute an unlocked read (`SELECT ... WHERE id = $1`) before acquiring row locks to fetch `reservation_id` and `order_id`, then begin the transaction locking `inventory_reservations` (`FOR UPDATE`), then `orders`, then `payment_intents`. Re-check state and ownership *after* locks are acquired because another concurrent transaction may have transitioned the row before locks settled.
- **Q40: Why isn't Redis-only `requireIdempotency` middleware enough for flash-sale reservation creation?**  
  *A*: Redis is an in-memory cache that can evict keys under memory pressure or drop an un-awaited post-response `SET` right after PostgreSQL commits `inventory_reservations`. If `max_per_user > 1` (or stock refills after expiry), a retry after cache loss would allocate a second unit. Pairing Redis fast-path checks with a durable PostgreSQL `UNIQUE (user_id, idempotency_key)` constraint and compensating `RELEASE_INVENTORY_LUA` rollback guarantees exact-once reservation creation even under simultaneous DB races or Redis restarts.
- **Q41: Why can't retrying `40P01` deadlocks replace canonical lock ordering?**  
  *A*: Retrying inverted lock orders hides the root bug under low concurrency and causes cascading tail-latency amplification and wasted PG CPU rollbacks under flash-sale burst traffic. Canonical ordering eliminates structural lock cycles first; bounded `40P01` retry with random jitter exists strictly as defense-in-depth.
- **Q42: Why must expired rows in `reservation_idempotency_keys` use `ON DELETE SET NULL` (pointing to `inventory_reservations`) rather than embedding a `NOT NULL` parent dependency from `inventory_reservations`?**  
  *A*: Idempotency keys are short-lived replay tokens (`24h`), whereas `inventory_reservations` rows back orders, payments, accounting, and lifetime campaign quota audits. Keeping the foreign key optional from the idempotency ledger to `inventory_reservations` allows periodic idempotency table pruning without ever deleting historical reservations or orders.

---

## Step 67 — Explicit Worker Runtime, Resource Teardown & Full-Stack CI

### Key Concepts
- **API Process vs. Worker Process (`server.js` vs. `worker.js`)**:
  - Scaling stateless HTTP API replicas (`node server.js`, `ENABLE_BACKGROUND_WORKERS=false`) must never accidentally launch duplicate background schedulers or queue consumer fleets on every web pod.
  - Production deploys run [worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/worker.js) separately (`docker-compose.yml` `worker` service) orchestrating [worker-runtime.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/worker-runtime.js) with dedicated `/health/live`, `/health/ready`, `/health/workers`, and `/metrics` endpoints on `WORKER_HEALTH_PORT=3002`. Selective flags (`WORKER_RUN_*`) let operators scale individual queue consumers independently.
- **BullMQ Lifecycle & Job Retry / Crash Recovery**:
  - BullMQ producers use lazy initialization (`maxRetriesPerRequest: 1`) so API calls fail fast if Redis drops, while workers require `maxRetriesPerRequest: null` so `BRPOPLPUSH`/stream polling blocks safely without throwing max-retry errors.
  - If a worker crashes mid-job, Redis job locks expire after `lockDuration` or failed jobs retry automatically with exponential backoff; meanwhile `OutboxPublisherWorker.recoverStaleProcessingEvents()` reclaims orphaned `'processing'` DB outbox rows and `InventoryReconciliationWorker` sweeps overdue `'pending'` reservations missed during outages.
- **Graceful Shutdown & Test Teardown Hygiene**:
  - Ordered teardown clears `setInterval` loops while **awaiting any active in-flight tick (`activeTickPromise`/`activeCyclePromise`)**, closes BullMQ `Worker` instances AND explicitly calls `.quit()` on each worker's external `IORedis` connection, closes only initialized BullMQ `Queue` proxies (`closeAllQueues()`), closes idle HTTP keep-alive sockets (`server.closeIdleConnections()`), quits shared `redisClient`, and ends `pg.Pool`.
  - Refactoring `email.queue.js`, `reservation-expiry.queue.js`, `domain-events.queue.js`, and `email.worker.js` to lazy initialization eliminated hidden module-import sockets that previously forced `--test-force-exit`.
- **Full-Stack CI Architecture**:
  - [ci.yml](file:///Users/manvendrasingh/Desktop/FlashCart/.github/workflows/ci.yml) runs `backend-unit-and-config` (syntax + unit + Redis), `backend-integration` (Postgres 16 + Redis 7 service containers, idempotent `migrate`, natural `npm run test:integration` without `--test-force-exit`), `frontend-build-and-test` (`client` `npm test` + `vite build`), and `infra-validation` (`docker compose config -q`).

### Interview Questions & Follow-Ups
- **Q43: Why did integration tests hang without `--test-force-exit` even when every test called `redisClient.quit()` and `pool.end()`?**  
  *A*: BullMQ queue modules (`email.queue.js`, `reservation-expiry.queue.js`, `domain-events.queue.js`) and `email.worker.js` instantiated `new IORedis(...)` connections at module-import time (`createBullMQProducerConnection()` / `createBullMQWorkerConnection()`). Any test importing `app.js` opened up to three extra background Redis sockets even when unused, keeping the Node.js event loop alive forever. Lazy queue/worker factories + `closeAllQueues()` + explicit worker Redis `.quit()` fix the leak cleanly so `node --test` exits naturally.
- **Q44: When stopping a worker during rolling deployment, how do you prevent corrupting a mid-flight batch without stalling SIGKILL indefinitely?**  
  *A*: Flip readiness immediately to `503 draining`, stop scheduling new `setInterval` ticks while awaiting active batch promises (`activeTickPromise`/`activeCyclePromise`), call `worker.close()` so active BullMQ jobs either finish cleanly or release locks before `SHUTDOWN_TIMEOUT_MS`, and rely on transactional DB states (`FOR UPDATE SKIP LOCKED`, `WHERE status = 'pending'`) plus stale-lock sweepers for crash safety.

---

## Step 68 — Single-RTT Writable CTE, Cold-Start Coalescing, `pg.Pool` Tuning & Part E Benchmarks

### Key Concepts
- **Why Network Round-Trips Dominate Lock Hold Time**: Every sequential `await client.query(...)` between row lock acquisition (`UPDATE flash_sale_items`) and `COMMIT` forces the PostgreSQL backend to hold that row's exclusive lock across an entire network round-trip (`~0.5ms` local VPC, `~300–450ms` WAN TLS). Compressing eligibility checks, `FOR UPDATE` canonical hold check, `flash_sale_user_claims` upsert, `inventory_reservations` insert, and `flash_sale_items` update into **one PostgreSQL writable CTE (`WITH elig ..., pending_lock ..., claim_upsert ..., ins_resv ..., upd_item ...`)** shrinks row-lock hold time cleanly.
- **Eliminating Cold-Start T=0 PG Stampedes**: Originally `RESERVE_INVENTORY_LUA` returned `ERR_CLAIM_NOT_INITIALIZED` whenever `user_claim` was missing, causing all 200+ brand-new concurrent visitors at T=0 to stampede `pool.query(getAuthoritativeUserClaim)` before Redis decremented stock, starving `pg.Pool` (`timeout exceeded when trying to connect`). Adding batch non-zero claim hydration + a Redis `claims_hydrated:<item>` sentinel (`KEYS[4]`) in `warmStock`, plus in-process single-flight coalescing (`inflightStockWarms` & `inflightItemMeta`), eliminates T=0 PG reads for new users while preserving self-healing PG `claim_upsert` enforcement if an individual key is LRU-evicted.
- **Implicit Single-Statement ACID (`1 RTT`) vs Explicit `BEGIN/COMMIT` (`3+ RTT`)**: Every standalone PostgreSQL statement runs in an implicit ACID transaction. When `createReservation` executes without an external transaction or idempotency key, updating `flash_sale_items` relies on `CONSTRAINT check_quantity_balance CHECK (reserved_quantity + sold_quantity <= allocated_quantity)` (`SQLSTATE 23514`) so an allocation breach aborts and rolls back all CTEs automatically in **1 single RTT** (paired with bounded `40P01` deadlock retry via `withDeadlockRetry`).
- **Explicit `pg.Pool` & PgBouncer Sizing**: [postgres.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/postgres.js) & [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js) expose validated `PG_POOL_MAX` (`20`), `PG_POOL_IDLE_TIMEOUT_MS` (`30000`), `PG_POOL_CONNECTION_TIMEOUT_MS` (`15000`), and `PG_STATEMENT_TIMEOUT_MS` (`10000`). Sizing must satisfy `(API_replicas * PG_POOL_MAX) + (worker_replicas * PG_POOL_MAX) < DB max_connections`; larger pools do not bypass single-row `flash_sale_items` lock serialization, and PgBouncer (transaction pooling) is only needed once aggregate API + worker replicas exceed native Postgres backend limits.
- **Part E Measured Workloads (Remote Neon PostgreSQL + Local Redis; Docker stopped / local PG auth unavailable for separate co-located run)**:
  - **Before (`200` req / `25` stock / `50` conc)**: `12822.46ms` (`15.60 req/s`), `soldOut` tail up to `12540.22ms` due to cold `user_claim` PG contention.
  - **After (`200` req / `25` stock / `50` conc)**: `6807.64ms` (`29.38 req/s`), `winner p50 = 3390.98ms` (`min 305.77ms`), **`soldOut p50 = 1.9ms` (`max = 7.31ms`)**, `0` errors.
  - **10,000-Attempt Target (`10,000` req / `100` stock / `250` conc)**: `10547.57ms` (`948.09 req/s`), `100` winners (`p50 = 3938.58ms`), **`9,900` sold-out (`p50 = 3.37ms`, `max = 29.18ms`)**, `0` errors, `zeroOversellVerified = true`.
  - **High-Winner Contention (`200` req / `180` stock / `100` conc)**: `6280.13ms` (`31.85 req/s`), `180` PG commits (`p50 = 2636.9ms`, `max = 4547.4ms`), `0` errors, `zeroOversellVerified = true`.
  - **Sold-Out Burst (`5,000` req / `0` stock / `250` conc)**: `133.47ms` (**`37,462.47 req/s`**), `p50 = 5.81ms`, `max = 15.6ms`, `pgPoolSnapshot.totalCount = 1`, `0` errors.
  - **Multi-Instance HTTP Path (`150` req / `20` stock / `50` conc / `2` Express servers)**: Preserves `publicRateLimiter` & `flashSalePurchaseRateLimiter` (`120` `429` shed at `p50 = 5.64ms`, `20` reserved, `10` sold out, `0` errors, `zeroOversellVerified = true`).

### Interview Questions & Follow-Ups
- **Q45: Why does `upd_item` inside the 1-RTT autocommit CTE rely on PostgreSQL `CHECK (reserved_quantity + sold_quantity <= allocated_quantity)` instead of a filtered `WHERE ... <= allocated_quantity`?**  
  *A*: In a standalone autocommit CTE without `BEGIN...ROLLBACK`, if `ins_resv` succeeds and `upd_item` silently matches `0` rows via a `WHERE` filter, PostgreSQL treats the statement as having succeeded and commits `ins_resv` without updating `flash_sale_items`. Relying on the table `CHECK` constraint raises `SQLSTATE 23514`, which guarantees PostgreSQL aborts and rolls back every CTE in the statement atomically.
- **Q46: In `runHttpSaleLoadTest` (`150` requests at `50` concurrency), why did `~119-120` requests return `429` before reaching `RESERVE_INVENTORY_LUA`, and why is `10,000 RPS` not claimed across winners?**  
  *A*: In `app.js`, `publicRateLimiter` (`capacity: 30`, `10 req/s`) runs *before* `authMiddleware`, shedding same-IP localhost bursts via Redis in `~5.6ms` (`HTTP 429`). Meanwhile Redis-only `SOLD_OUT` rejection sustained **`37,462.47 req/s`**, whereas winning reservations are bound by synchronous PostgreSQL `flash_sale_items` single-row serialization and remote Neon WAN TLS RTT (`~31.85 req/s` at `180/200` high-winner ratio), so `10,000 RPS` of *durable PG commits* on a single hot row cannot honestly be claimed without inventory sharding or co-located DB infrastructure.

---

## Step 69 — Order, Payment, Refund & Webhook Finite-State Machines (FSM)

### Key Concepts
- **Finite-State Machines (FSMs) & Terminal States**: An FSM explicitly enumerates valid states, allowed `(from -> to)` transitions, triggering events, and absorbing **terminal states** (`confirmed`/`expired`/`cancelled` on reservations; `paid`/`refunded` on orders; `refunded` on payment intents; `succeeded` on refunds; `processed` on webhooks). Rejecting transitions outside the transition table prevents split-brain accounting (e.g., resurrecting an expired reservation into `confirmed`, or refunding without marking `payment_refunds`).
- **Conditional SQL Updates Inside Canonical Transactions**: Application `if (row.status === ...)` checks suffer from TOCTOU races under concurrency. Durable transitions must re-validate inside `FOR UPDATE` row locks (in canonical order `inventory_reservations -> orders -> payment_intents -> flash_sale_user_claims -> flash_sale_items -> payment_refunds/outbox_events`) and enforce `WHERE id = $1 AND status = ...` in SQL.
- **Webhook Claiming State Machine (`processing -> processed | failed`)**: Recording a webhook as permanently processed *before* executing side effects creates a crash-loss hazard: if payment settlement or refund throws `500`, the gateway's retry is dropped with `200 duplicate_skipped` and the customer is never settled or refunded. Claiming `'processing'` first, marking `'failed'` on exception, reclaiming stale/failed rows on retry, and returning `409` on concurrent active duplicates makes webhook delivery crash-safe.
- **Out-of-Order Events & Late-Payment Refunds**:
  - `payment_intent.payment_failed` arriving *after* `payment_intent.succeeded` must never overwrite `'succeeded'` or cancel `'paid'` orders (`WHERE status IN ('requires_payment_method', 'processing')`).
  - `payment_intent.succeeded` arriving *after* `'expired'` or `'cancelled'` (late payment or `succeeded` after earlier `payment_failed`) must never re-allocate released inventory; instead it initiates an idempotent refund workflow tracking `'pending' | 'succeeded' | 'failed'` independently in `payment_refunds`, transitioning `orders` to `'refunded'` ONLY upon confirmed refund success, and reconciling uncertain/pending refunds safely via `refund.succeeded`/`refund.failed` or provider polling.
- **Why a Payment Callback Is Never Proof of Payment**: Browser redirects or client-supplied POST fields (`status: 'paid'`, `amount: '0.01'`, query params on return URLs) can be forged, interrupted when a user closes their tab before redirect, or replayed. Only cryptographically verified server-to-server webhooks (or signed server-side gateway verification calls in Step 70) compared against authoritative server-side `amount` and `currency` may mutate payment/order states.

### Interview Questions & Follow-Ups
- **Q47: Why must `orders.status` stay `'expired'` (not `'refunded'`) while `payment_refunds.status` is `'pending'` or `'failed'`?**  
  *A*: Marking an order `'refunded'` when a gateway refund API is still `'pending'` or `'failed'` breaks financial reconciliation and blocks retry workflows. Tracking `payment_refunds` independently lets operators and reconcilers retry `'failed'` refunds or await asynchronous `refund.succeeded` webhooks while keeping inventory released and customer-facing order state accurate.
- **Q48: What happens if a webhook handler crashes halfway between `INSERT processed_webhooks` and committing `settleSuccessfulPayment`?**  
  *A*: With `002_webhook_processing_state.sql`, `processed_webhooks` starts in `'processing'`. If an unhandled error occurs, `markEventFailed` transitions it to `'failed'`; if the Node process crashes (`SIGKILL`), its `updated_at` timestamp ages past the stale lease window (`30s`). Either way, the gateway's retry reclaims the event (`status = 'processing'`, `attempts = attempts + 1`) and executes idempotent settlement safely.
- **Q49: If two identical `event.id` webhooks arrive at the exact same millisecond while Request 1 is still executing, should Request 2 return `200 duplicate_skipped` or `409 Conflict`?**  
  *A*: Returning `200 duplicate_skipped` prematurely while Request 1 is still `'processing'` tells the gateway to stop retrying even if Request 1 crashes 50ms later. Returning `409 EVENT_PROCESSING_IN_PROGRESS` tells the gateway to retry with backoff if Request 1 fails, while once Request 1 commits `'processed'`, any subsequent delivery cleanly returns `200 duplicate_skipped`.
- **Q50: In a late-payment race where `expireReservationAndOrder` wins 1ms before `payment_intent.succeeded` arrives, what prevents overselling if another customer already bought that released stock?**  
  *A*: `expireReservationAndOrder` commits `'expired'` on both `inventory_reservations` and `orders` and releases the unit atomically. When `settleSuccessfulPayment` acquires locks next, its conditional `WHERE status = 'pending_payment'` check fails (`ORDER_NOT_PENDING`), guaranteeing it never re-confirms stock; instead `PaymentService` invokes `_initiateLatePaymentRefund` using the distributed refund lock and `uq_payment_refunds_intent`.

---

## Step 70 — Razorpay Standard Checkout Integration (Test Mode Only)

### Key Concepts
- **Razorpay Order Lifecycle & Decimal-Safe Paise Arithmetic (`toCurrencySubunits`)**: Razorpay requires integer currency subunits (`499.00 INR` -> `49900` paise) created server-side via `POST /v1/orders` BEFORE opening Standard Checkout. Computing subunits with floating-point `Number(amount) * 100` risks IEEE-754 drift (`19.99 * 100 = 1998.9999999999998`); string regex decomposition computes exact integer subunits without float rounding errors.
- **Two Completely Distinct Signatures (Checkout vs. Webhook)**:
  1. **Standard Checkout Callback (`/orders/:orderId/verify`)**: Verifies `HMAC_SHA256(RAZORPAY_KEY_SECRET, "${razorpay_order_id}|${razorpay_payment_id}")` using `crypto.timingSafeEqual`, checks that `razorpay_order_id` matches the stored `payment_intents.provider_order_id` for that user's order, AND fetches `GET /v1/payments/:id` from Razorpay to verify authoritative `amount`, `currency`, and `status`.
  2. **Asynchronous Webhooks (`/webhook`)**: Verifies `HMAC_SHA256(RAZORPAY_WEBHOOK_SECRET, untouchedRawBodyBuffer)` (`X-Razorpay-Signature`) using `crypto.timingSafeEqual`, deduplicates via `X-Razorpay-Event-Id` in `processed_webhooks`, and never accepts `RAZORPAY_KEY_SECRET` as a substitute for `RAZORPAY_WEBHOOK_SECRET`.
- **Authorized vs. Captured Payments**: `payment.authorized` means the issuer authorized funds, NOT that FlashCart owns settled cash. FlashCart records `payment_intents.status = 'processing'` (`provider_status = 'authorized'`) and NEVER marks `orders.status = 'paid'` or increments `sold_quantity` until explicit `captured` confirmation (`payment.captured`, `order.paid` with captured entity, or `/verify` capture completion).
- **Late-Payment Refunds & Uncertain Timeouts**: If `payment.captured` arrives after reservation expiry or user cancellation, FlashCart triggers `POST /v1/payments/{pay_id}/refund` using the captured `provider_payment_id` (`pay_*`), maps Razorpay `"pending"` cleanly to internal `'pending'` (never prematurely `'refunded'`), promotes `'pending' -> 'succeeded'` on `refund.processed`, and recovers safely from network timeouts without duplicate refunds.
- **Sandbox & Local Webhook Limitations**: Test Mode keys (`rzp_test_*`) exercise live Razorpay `/v1/orders` creation and Checkout modals, while asynchronous server-to-server webhook delivery from Razorpay servers to `localhost` requires a public HTTPS webhook endpoint/tunnel (covered cleanly by both local wire-byte HMAC integration tests and live `/v1/orders` API tests).

### Interview Questions & Follow-Ups
- **Q51: Why must you create a Razorpay Order (`POST /v1/orders`) server-side instead of passing `amount` directly in browser Checkout options?**  
  *A*: Passing an orderless client amount lets a modified browser script open Checkout for `100` paise instead of `49900` paise. Creating `order_*` server-side from PostgreSQL order totals binds the Razorpay order to an immutable integer subunit amount and internal `order_id`, and FlashCart `/verify` also asserts `providerPayment.order_id === storedIntent.provider_order_id` and exact `amount_subunits`.
- **Q52: Why are `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` strictly separated?**  
  *A*: `RAZORPAY_KEY_SECRET` authenticates REST API requests and Checkout callback signatures (`order_id|payment_id`), whereas `RAZORPAY_WEBHOOK_SECRET` is configured per webhook destination to sign raw HTTP webhook bodies. Conflating them breaks standard Razorpay configuration, allows signature confusion if keys rotate independently, and violates least-privilege key hygiene.
- **Q53: If the Razorpay Checkout `handler(response)` fires in the browser with a valid signature, why does FlashCart also call `GET /v1/payments/:id` before marking the order paid?**  
  *A*: A valid `razorpay_signature` proves Razorpay generated that response for that order/payment pair, but in manual-capture or delayed-settlement scenarios a payment can still be `'authorized'` (uncaptured) rather than `'captured'`. Fetching `GET /v1/payments/:id` lets FlashCart distinguish `'authorized'` from `'captured'` and avoid fulfilling uncaptured orders.
- **Q54: What happens if a customer closes the browser immediately after OTP verification before `handler()` calls `/verify`?**  
  *A*: FlashCart does not rely solely on browser callbacks. Razorpay delivers `payment.captured` asynchronously to `POST /api/v1/payments/webhook`, which settles PostgreSQL, confirms inventory, cancels the expiry timer, and reconciles cleanly when the user revisits `PaymentPage` or `/account/orders`.

---

## Step 71 — Frontend Cart Polish, Query Deduplication & Scope Clarity

### Key Concepts
- **Why `useEffect` Fetches Duplicate Under `<StrictMode>` vs. TanStack Query `useQueries`**: React 19 `<StrictMode>` intentionally mounts -> unmounts -> remounts components on dev mount to surface side-effect bugs. Raw `useEffect(() => fetch())` calls lack deduplication/caching, so every mount fires a full batch of completed HTTP GET requests. Migrating `CartPage` to `useQueries` with shared `queryKey`s (`["flash-sales", "detail", id]`, `["products", "detail", id]`) deduplicates identical targets and reuses warm `QueryClient` cache (`staleTime: 30_000`) across route transitions.
- **How `AbortSignal` Consumption Changes StrictMode Network Behavior in TanStack Query v5**: Inspecting `@tanstack/query-core` (`#abortSignalConsumed`) shows that destructuring `signal` inside `queryFn` marks the query cancellable on `removeObserver` when observer count hits `0`—causing StrictMode's simulated unmount to abort the first request and force a second wire request on remount. Omitting `signal` in `CartPage`'s idempotent availability queries lets TanStack Query coalesce both StrictMode mounts onto a **single in-flight HTTP request (`0` canceled, `1` completed per unique ID)**.
- **CSS Grid `min-width: auto` Trap on Mobile (`375px`)**: Even when deep flex children apply `min-w-0` and `truncate`, a parent CSS Grid track item (`lg:col-span-8` without `min-w-0`) keeps intrinsic `min-width: auto`, letting long strings expand the mobile track wider than `100%` viewport (`466.95px` > `343px`). Adding `min-w-0` at the grid-child level restores clean containment and ellipsis truncation.

### Interview Questions & Follow-Ups
- **Q55: When fixing StrictMode duplicate requests, why didn't you remove `<StrictMode>` or add a manual `useRef` guard inside `useEffect`?**  
  *A*: Removing `<StrictMode>` masks real lifecycle bugs across the whole app, and a manual `useRef` flag skips cleanup/caching across navigations and fails to reuse cache warmed by catalog/flash-sale detail pages. Using TanStack Query `useQueries` with deduplicated IDs and shared keys keeps StrictMode intact while giving caching, error tracking, and single-click manual `refetchQueries`.
- **Q56: Why did `<div className="flex min-w-0 flex-1">` inside a cart card still overflow `375px` viewports initially?**  
  *A*: Its ancestor inside `<div className="grid gap-8 lg:grid-cols-12">` (`<div className="space-y-8 lg:col-span-8">` and `<section>`) lacked `min-w-0`. In CSS Grid, grid items default to `min-width: auto` unless constrained by `min-w-0`, overriding nested `flex-1 min-w-0` / `truncate` rules. Adding `min-w-0` on the grid children resolved the `466.95px` -> `343px` containment immediately.
- **Q57: Why keep Saved Catalog Items visible in `/cart` without enabling checkout instead of hiding catalog add-to-bag?**  
  *A*: Because `products` has no stock table and `orders`/`order_items` enforce `NOT NULL` flash-sale foreign keys, backend checkout applies strictly to flash drops. Making the bag cleanly separate **Flash-Sale Drops (Checkout Enabled)** from **Saved Catalog Items (Saved Only — Checkout Unavailable)** preserves price/status tracking UX without fabricating dead buttons or misrepresenting backend capabilities.

---

## Step 72 — Final Engineering Audit & Honest Production-Readiness Engineering

### Key Concepts
- **Sequential Test Queue Pollution (`worker-runtime-lifecycle.test.js`)**: Shared Redis state across sequential test files creates delayed time-bomb interference: 300-second BullMQ jobs scheduled by early suites become due 15+ minutes later and flood a later suite's worker when it connects, causing deterministic local isolation passes (`5/5` in `28.89s`) to flake in 17.7-minute sequential CI runs unless tests clean scheduled jobs cleanly in `after()` hooks.
- **Test Mode Verification != Live-Money Readiness**: Opening `checkout.razorpay.com` with `rzp_test_*` keys proves API wiring, server-side `POST /v1/orders` creation (`order_U7CSRYOmW2aPg8`), and dual HMAC checks, NOT live bank 3DS auth, settlement payouts, or webhook firewall rules on public TLS endpoints. Keeping `rzp_live_*` explicitly rejected in [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js#L87-L104) enforces safe defense-in-depth.

### Interview Questions & Follow-Ups
- **Q58: When `10,000` benchmark attempts complete in `3.82s` (`2,619 req/s`), can FlashCart claim `2,619 RPS` of checkout capacity?**  
  *A*: No. `9,900` of those requests exited in `~3.18ms` at the Redis Lua gate as `SOLD_OUT`, whereas the `100` winning PostgreSQL commits averaged `~2.9s` (`max 3.81s`) queuing behind `flash_sale_items` single-row locks over remote Neon WAN TLS. Honest capacity reporting separates fast Redis read/reject throughput from durable PG commit throughput (`reservedLatencyMs`).
- **Q59: Why report `PaymentPage.jsx` post-cancel blank `Order Items` (`setQueryData`) and `hasValidAdminKey` `===` comparison instead of silently patching them inside Step 72?**  
  *A*: A final engineering verification gate audits the *frozen* release candidate objectively and logs remaining defects with severity (`MEDIUM`/`LOW`), reproduction evidence, and fixes for an approved patch cycle rather than altering code mid-audit without re-running the full verification matrix.
















