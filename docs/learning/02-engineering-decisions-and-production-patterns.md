# 02 — Engineering Decisions & Production Patterns

This document records the architectural rationale, design trade-offs, and production considerations for every major engineering decision in FlashCart.

---

## Decision 1: Hybrid Stateless-Stateful Authentication (JWT + Redis Session Cache + PostgreSQL Fallback)

### Problem
In high-concurrency systems, standard stateless JWTs cannot be revoked immediately before their expiration timestamp (e.g. if a user logs out, is banned, or their password is changed). Conversely, querying PostgreSQL for every single HTTP request to check session validity creates a severe database bottleneck at 10,000 req/sec.

### Solution
1. Issue short-lived JWT access tokens containing `user_id` and `session_id`.
2. Inspect `auth:session:<session_id>` and `auth:user:<user_id>` in Redis with a short 30-second TTL.
3. If Redis hits: Validate session status in sub-millisecond memory without touching PostgreSQL.
4. If Redis misses: Query PostgreSQL (`auth.sessions` join `users.users`), then populate Redis.
5. If Redis fails or is down: Gracefully fall back to querying PostgreSQL directly rather than rejecting legitimate users.

### Trade-offs & Production Failure Modes
- **Cache Invalidation Latency**: Session revocation is either immediate (if Redis key is deleted on logout) or bounded by 30 seconds max.
- **Redis Availability**: If Redis crashes, PostgreSQL takes direct session read traffic. To protect PostgreSQL during a Redis outage, rate limiting must be aggressive.

---

## Decision 2: Cache-Aside with Write Invalidation for Product Catalog

### Problem
Product catalogs experience a high read-to-write ratio (99%+ reads). Hitting PostgreSQL for repeated product queries slows response times and exhausts database connection pool limits.

### Solution
Use the **Cache-Aside (Lazy Loading)** pattern:
1. Application queries Redis (`flashcart:product:v2:<id>`).
2. If hit: Serve directly.
3. If miss: Fetch from PostgreSQL, populate Redis with TTL (300 seconds), and return.
4. On write (Update/Delete): Write durably to PostgreSQL first, then explicitly invalidate (delete) the Redis cache key (`DEL flashcart:product:v2:<id>`).

### Trade-offs
- **Write Consistency**: We delete the cache rather than updating it inline to prevent race conditions where concurrent updates overwrite each other with stale cached data.
- **Client Driver Conventions (`ioredis` vs `node-redis`)**: The project standardizes on `ioredis`. In `ioredis`, TTL syntax is `redis.set(key, val, "EX", ttlSeconds)` rather than the object syntax `{ EX: ttlSeconds }` used in `node-redis`. Step 12 resolved this incompatibility.

---

## Decision 5: Centralized Express Error Handling Middleware

### Problem
When an unhandled exception or rejected Promise occurs in Express route handlers, default Express 4/5 behavior is to send an HTML-formatted error page containing full stack traces in non-production environments and unstandardized payloads. Frontends or mobile clients expect a uniform JSON contract: `{ success: false, error: { code, message } }`.

### Solution
Implement a dedicated 4-argument `errorHandler(err, req, res, next)` mounted at the bottom of the middleware chain:
- Inspect `err.statusCode` (defaulting to 500 for unhandled exceptions).
- Standardize error codes (`err.code || 'BAD_REQUEST' / 'INTERNAL_SERVER_ERROR'`).
- In production, sanitize 5xx messages to prevent internal leakage (`"An internal server error occurred."`).
- Log full stack traces on 5xx errors for backend observability.
- Pair with a wildcard `notFoundHandler` for clean 404 JSON responses (`ROUTE_NOT_FOUND`).

---

## Decision 6: Native Node.js Test Harness (`node:test`) vs Heavyweight Frameworks (Jest / Mocha)

### Problem
Setting up traditional test frameworks like Jest in modern Node.js applications using ES Modules (`"type": "module"`) often requires experimental flags, Babel, or ts-jest transpilers, introducing bloated node_modules, slow test startup times, and subtle ESM mock incompatibilities.

### Solution
Use Node.js's built-in native test runner (`node:test`) and assertion library (`node:assert/strict`):
- **Zero Dependencies**: Relies entirely on the Node.js runtime (v26).
- **First-Class ESM**: Native support for top-level `await`, dynamic imports, and ESM packages without transpilation.
- **High Performance**: 20 unit and integration tests execute in under 4.5 seconds (including real PostgreSQL queries and Redis roundtrips).
- **Reliable Cleanup**: Standard `before()` and `after()` lifecycle hooks guarantee that ephemeral test data and active connection handles (such as `emailQueue` and `redisClient`) are drained cleanly to prevent hanging test processes.

---

## Decision 7: Cache Stampede Mitigation via Distributed Mutex & Jittered Expiration

### Problem
During flash sales or viral traffic surges, the moment a hot product cache key expires or is invalidated, hundreds or thousands of concurrent user requests hit a cache miss at the same millisecond. If all requests query PostgreSQL simultaneously, the connection pool is instantly exhausted, leading to 504 gateway timeouts and database connection collapse.

### Solution
1. **Distributed Mutex Lock (`SET lock:<id> <uuid> NX PX 3000`)**:
   - Only the first concurrent request to miss the cache acquires the mutex and fetches the record from PostgreSQL.
   - The remaining requests sleep for a short backoff (40ms) and retry reading from Redis. Once the winner writes to Redis, all waiters get immediate cache hits without touching PostgreSQL.
2. **Safe Lock Release (Atomic Lua Script)**:
   - To prevent releasing a lock that expired and was re-acquired by a different worker, the release script verifies the unique UUID before deleting:
     ```lua
     if redis.call("get", KEYS[1]) == ARGV[1] then
         return redis.call("del", KEYS[1])
     else
         return 0
     end
     ```
3. **Randomized TTL Jitter (±20%)**:
   - Rather than static 300s TTLs, keys expire with a randomized spread (240s–360s), ensuring bulk-loaded catalog items do not expire in a synchronized avalanche.
4. **Multi-Key Invalidation**:
   - Products are dual-cached by ID (`flashcart:product:v2:id:<id>`) and SKU (`flashcart:product:v2:sku:<sku>`).
   - Mutations (`updateProduct`, `deleteProduct`) delete all related keys in a single atomic pipeline.

---

## Decision 8: Atomic Token Bucket Rate Limiter via Redis Lua vs Sliding Window Log

### Problem
In high-concurrency e-commerce flash sales, sudden request spikes can overwhelm authentication endpoints and application services. Fixed-window limiters suffer from boundary bursts (allowing 2x capacity at boundary crossings), and Sliding Window Log algorithms in Redis (storing individual request timestamps in Sorted Sets) consume $O(N)$ memory per client request, becoming prohibitively expensive under millions of requests.

### Solution
Implement the **Token Bucket Algorithm** inside an atomic Redis Lua script:
- **Constant Memory ($O(1)$)**: Each rate-limited entity (IP, User ID, or composite `IP:email`) occupies a single Redis Hash with just two numeric fields: `tokens` and `last_refill`.
- **Zero Race Conditions**: Redis executes the Lua script atomically, computing fractional token accumulation based on elapsed wall-clock time $\Delta t = \text{now} - \text{last\_refill}$, deducting requested tokens, and setting key expiration in a single round-trip.
- **Fail-Open Resilience**: If Redis encounters a transient failure or network timeout, the middleware logs the error and allows the request through (`fail-open`), ensuring that a cache issue does not cause a total outage for paying customers.
- **Standard Observability Headers**: Emits standard rate limiting headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on HTTP 429.

---

## Decision 10: Eliminating Multi-Instance Clock Skew via Redis TIME & SHA-256 Hashing

### Problem
When scaling Node.js to multiple horizontally autoscaled instances or containers, passing application-tier timestamps (`Date.now()`) to Redis token bucket calculations causes subtle bugs and race conditions due to server clock drift (e.g., Server 1's clock is 200ms behind Server 2). Furthermore, using raw email addresses or IPs as Redis keys exposes customer PII in Redis key spaces and log monitors.

### Solution
1. **Authoritative Clock inside Redis (`redis.call("TIME")`)**:
   - The Lua script fetches `[seconds, microseconds]` directly from the Redis server engine. Every request, regardless of which Node.js instance handled it, calculates token replenishment using the exact same atomic physical clock.
2. **Deterministic SHA-256 Key Hashing**:
   - All identifiers (`IP`, `user_id`, `email`) are transformed into a 128-bit truncated SHA-256 hex digest (`hashIdentifier(...)`). This prevents PII exposure while ensuring a fixed 32-character key footprint in Redis.
3. **Multi-Instance Verification**:
   - Verified in automated tests with two independent HTTP servers where token deductions on Server 1 immediately update remaining allowances on Server 2.

---

## Decision 11: Multi-Tier Dual-Layer Rate Limiting for Authentication Endpoints

### Problem
Single-dimensional rate limiting fails against modern attack vectors:
1. **IP-only limiters**: A distributed botnet using thousands of rotating residential proxies can launch a credential stuffing attack against a specific user account with only 1 attempt per IP, completely bypassing IP rate limits.
2. **Account-only limiters**: An attacker can flood an authentication endpoint with thousands of bogus emails from a single machine, causing server CPU exhaustion and filling database connection pools.

### Solution
Implement **Dual-Layer Hierarchical Rate Limiting**:
1. **Volumetric Layer (IP Shield)**: Applied at the router level across all `/api/auth` endpoints (`authIpRateLimiter`), bounding requests per IP (20 req/min).
2. **Identity Layer (Target Account Shield)**: Applied at specific endpoint handlers (`/login`, `/resend-otp`, `/verify-email`):
   - Keyed by `SHA-256(email)`.
   - Bounded to 5 attempts per 100 seconds for login.
   - Bounded to 3 sends per 5 minutes for OTP dispatch.
   - Configured with `failMode: "closed"` to guarantee password security during Redis outages.

---

## Decision 12: Flash Sale Ingress Gating vs Inventory Reservation vs Business Purchase Limits

### Problem
Engineers often confuse rate limiting with business purchase limits or idempotency:
- A rate limiter throttles how fast requests arrive over time ($R$ req/sec).
- A purchase limit restricts how many items an account can buy throughout the sale ($Q$ units per campaign).
- An idempotency key deduplicates identical network retries.
If all 10,000 customers hit the inventory reservation Lua script simultaneously, Redis single-thread latency spikes and queues back up.

### Solution
Place a **Two-Tier Purchase Rate Limiter** directly in front of the reservation pipeline:
1. `saleGlobalRateLimiter`: Sets an overall ingress ceiling (capacity 500, refill 200/sec) to ensure downstream Redis reservation operations never experience queue pile-up.
2. `userPurchaseRateLimiter`: Limits each individual user to 2 attempts per 2 seconds, stopping automated auto-clicker scripts without impeding a legitimate customer who needs to retry once.
3. **Fail-Closed on Purchase**: If Redis is unreachable, new purchase requests fail closed with HTTP 503 (`RATE_LIMIT_SERVICE_UNAVAILABLE`), guaranteeing that un-metered checkout bursts cannot bypass controls and cause warehouse inventory chaos.

---

## Decision 13: Atomic Purchase Limit Enforcement via Redis Hash & Rollback Lua

### Problem
When promotional items have limits such as `max_per_user = 1`, multi-threaded scalpers send parallel requests at the exact same millisecond. Relational database checks (`SELECT COUNT(*) FROM orders WHERE user_id = $1`) fail under concurrency because uncommitted transactions cannot see other pending transactions under `READ COMMITTED` isolation, allowing scalpers to buy multiple units.

### Solution
Implement an **Atomic Quota Gate** in Redis memory:
1. `CLAIM_PURCHASE_LIMIT_LUA`:
   - Inspects `HGET claimsKey userId`.
   - If `current + requested > maxPerUser`, returns `0` (`PURCHASE_LIMIT_EXCEEDED`).
   - If eligible, executes `HINCRBY claimsKey userId requested` and returns `1`.
   - Because Redis executes Lua scripts as a single atomic unit, 10 concurrent requests are strictly serialized; exactly 1 passes and 9 fail.
2. `RELEASE_PURCHASE_LIMIT_LUA`:
   - If the downstream reservation expires unpaid or the user cancels, the claimed quota is safely decremented (`HINCRBY -requested` or `HDEL`), restoring the user's eligibility.

---

## Decision 9: Durable Inventory Balance Invariants in PostgreSQL

### Problem
In high-concurrency systems, race conditions between simultaneous orders or buggy background reconciliation workers can cause inventory counters to desynchronize, causing overselling beyond the physically allocated warehouse stock. Relying solely on application-level checks (`if (reserved + sold <= allocated)`) is vulnerable to concurrent write interleaving under `READ COMMITTED` isolation levels.

### Solution
Push core business invariants directly into the PostgreSQL storage engine via database table constraints:
1. `CONSTRAINT check_quantity_balance CHECK (reserved_quantity + sold_quantity <= allocated_quantity)`
   - Guarantees at the storage engine level that no matter what concurrent SQL update or worker script executes, PostgreSQL will abort the transaction with error code `23514` (`check_violation`) if reserved stock plus sold stock exceeds allocated inventory.
2. `CONSTRAINT flash_sales_time_window_valid CHECK (end_time > start_time)`
   - Prevents retroactive or negatively scheduled flash sale windows.
3. `CONSTRAINT uq_flash_sale_product UNIQUE (flash_sale_id, product_id)`
   - Prevents duplicate promotional inventory records for the same product in a single campaign.

---

## Decision 3: Atomic Redis Lua Scripts for Concurrency Coordination

### Problem
Multi-step Redis operations (such as checking stock and decrementing, or verifying rate limits) are subject to race conditions if executed as separate commands over the network.

### Solution
Encapsulate multi-step logic inside Redis Lua scripts (e.g. `otp.script.js` for OTP issuance/verification, and planned Step 22 for inventory reservation). Redis executes Lua scripts as a single atomic unit, blocking other commands on that Redis thread during execution.

### Trade-offs
- Lua scripts must remain short and non-blocking (O(1) or small O(N)) to avoid increasing Redis latency.
- Lua execution errors must be handled and logged explicitly in Node.js.

---

## Decision 4: Separation of Ephemeral Coordination vs. Durable Storage

### Problem
Relying entirely on Redis for durable orders or payments risks permanent data loss on Redis crashes or eviction. Relying solely on PostgreSQL for 10,000 concurrent lock contentions creates database lock queue exhaustion and timeout storms.

### Solution
- **Redis**: Handles ultra-fast, short-lived reservations (5-minute lease), rate limiting, and BullMQ queues.
- **PostgreSQL**: Serves as the single authoritative source of truth for completed orders, payments, user identities, and durable inventory records.
- Redis and PostgreSQL are coordinated asynchronously via BullMQ jobs and reconciliation workers, rather than assuming impossible dual-write distributed atomicity.

---

## Decision 5: Partial Unique Index for Anti-Hoarding Inventory Reservations (Step 21)

### Problem
During flash sales, scalper bots fire rapid parallel requests to lock down stock without intending to buy all reserved units immediately, holding uncommitted inventory while normal users see "out of stock". If the unique constraint spans all rows across history (`UNIQUE(user_id, item_id)`), users who previously purchased an item or had an expired reservation can never buy again in subsequent cycles. Conversely, with no index, malicious users can open multiple tabs and create 10 pending reservations simultaneously.

### Solution
Use a PostgreSQL **Partial Unique Index**:
```sql
CREATE UNIQUE INDEX uq_user_pending_item_reservation
ON inventory_reservations (user_id, flash_sale_item_id)
WHERE status = 'pending';
```

### Benefits
1. **Zero-Overhead Anti-Hoarding**: Only rows where `status = 'pending'` are tracked in the B-Tree index. Once a reservation becomes `confirmed`, `expired`, or `cancelled`, it no longer occupies an index entry, allowing legitimate new reservations if purchase quota allows.
2. **Deterministic DB-Level Guarantee**: Even if an application server crashes between Redis reservation and DB insertion, or parallel Express instances interleave execution, PostgreSQL enforces that exactly one `pending` reservation exists per user per item.
3. **Storage Efficiency**: The partial index remains compact because completed orders and historical expired rows are excluded from the index structure.

---

## Decision 6: Foreign Key `ON DELETE RESTRICT` for Financial & Inventory Integrity

### Problem
Using `ON DELETE CASCADE` on flash sales or user records could inadvertently delete active `inventory_reservations` undergoing payment processing or reconciliation, leading to silent phantom payments and missing inventory records.

### Solution
Apply `ON DELETE RESTRICT` across all foreign keys on `inventory_reservations` (`flash_sales`, `flash_sale_items`, `users.users`). Any administrative deletion attempt against an entity with active or historical reservations is immediately blocked with PostgreSQL error code `23001` (`restrict_violation`).

---

## Decision 7: PostgreSQL Temporal `OVERLAPS` for Product Campaign Collision Prevention (Step 22)

### Problem
Merchants scheduling flash sales might accidentally enroll the same product into two concurrent or overlapping flash sales with differing promotional prices and inventory allocations. This causes inventory split-brain and customer confusion.

### Solution
Use PostgreSQL's native `OVERLAPS` operator during item enrollment:
```sql
SELECT fs.id, fs.title, fs.status, fs.start_time, fs.end_time
FROM flash_sales fs
JOIN flash_sale_items fsi ON fs.id = fsi.flash_sale_id
WHERE fsi.product_id = $1
  AND fs.status IN ('scheduled', 'active', 'paused')
  AND (fs.start_time, fs.end_time) OVERLAPS ($2::timestamptz, $3::timestamptz)
  AND ($4::bigint IS NULL OR fs.id <> $4)
LIMIT 1;
```
If an overlap is detected, the service rejects the request with HTTP `409 Conflict` before any transaction is committed.

---

## Decision 8: Catalog Price vs. Flash Price Invariant

### Problem
Pricing errors where a promotional flash price is higher than or equal to the catalog regular price erode customer trust and violate advertising standards.

### Solution
Enforce programmatic price assertions at the service layer: `flash_price < regular_price`. Rejection occurs with HTTP `422 Unprocessable Entity` (`FLASH_PRICE_MUST_BE_DISCOUNTED`).

---

## Decision 9: Mutex-Protected Cache-Aside for High-Traffic Campaign Catalog (Step 23)

### Problem
When high-traffic flash sales go live, thousands of users hit `GET /api/v1/flash-sales/:id` simultaneously. When the cache key expires, if all concurrent requests query PostgreSQL, a cache stampede occurs: DB connection pools are starved, queries time out, and latency spikes from 1ms to >5,000ms.

### Solution
Implement **Distributed Lock-Gated Cache-Aside**:
1. When cache misses, the application attempts to acquire a short-lived Redis lock `lock:flashsale:detail:<id>` with a 3,000ms TTL.
2. Only the single winning request is granted access to query PostgreSQL and re-populate the Redis cache with a jittered TTL (60s ±20%).
3. The remaining concurrent requests backoff with exponential retry delay (40ms, 60ms, 90ms...) and re-check Redis.
4. When the winner sets the key and releases the mutex, all waiting requests read directly from Redis.
5. In integration tests with 20 parallel threads on a cold cache, all 20 succeeded with 0 connection pool exhaustion and verified sub-millisecond subsequent reads.

---

## Decision 10: Atomic Conditional SQL for Race-Free State Machine Transitions (Step 24)

### Problem
In distributed production architectures with multiple API instances and background workers, state transitions (such as pausing a campaign or ending a sale) are subject to race conditions. If an application queries `SELECT status FROM flash_sales`, checks if it is `active` in memory, and then runs `UPDATE flash_sales SET status = 'paused'`, two concurrent requests can interleave, overwriting each other or violating business transitions (e.g. an automated worker reviving a cancelled campaign).

### Solution
Use conditional atomic SQL statements with `ANY($allowed_sources)`:
```sql
UPDATE flash_sales
SET status = $new_status,
    updated_at = CURRENT_TIMESTAMP
WHERE id = $id
  AND status = ANY($allowed_sources::varchar[])
RETURNING id, title, status, updated_at;
```
If `rowCount === 0`, PostgreSQL guarantees that the record's current state did not match the allowed preconditions at the instant of execution. The service detects this and returns HTTP `409 Conflict`. Under a 10-thread parallel race test, exactly 1 thread executes the update and 9 safely fail without database locks or deadlocks.

---

## Decision 11: Transaction-Pooler / PgBouncer Multiplexing & Redis Distributed Mutex Schedulers (Step 25)

### Problem
In cloud-native PostgreSQL deployments (such as Supabase, AWS RDS Proxy, or PgBouncer in transaction mode), multiple Node.js `pg.Pool` client connections are multiplexed onto a smaller set of backend PostgreSQL server processes. In our test environment, running `SELECT pg_backend_pid()` across two independent pooled clients returned identical backend process IDs (`5380`).

PostgreSQL session-level advisory locks (`pg_try_advisory_lock(int64)`) are re-entrant per session/PID. Consequently, when two concurrent scheduler instances or threads checked out connections from the pooler:
- Client A called `pg_try_advisory_lock(id)` -> returned `true` (acquired).
- Client B called `pg_try_advisory_lock(id)` on the same underlying backend PID -> returned `true` (re-entrant within the same server session).
- **Result:** Mutual exclusion broke, permitting dual background workers to simultaneously execute the campaign scheduler.

### Solution
Background scheduler mutual exclusion across distributed instances must be coordinated via **Redis Distributed Mutex Locks** (`acquireLock(key, ttl)` / `releaseLock(key, token)`) rather than PostgreSQL session-level advisory locks:
1. Schedulers acquire a distributed lock in Redis (`lock:flashsale:scheduler:cluster`) with a safe auto-expiring TTL (8,000ms).
2. The lock token is uniquely generated (UUID/nano timestamp) per execution.
3. Safe release is guaranteed via atomic Lua script checking `redis.call('get', KEYS[1]) == ARGV[1]`.
4. If a scheduler instance is already running or acquired the lock, other instances gracefully skip the cycle with 0 contention or deadlocks.
5. Authoritative database time (`start_time <= CURRENT_TIMESTAMP` and `end_time <= CURRENT_TIMESTAMP`) is retained in the SQL queries, ensuring zero reliance on container/VM clock drift.

---

## Decision 12: Dual-Tier Atomic Inventory Reservation with Compensating Rollback (Step 26)

### Problem
In high-concurrency flash sales (10,000 requests/sec), relying on database row-level locking (`SELECT ... FOR UPDATE`) exhausts connection pools and causes massive latency spikes and connection drops. Conversely, relying solely on Redis counters without durable database synchronization creates financial risk: a Redis restart, network partition, or unhandled dual-write error can cause phantom stock leaks or overselling.

### Solution
Implement a **Dual-Tier Reservation Architecture**:
1. **Tier 1 (Fast Gating via Atomic Redis Lua)**:
   - Uses `reserve_inventory.lua` to atomically verify stock availability, verify `max_per_user` quota limits, decrement remaining units, and register the 5-minute lease reservation metadata.
   - Any contention, sold-out state, or purchase limit breach is rejected at the in-memory tier in <1ms without touching PostgreSQL.
2. **Tier 2 (Durable System of Record via PostgreSQL Transaction)**:
   - Persists a row into `inventory_reservations` with status `pending` and `expires_at = CURRENT_TIMESTAMP + 5 minutes`.
   - Atomically increments `flash_sale_items.reserved_quantity`.
   - Protected by partial unique index `uq_user_pending_item_reservation` to durably block hoarding.
3. **Compensating Rollback (Two-Phase Safety)**:
   - If PostgreSQL insertion fails (e.g., connection timeout or unexpected error), the application immediately invokes `release_inventory.lua` on Redis.
   - This script restores the fast counter, decrements the user's active claim, and deletes the reservation key, guaranteeing zero phantom stock depletion.

---

## Decision 13: 1-to-1 Reservation Linking & Snapshotted Pricing Invariants (Step 27)

### Problem
If temporary inventory reservations are loosely coupled with orders, two dangerous vulnerabilities arise:
1. **Replay & Reservation Multiplexing**: A user could create multiple draft orders using a single 1-unit reservation hold, hoping to execute payment for all of them and exploit inventory gaps.
2. **Promotional Price Drift**: If product regular prices or flash-sale discounts update midway through a shopper's checkout window, the price charged at gateway authorization might disagree with the price agreed upon during reservation.

### Solution
1. **Enforce 1:1 Invariant in Database Schema**:
   The `orders` table includes a unique constraint on `reservation_id`:
   ```sql
   CONSTRAINT uq_order_reservation UNIQUE (reservation_id)
   ```
   PostgreSQL enforces at the storage engine level that a reservation cannot be referenced by more than one order across the entire database lifespan.
2. **Snapshotted Order Item Pricing**:
   When the order is drafted, `order_items` copies `flash_sale_items.flash_price` as `unit_price`, and persists `product_name` and `product_sku`. Even if the campaign completes, pauses, or changes prices, the order contract remains deterministic for the duration of its 5-minute payment window.

---

## Decision 14: Three-State Distributed Idempotency with Payload Verification (Step 28)

### Problem
During mobile checkouts or unstable wireless connections, network timeouts cause clients to retry `POST /api/v1/checkout` with identical idempotency headers. Without coordination:
- Concurrent retries could interleave and attempt dual order insertions.
- Replayed requests could fail with misleading 409 Conflict errors.
- A malicious actor could reuse an idempotency key with a tampered body payload to execute unauthorized state changes.

### Solution
Implement **Three-State Idempotency Middleware (`requireIdempotency`)**:
1. **IN_FLIGHT (Locking)**:
   - Acquired via `SET flashcart:idempotency:<userId>:<key> IN_FLIGHT NX PX 30000`.
   - Prevents race conditions from parallel duplicate requests hitting the server simultaneously.
2. **RESOLVED (Cached Replay)**:
   - Upon successful execution (2xx/4xx), the full response envelope is cached in Redis with a 24-hour TTL (`EX 86400`).
   - Retries serve directly from Redis with header `X-Cache-Idempotency: HIT` without touching PostgreSQL.
3. **Payload Fingerprinting**:
   - Computes a SHA-256 hash of `req.body`. If a client replays an existing key with altered parameters, the request is rejected with `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`).
4. **Failure Recovery**:
   - If a downstream handler encounters an unexpected 500 error or connection abortion, the Redis lock is deleted immediately, allowing the client to retry.

---

## Decision 15: BullMQ Delayed Queues vs Redis Keyspace Events for Inventory Expiration (Step 29)

### Problem
Temporary 5-minute inventory reservations must be reliably released if checkout is abandoned. Two native Redis alternatives exist but present severe operational drawbacks:
1. **Redis Keyspace Notifications (`__keyevent@*__:expired`)**:
   - Pub/Sub delivery is "fire-and-forget". If an application instance restarts or suffers GC pause, the message is permanently lost.
   - Keyspace events fire when a key is accessed or evicted by the internal passive sweep, meaning delay is non-deterministic (often minutes late).
2. **Periodic Cron Database Polling (`SELECT * FROM inventory_reservations WHERE status = 'pending' AND expires_at < NOW()`)**:
   - Sweeps hit PostgreSQL with heavy table-scans every 30–60 seconds, creating unnecessary DB load and locking contention.

### Solution
Use **BullMQ Delayed Jobs (`reservation-expiry-queue`)**:
- Uses Redis Sorted Sets (`wait:delayed`) under the hood with millisecond score precision.
- **Idempotency**: Jobs use deterministic ID `jobId: "resv-expiry-" + reservationId`, preventing duplicate timer enrollment on retries.
- **Durable Retry & Backoff**: If worker processing fails, BullMQ retries up to 3 times with exponential backoff.
- **Order Settled Cancellation**: If a user completes checkout early, the application invokes `cancelReservationExpiryJob(reservationId)` to remove the timer without waste.

---

## Decision 16: Resolving the Payment Confirmation vs Expiration Worker Race Condition (Step 30)

### Problem
A customer completes payment at minute 4:59. At minute 5:00, the payment gateway webhook and the BullMQ `reservation-expiry` worker fire concurrently. If the expiry worker runs naively, it could mark the order `expired` and restore stock to Redis for an order that the customer just paid for, causing catastrophic overselling and inventory imbalance.

### Solution
Implement **Conditional State Machine Ownership via Atomic SQL**:
1. In PostgreSQL, status expiration executes conditionally:
   ```sql
   UPDATE inventory_reservations
   SET status = 'expired', updated_at = CURRENT_TIMESTAMP
   WHERE id = $1 AND status = 'pending'
   RETURNING *;
   ```
2. **Atomic Winner Gate**:
   - If payment succeeded first, the webhook updated status to `confirmed`. The expiry worker's conditional update matches `0` rows (`rowCount === 0`).
   - The worker immediately detects `rowCount === 0`, rolls back its transaction, and **does not call Redis stock release**.
   - If the expiry worker wins the race, status transitions to `expired` (`rowCount === 1`), the pending order is marked `expired`, and Redis stock is safely restored via Lua.
   - Dual-execution is physically impossible at the PostgreSQL relational engine layer.

---

## Decision 17: Provider-Neutral Gateway Adapters & Server-Side Payment Initiation (Step 31)

### Problem
Directly coupling payment logic to a single vendor (such as Stripe or Razorpay) inside Express route handlers causes tight coupling, making testing difficult and locking the application into specific API structures. Furthermore, allowing frontend clients to submit charge amounts introduces critical financial vulnerabilities (e.g. price tampering).

### Solution
1. **Server-Side Dictation**:
   The backend retrieves `total_amount` and `currency` directly from the durable `orders` table. Frontend clients only provide `order_id`. Any request for an expired or settled order is rejected before reaching the payment gateway.
2. **Provider-Neutral Adapter Pattern**:
   Implemented `MockPaymentGatewayAdapter` adhering to standard payment gateway contracts:
   - `createPaymentIntent({ amount, currency, orderId, userId })`
   - `constructWebhookEvent(payloadString, signature)` with HMAC-SHA256 signature verification.
3. **Intent Tracking in PostgreSQL**:
   All gateway transactions are registered in `payment_intents` table linked to `order_id` and `user_id`. Subsequent requests for the same pending order idempotently return the existing intent without creating duplicate gateway objects.

---

## Decision 18: Exact Raw-Body Verification and Durable Webhook Deduplication (Step 32)

### Problem
Payment gateways operate under "at least once" delivery semantics, repeatedly sending webhooks for the same transaction. Furthermore, standard JSON parsers alter whitespace and key ordering, breaking cryptographic HMAC-SHA256 signature calculations.

### Solution
1. **Raw Body Ingestion**:
   Mounted `express.raw({ type: "application/json" })` strictly on `/api/v1/payments/webhook`, preserving the byte-for-byte stream required for HMAC verification before converting to JSON.
2. **Cryptographic Gateway Guard**:
   Signatures are verified via `crypto.createHmac('sha256', secret).update(rawBody).digest('hex')`. Tampered payloads or missing headers fail immediately with `401 Unauthorized` / `400 Bad Request`.
3. **Durable Deduplication (`processed_webhooks`)**:
   Every incoming event is recorded atomically:
   ```sql
   INSERT INTO processed_webhooks (event_id, provider, event_type, payload)
   VALUES ($1, $2, $3, $4)
   ON CONFLICT (event_id) DO NOTHING
   RETURNING id;
   ```
   If `rowCount === 0`, FlashCart acknowledges with HTTP `200 OK` (`duplicate_skipped`) without re-running business logic, eliminating duplicate processing loops while satisfying gateway retry monitors.

---

## Decision 19: All-or-Nothing Settlement & Zero-Oversell Quantity Balancing (Step 33)

### Problem
When receiving a payment success event, updating order status in isolation from inventory counters can cause inventory divergence if an application crash or connection blip occurs midway through. If `reserved_quantity` decrements without incrementing `sold_quantity`, flash sale capacity is artificially inflated.

### Solution
Wrap all settlement steps in a single atomic PostgreSQL transaction with row-level locking:
1. `SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE`: Serializes concurrent webhooks for the exact same payment intent.
2. `UPDATE orders SET status = 'paid', paid_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending_payment'`: Guarantees exact-once status transition.
3. `UPDATE inventory_reservations SET status = 'confirmed', confirmed_at = CURRENT_TIMESTAMP WHERE id = $1`: Commits the hold.
4. `UPDATE flash_sale_items SET reserved_quantity = GREATEST(0, reserved_quantity - $qty), sold_quantity = sold_quantity + $qty`: Converts temporary reserved stock into permanent sold stock in the same CPU cycle.
5. `cancelReservationExpiryJob(reservationId)`: Removes the delayed BullMQ expiry timer so the worker will not execute redundantly.

---

## Decision 20: Immediate Inventory Restoration on Explicit Abandonment (Step 34)

### Problem
If customers change their mind and abandon checkout, relying exclusively on the 5-minute delayed expiration timer artificially locks up scarce inventory. In a 10-minute flash sale, a 5-minute idle hold prevents other ready buyers from purchasing available items, dampening revenue and conversion rates.

### Solution
1. **Explicit Cancellation Endpoint (`POST /api/v1/checkout/orders/:orderId/cancel`)**:
   Allows shoppers to immediately release their claim.
2. **Atomic Relational Cancellation**:
   `UPDATE orders SET status = 'cancelled' WHERE id = $orderId AND status = 'pending_payment' RETURNING *`.
   If `rowCount === 1`, the reservation is cancelled and `reserved_quantity` is decremented in PostgreSQL.
3. **Sub-Millisecond Redis Stock Restoration**:
   Executes `RELEASE_INVENTORY_LUA` synchronously upon database commit. Stock is returned to the Redis in-memory counter within 1ms, and the customer's active hold is deleted so they can immediately select a different item.
4. **Gateway Failure Synchronization**:
   When the gateway issues `payment_intent.payment_failed`, the webhook handler triggers the same cancellation workflow, restoring stock immediately without waiting for lease timeouts.

---

## Decision 21: Automated Compensating Refunds for Late Payment Webhooks (Step 35)

### Problem
In mobile networks and bank 3D-Secure flows, a user may authorize payment just before the 5-minute reservation lease expires, while the gateway webhook reaches FlashCart at minute 5:02—after the BullMQ expiry worker already returned the item's stock to Redis and `reserved_quantity` to 0. Marking the order `paid` would oversell inventory; ignoring the webhook would keep the user's money without delivering goods.

### Solution
1. **Strict Inventory Preservation**:
   `settleSuccessfulPayment` only settles orders in `pending_payment` state. When `rowCount === 0`, it inspects `orders.status` under lock.
2. **Server-Side Verification**:
   Webhook `amount` and `currency` (when provided) are validated against the persisted `payment_intents` record (`PAYMENT_AMOUNT_MISMATCH` / `PAYMENT_CURRENCY_MISMATCH`) before any settlement or refund occurs.
3. **Mutex-Guarded Single-Refund Execution**:
   For `expired` or `cancelled` orders, `PaymentService` acquires `lock:payment:refund:<paymentIntentId>` in Redis, checks `payment_refunds` for prior records, invokes `gatewayAdapter.refundPaymentIntent(...)` using the authoritative database amount/currency, and persists an immutable audit record in `payment_refunds` (`UNIQUE (payment_intent_id)`) while transitioning both `orders` and `payment_intents` to `refunded`.

---

## Decision 22: Transactional Outbox Pattern vs Direct Queue Publishing (Step 36)

### Problem
Directly pushing events to Redis/BullMQ after a PostgreSQL commit creates a classic distributed **dual-write hazard**:
- If the Node.js process crashes or Redis times out after `COMMIT` but before `queue.add(...)`, the downstream notification/email event is permanently lost.
- Conversely, publishing to the queue before `COMMIT` risks emitting phantom events for transactions that subsequently roll back.

### Solution
1. **Atomic Local Event Persistence (`outbox_events`)**:
   All critical lifecycle transitions (`order.paid`, `order.cancelled`, `payment.refunded`) invoke `OutboxRepository.enqueueEvent(..., client)` inside the exact same PostgreSQL transaction (`BEGIN ... COMMIT`) using the shared `client`.
2. **Idempotent Emission**:
   The constraint `uq_outbox_aggregate_event UNIQUE (aggregate_type, aggregate_id, event_type)` paired with `ON CONFLICT DO NOTHING` guarantees duplicate execution paths cannot insert duplicate outbox events.
3. **Partial Index for Zero-Bloat Polling**:
   `CREATE INDEX idx_outbox_pending_available ON outbox_events (available_at, created_at) WHERE status = 'pending'` ensures downstream publisher workers (Step 37) scan only unpublished events without degrading as historical `published` rows grow.

---

## Decision 23: Short-Lock `FOR UPDATE SKIP LOCKED` Outbox Relay vs Long-Held Row Locks (Step 37)

### Problem
An outbox publisher worker must publish events to Redis/BullMQ without blocking peer relay workers or holding PostgreSQL row locks across network I/O. If a worker holds a `FOR UPDATE` lock open while waiting on Redis over the network, Redis latency spikes stall PostgreSQL connections across the cluster.

### Solution
1. **Claim-and-Commit First (`FOR UPDATE SKIP LOCKED`)**:
   `OutboxRepository.claimPendingEvents` claims a disjoint batch (`status = 'pending' -> 'processing'`) and commits the PostgreSQL transaction immediately before touching Redis. Peer workers skip locked rows via `SKIP LOCKED`, eliminating lock contention.
2. **Idempotent BullMQ Publishing**:
   Each event is published to `domain-events` with deterministic `jobId: outbox-<event.id>`. If a crash occurs after Redis enqueue but before `markPublished`, re-relaying is safely deduplicated by BullMQ.
3. **Bounded Exponential Backoff & Stale Recovery**:
   Transient publish failures schedule `available_at = NOW() + min(300, base * 2^retry_count)` until `MAX_RETRIES`, transitioning exhausted events to `'failed'`. Orphaned `'processing'` rows left by crashed workers are automatically reclaimed after `staleSeconds`.

---

## Decision 24: Idempotent Post-SMTP Notification Markers & Authoritative DB Hydration (Step 38)

### Problem
Even with a Transactional Outbox and `jobId` deduplication, BullMQ executes jobs with **at-least-once** delivery semantics. If the notification worker sends an order confirmation email via SMTP and crashes before BullMQ persists the job completion state, BullMQ retries the job—risking duplicate customer emails. Additionally, rendering unescaped customer names or product titles into HTML emails introduces HTML injection vulnerabilities.

### Solution
1. **Post-Delivery Sent Marker (`flashcart:notif:sent:<outboxEventId>`)**:
   Wrapped in a per-event Redis mutex (`lock:notif:<outboxEventId>`), the worker checks Redis first, executes SMTP delivery, and writes the 7-day sent marker **only after** SMTP succeeds. If SMTP throws, no marker is written so BullMQ retries cleanly; if the process crashes *after* SMTP succeeds, retries immediately see the marker (`ALREADY_SENT`) and skip duplicate emails.
2. **Authoritative Database Hydration & HTML Escaping**:
   Instead of trusting sparse queue event payloads alone, the worker joins `orders`, `users.users`, and `order_items` from PostgreSQL and passes all dynamic strings through `escapeHtml` inside `buildOrderLifecycleEmailContent`.

---

## Decision 25: Compare-And-Swap (CAS) Redis Healing During Live Traffic (Step 39)

### Problem
Periodic inventory reconciliation reads authoritative stock (`allocated - reserved - sold`) from PostgreSQL and repairs missing or drifted Redis counters. However, doing a naive `redis.set(stockKey, dbAvailable)` after an unsynchronized DB read introduces a race window: if a live shopper executes `reserve_inventory.lua` between the worker's `GET` and `SET`, the unconditional `SET` overwrites the decrement and allows overselling.

### Solution
1. **Atomic CAS Lua (`RECONCILE_STOCK_CAS_LUA`)**:
   The worker records `observedRaw` from Redis (or `"__NIL__"` if absent), refreshes `freshAvailable` from PostgreSQL, and passes both to Redis Lua. Lua checks whether the live Redis value still equals `observedRaw` before writing `freshAvailable`. If a concurrent reservation modified the key in between, Lua returns `ERR_CONCURRENT_MODIFICATION` and leaves the live counter untouched until the next sweep.
2. **Grace-Buffered Overdue Sweep**:
   Phase 1 sweeps overdue `pending` reservations only when `expires_at <= CURRENT_TIMESTAMP - 15 seconds`, avoiding contention with BullMQ's primary expiration worker firing at `T + 300s`.

---

## Decision 26: Deflecting 99.5% of Flash-Sale Burst Traffic in Redis Before Touching PostgreSQL (Step 40)

### Problem
Benchmarking revealed that calling `getFlashSaleItemDetails` (a PostgreSQL query) and `redisClient.exists(stockKey)` before `RESERVE_INVENTORY_LUA` would send 10,000 queries to PostgreSQL even when only 50 units exist—turning Redis Lua's fast gating into a database bottleneck.

### Solution
1. **Short-TTL Item Metadata Cache (`flashcart:flashsale:item_meta:<id>`, 10s TTL)**:
   `InventoryReservationService.getItemMeta` caches `flash_sale_id`, `max_per_user`, `item_status`, and `sale_status` in Redis and clears `flashcart:flashsale:item_meta:*` alongside catalog keys whenever admin status transitions occur (`invalidateFlashSaleCaches`).
2. **Lazy Stock Warming on `ERR_STOCK_NOT_INITIALIZED`**:
   Removed the extra pre-Lua `redis.exists(stockKey)` RTT; `reserve()` executes `RESERVE_INVENTORY_LUA` directly and warms from PostgreSQL only if Lua reports uninitialized stock.
3. **Measured Result (10,000 Requests, 50 Stock, Concurrency 250)**:
   Completed in `17,474.3ms` (`572.27 req/s`, `p50: 4.57ms`, `p95: 9.81ms`, `p99: 25.63ms`) with 50 winners, 9,950 `SOLD_OUT` rejections, 0 errors, and verified zero overselling.

---

## Decision 27: Cardinality-Safe Prometheus Routes & W3C `traceparent` Correlation (Step 41)

### Problem
Recording raw URLs (such as `/api/v1/checkout/orders/3fa85f64-...` or random 404 scanner paths) in Prometheus `route` labels creates unbounded time-series cardinality that crashes Prometheus memory. Furthermore, distributed microservices and asynchronous error logs need W3C-standard correlation IDs across gateways and Express error handlers.

### Solution
1. **Route Label Normalization (`observabilityMiddleware`)**:
   HTTP metrics capture `(req.baseUrl || "") + req.route.path` when matched to a route template, and collapse unmatched 404 probes into `"__not_found__"`, keeping label cardinality strictly bounded.
2. **W3C `traceparent` + Shared Registry**:
   Incoming `traceparent` headers preserve `traceId` while generating a fresh child `spanId` (`X-Request-Id` + `traceparent` response headers + 5xx `error.middleware.js` log correlation). All domain counters (`reservations`, `orders`, `webhooks`, `outbox`) register onto the existing `metricsRegistry` so `/metrics` serves a single unified scrape target.

---

## Decision 28: Ordered Connection Draining & Readiness Isolation on `SIGTERM` (Step 42)

### Problem
Abruptly exiting on `SIGTERM` or closing `pg.Pool` before draining in-flight HTTP checkout/webhook requests causes dropped transactions and noisy client errors. Conversely, closing HTTP connections without first failing `/health/ready` (`503`) causes load balancers to continue routing new requests to a terminating instance.

### Solution
1. **Rate-Limit-Exempt Health Endpoints**:
   Mounted `/health/live` and `/health/ready` before rate limiters in `app.js` with a bounded 2.5s timeout on `SELECT 1` + `PING`.
2. **Strict Five-Stage Teardown (`createShutdownManager`)**:
   - Stage 1: `setDraining(true)` flips `/health/ready` immediately to `503 Service Unavailable`.
   - Stage 2: Stop background schedulers/workers (`FlashSaleSchedulerService`, `OutboxPublisherWorker`, `InventoryReconciliationWorker`, BullMQ `Worker`s).
   - Stage 3: Drain in-flight HTTP connections via `server.close()`.
   - Stage 4: Close BullMQ producer queues and quit `redisClient`.
   - Stage 5: Close `pg.Pool` last so every drained request completes its SQL transaction cleanly, guarded by a single-flight promise and an `.unref()`'d force-exit failsafe timer.

---

## Decision 29: Fail-Fast Production Secret Validation & API/Worker Container Separation (Step 43)

### Problem
Allowing development fallback secrets (`test-admin-secret`, `mock_whsec_secret_123`, hardcoded `OTP_PEPPER`) to silently activate when `NODE_ENV=production` creates a severe security risk if a deployment omits environment variables. Additionally, coupling HTTP API replicas with singleton background workers inside one container command scales poorly when horizontal API autoscaling starts 10 pods.

### Solution
1. **Strict Environment Validation (`validateEnv` in `configs/env.js`)**:
   In `NODE_ENV=production`, startup throws immediately if any required secret (`JWT_SECRET`, `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, SMTP settings) is missing or matches known development defaults.
2. **Idempotent Ordered Migrations (`scripts/migrate.js`)**:
   Tracks applied files in `schema_migrations`, strips redundant inner `BEGIN;/COMMIT;` statements so DDL + migration registration execute atomically, and runs as a dedicated `migrate` pre-flight job in `docker-compose.yml`.
3. **Separated `api` and `worker` Services**:
   Runs the same non-root `node:22-alpine` image (`server/Dockerfile`) with `ENABLE_BACKGROUND_WORKERS=false` for horizontally scalable HTTP API containers and `ENABLE_BACKGROUND_WORKERS=true` for background worker containers, backed by Redis `--appendonly yes` persistence.

---

## Decision 31: Multi-Tier Release Readiness Gates (Step 72)

### Problem
Binary `"PASS / PRODUCTION READY"` declarations conflate passing Test Mode integration suites or high Redis reject throughput (`2,619 req/s`) with live financial compliance, live card settlement, and sustained database write capacity.

### Solution
Separated Go/No-Go sign-off into five explicit operational tiers inside [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md):
- **Local Development / Demo / Razorpay Test Mode**: **GO** (verified `10k/100` `0` oversell, `rzp_test_*` order creation & checkout modal, DB RBAC, lifetime quotas).
- **Staging Deployment**: **CONDITIONAL GO** pending BullMQ test-queue cleanup isolation and separating `/api/v1/payments/webhook` from IP `publicRateLimiter`.
- **Live-Payment Production**: **NO-GO** while `env.js` blocks `RAZORPAY_MODE=live`, live money flows remain `NOT VERIFIED`, and co-located PG + remaining defects await resolution.

---

## Decision 30: Honest Readiness Boundaries & Operational Playbooks (Step 44)

### Problem
Large backend roadmaps risk claiming "production-ready" on components that were only unit-tested, never wired to HTTP auth, or never booted inside target containers.

### Solution
1. **Verified End-to-End Integration + Production Runbook**:
   Created [production-runbook.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/operations/production-runbook.md) and verified [e2e-lifecycle.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/tests/integration/e2e-lifecycle.test.js) end-to-end across Admin creation/activation, rate limiting, atomic reservation, idempotent checkout, payment intent, signed webhook, outbox relay, notification delivery, and concurrency/race failure modes.
2. **Explicit Remaining Limitations**:
   - `/api/v1/checkout` and `/api/v1/payments/orders/:orderId/payment-intent` currently resolve `req.user?.id || req.body?.user_id` without JWT `authMiddleware` mounted on those routes.
   - Inventory reservation (`InventoryReservationService.reserve`) and purchase-velocity limiters (`userPurchaseRateLimiter`, `saleGlobalRateLimiter`) are verified at the service/middleware/benchmark layers rather than via a public `POST /reserve` Express route.
   - `docker compose config -q` validated the Compose YAML, whereas a live `docker compose up` runtime boot was not executed in this environment.














