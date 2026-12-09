# 01 — System Architecture & End-to-End Flows

## 1. High-Level Architecture

FlashCart is designed as a modular monolithic Express.js backend optimized for high-concurrency e-commerce operations and flash-sale spikes.

```mermaid
flowchart TD
    Client[HTTP Client / Mobile / Frontend] -->|REST Requests| ExpressApp[Express.js Application]

    subgraph CoreBackend [Backend Core Layer]
        ExpressApp --> AuthMiddleware[Auth & Session Middleware]
        AuthMiddleware --> Controller[Controllers]
        Controller --> Service[Services - Business Logic]
        Service --> Repo[Repositories - SQL Queries]
    end

    subgraph FastLayer [In-Memory Fast Layer]
        Service -->|Cache-Aside / Fast Path| Redis[(Redis 7+)]
        Redis -->|Lua Scripts| AtomicOps[Atomic Operations: Rate Limit, Stock]
        Redis -->|Queue Storage| BullMQStore[BullMQ Job Store]
    end

    subgraph DurableLayer [Durable Storage Layer]
        Repo -->|Parameterized Queries & Transactions| Postgres[(PostgreSQL Database)]
    end

    subgraph AsynchronousLayer [Background Worker Layer]
        BullMQStore --> Worker[BullMQ Workers: Email, Expiry, Outbox]
        Worker -->|Durable State Update| Postgres
    end
```

---

## 2. Component Responsibilities

1. **Controllers (`server/src/controllers/`)**:
   - Handle incoming HTTP requests, headers, query parameters, and JSON payloads.
   - Return clean, standardized JSON HTTP responses.
   - Delegate all business validation and persistence orchestration to the service layer.
2. **Services (`server/src/services/`)**:
   - Encapsulate business invariants and orchestration (e.g., checking SKU collisions, coordinating cache-aside reads, calling Redis metrics).
   - Enforce transactional boundaries.
3. **Repositories (`server/src/repositories/`)**:
   - Pure data-access layer interacting with PostgreSQL using parameterized queries (`$1, $2`).
   - Construct reusable SQL projections and joins (`json_agg` for product images).
4. **Middlewares (`server/src/middlewares/`)**:
   - `access.middleware.js`: Verifies JWT access tokens, validates sessions against Redis cache first (30s TTL), falls back to PostgreSQL on cache miss or cache failure, and attaches `req.user`.
   - `refresh.middleware.js`: Handles refresh token validation and rotation against `auth.refresh_tokens`.
   - `error.middleware.js`: Sanitizes operational/system errors, formats uniform JSON responses, and catches 404s.
5. **Validators (`server/src/validators/`)**:
   - Express middleware validating incoming request parameters, query strings, and payloads before controllers execute.
6. **Queues & Workers (`server/src/queues/`, `server/src/workers/`)**:
   - BullMQ integration for deferred or resilient background work (e.g., `emailQueue` for OTP emails).

---

## 3. Storage Layer Responsibilities

| Responsibility | PostgreSQL | Redis |
|:---|:---:|:---:|
| **Durable Source of Truth** | Yes (Users, Sessions, Products, Orders, Reservations) | No (Ephemeral / Cache) |
| **Atomic Concurrency Controls** | Serializable / Row-level Locks (`FOR UPDATE`) | Ultra-fast Redis Lua Scripts |
| **Cache-Aside Storage** | No | Yes (Key prefix: `flashcart:product:v2:`, TTL: 300s) |
| **Session State Caching** | No | Yes (`auth:session:<id>`, `auth:user:<id>`, TTL: 30s) |
| **Job Queue Broker** | No | Yes (BullMQ backing store via `ioredis`) |
| **Relational Integrity** | Foreign keys, constraints, checks | None |

---

## 4. End-to-End Authentication & RBAC Authorization Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant API as Express API
    participant Mid as Auth Middleware
    participant AdminMid as authorizeAdmin (Admin Routes Only)
    participant Redis as Redis Cache
    participant DB as PostgreSQL DB

    Client->>API: Request (Authorization: Bearer <JWT>)
    API->>Mid: Intercept Request
    Mid->>Mid: Verify JWT signature & extract session_id, user_id
    alt Token Invalid
        Mid-->>Client: 401 Unauthorized (Invalid or expired token)
    else Token Signature Valid
        Mid->>Redis: Pipeline GET auth:session:<id> & auth:user:<id>
        alt Redis Cache Hit (session & role present)
            Redis-->>Mid: Return cached session & user { account_status, role }
        else Redis Cache Miss / Incomplete / Failure
            Redis-->>Mid: Null or Error (Graceful fallback)
            Mid->>DB: Query auth.sessions JOIN users.users (incl. u.role)
            DB-->>Mid: Authoritative session, account_status & role
            Mid->>Redis: Populate cache (TTL = min(30s, session remaining))
        end
        Mid->>Mid: Verify session status == 'active' & account_status == 'active'
        alt Route Requires Admin Privileges
            Mid->>AdminMid: Attach req.user { user_id, role, is_admin }
            AdminMid->>DB: Authoritative SELECT role, account_status FROM users.users WHERE id = $1
            alt dbUser.role !== 'admin'
                AdminMid-->>Client: 403 Forbidden (Heal stale Redis user cache if drift detected)
            else dbUser.role === 'admin'
                AdminMid->>API: next()
                API-->>Client: 200 OK
            end
        else Customer / Public Protected Route
            Mid->>API: next()
            API-->>Client: 200 OK
        end
    end
```

### Safe First-Admin Provisioning (Step 64)
1. Public signup (`POST /api/auth/register`) strictly inserts `role = 'customer'` and rejects any `role` or `is_admin` field (`400 Bad Request`), completely independent of email domains (`isAdminEmail()` removed).
2. An operator runs database migrations (`npm run migrate`), creates/verifies the operator's initial account via email OTP, and promotes it out-of-band using `npm run role:set -- --email <verified-email> --role admin --actor <operator>` (recording PostgreSQL `users.role_audit_logs` and purging Redis `auth:user:*` + `auth:session:*`).

---

## 5. Product Read Cache-Aside with Stampede Protection Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Svc as ProductService
    participant Redis as Redis Cache
    participant Lock as Redis Mutex (SET NX PX)
    participant Repo as ProductRepository
    participant DB as PostgreSQL

    Client->>Svc: getProductById(productId)
    Svc->>Redis: GET flashcart:product:v2:id:<productId>
    alt Cache Hit
        Redis-->>Svc: Product JSON string
        Svc->>Svc: Parse JSON & recordCacheRequest('hit')
        Svc-->>Client: Return cached product
    else Cache Miss
        Redis-->>Svc: null
        Svc->>Lock: SET lock:product:id:<id> <uuid> NX PX 3000
        alt Lock Acquired (Winner)
            Lock-->>Svc: OK
            Svc->>Repo: findProductById(productId)
            Repo->>DB: SELECT ... FROM products WHERE id = $1
            DB-->>Repo: Product row + images JSON
            Svc->>Redis: Pipeline SET id & sku with Jittered TTL (240s-360s)
            Svc->>Lock: Eval Lua (Release lock if identifier matches)
            Svc-->>Client: Return product
        else Lock Not Acquired (Concurrent Waiter)
            Lock-->>Svc: null (Lock held by winner)
            Svc->>Svc: Sleep 40ms and retry Redis GET
            Svc->>Redis: GET flashcart:product:v2:id:<productId> (Retry)
            Redis-->>Svc: Product JSON populated by winner
            Svc-->>Client: Return product from cache (Zero extra DB query)
        end
    end
```

---

## 8. Flash Sale Data Model & Lifecycle State Machine

Flash sales operate under strict relational database invariants and an explicit status state machine:

```mermaid
stateDiagram-v2
    [*] --> scheduled: Admin creates campaign (start_time > now)
    scheduled --> active: Scheduler or worker triggers when now >= start_time
    active --> ended: Scheduler triggers when now >= end_time or inventory exhausted
    scheduled --> cancelled: Admin cancels campaign before launch
    active --> cancelled: Admin emergency abort during live sale
    ended --> [*]
    cancelled --> [*]
```

### Relational Entity Relationships
```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : categorizes
    PRODUCTS ||--o{ PRODUCT_IMAGES : contains
    PRODUCTS ||--o{ FLASH_SALE_ITEMS : enrolled_in
    FLASH_SALES ||--|{ FLASH_SALE_ITEMS : includes

    FLASH_SALES {
        bigint id PK
        varchar title
        text description
        timestamptz start_time
        timestamptz end_time
        varchar status
    }

    FLASH_SALE_ITEMS {
        bigint id PK
        bigint flash_sale_id FK
        bigint product_id FK
        numeric flash_price
        integer allocated_quantity
        integer reserved_quantity
        integer sold_quantity
        integer max_per_user
        varchar status
    }
```

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Express as Express App
    participant RL as Rate Limiter Middleware
    participant Lua as Redis Token Bucket Lua Script
    participant Route as Controller / Next Middleware

    Client->>Express: Incoming Request (e.g. GET /api/v1/products)
    Express->>RL: Intercept Request
    RL->>RL: Resolve Identifier (req.user?.user_id || IP)
    RL->>Lua: EVAL TOKEN_BUCKET_LUA key, capacity, refillRate, cost, now, ttl
    Note over Lua: Atomic Refill & Consume:<br/>elapsed = now - last_refill<br/>tokens = min(cap, tokens + elapsed*rate)<br/>if tokens >= cost then allow else deny
    Lua-->>RL: [allowed, remaining, retryAfter, resetSeconds]
    RL->>Express: Set X-RateLimit-Limit, Remaining, Reset headers
    alt allowed == 1
        RL->>Route: next() -> Process API Request
        Route-->>Client: 200 OK
    else allowed == 0
        RL->>Express: Set Retry-After header
        RL-->>Client: 429 Too Many Requests { code: 'RATE_LIMIT_EXCEEDED', retryAfterSeconds }
    end
```

FlashCart utilizes Node.js's native test runner (`node:test` + `node:assert/strict`) for rapid, dependency-free testing.

```mermaid
flowchart LR
    subgraph TestRunner [Node.js Test Runner: node --test]
        UnitTests[Unit Tests: tests/unit/]
        IntegrationTests[Integration Tests: tests/integration/]
    end

    subgraph Units [Unit Test Coverage]
        VTest[Validators Test] --> V[product.validator.js]
        ETest[Error Middleware Test] --> E[error.middleware.js]
        MTest[Metrics Test] --> M[cache.metrics.js]
    end

    subgraph Integrations [Integration Test Coverage]
        CTest[Product Cache & API Test] --> App[app.js HTTP Server]
        App --> Redis[(Redis)]
        App --> Postgres[(PostgreSQL)]
    end

    UnitTests --> Units
    IntegrationTests --> Integrations
```

---

## 9. Distributed Multi-Instance Rate Limiting Flow

When multiple Node.js server instances run behind a load balancer, rate-limiting state is fully shared in Redis without relying on application-tier wall clocks:

```mermaid
flowchart TD
    Client[Incoming Client Request] --> LB[Load Balancer]
    
    subgraph MultiInstanceApp [Multiple Application Instances]
        LB -->|Request 1| App1[Node.js Instance 1]
        LB -->|Request 2| App2[Node.js Instance 2]
    end

    subgraph RedisSharedLayer [Shared Redis Layer]
        App1 -->|EVAL DISTRIBUTED_TOKEN_BUCKET_LUA| Redis[(Redis)]
        App2 -->|EVAL DISTRIBUTED_TOKEN_BUCKET_LUA| Redis
        Redis -->|1. Call TIME command| Time[Authoritative Server Clock: sec, usec]
        Redis -->|2. Hash Lookup| HKey[Key: flashcart:ratelimit:prefix:SHA256]
        Redis -->|3. Atomic Refill & Consume| Evaluator[Token Calculation & Expiration]
    end

    Evaluator -->|Allowed: tokens > 0| Route[Forward to API Handler]
    Evaluator -->|Denied: tokens == 0| HTTP429[HTTP 429 Too Many Requests]
```

---

## 10. Multi-Tier Identity-Based Authentication Protection Flow

```mermaid
flowchart TD
    Req[Incoming Client Request: POST /api/auth/login] --> Tier1{Tier 1: IP Rate Limiter auth_ip}
    Tier1 -->|Consumed > 20/min| BlockIP[429 Too Many Requests from IP]
    Tier1 -->|Allowed| Tier2{Tier 2: Identity Limiter login_target: SHA256 email}
    Tier2 -->|Consumed > 5/100s| BlockIdentity[429 Too Many Attempts for Account]
    Tier2 -->|Allowed| Controller[AuthController.loginUser]
    Controller --> DB[(PostgreSQL Verify Credentials)]
```

---

## 12. Per-User Purchase Limit & Eligibility Enforcement Flow

```mermaid
sequenceDiagram
    autonumber
    actor Scalper as Scalper / Concurrent Client
    participant API as Purchase Endpoint
    participant Svc as PurchaseEligibilityService
    participant Lua as CLAIM_PURCHASE_LIMIT_LUA (Redis)

    Note over Scalper,API: Scalper fires 10 simultaneous threads for max_per_user = 1
    par Thread 1 to 10
        Scalper->>API: POST /purchase (User: U1, Qty: 1)
        API->>Svc: checkAndClaimPurchaseLimit(saleId, itemId, U1, 1, 1)
        Svc->>Lua: EVAL claimsKey, U1, 1, maxPerUser=1
    end
    Note over Lua: Redis executes Lua script atomically (single-threaded):<br/>Thread 1: claimed=0, requested=1 <= 1 -> ALLOWED (claimed becomes 1)<br/>Threads 2-10: claimed=1, requested=1 > 1 -> REJECTED (PURCHASE_LIMIT_EXCEEDED)
    Lua-->>Svc: Thread 1: { 1, 1, "OK" }
    Lua-->>Svc: Threads 2-10: { 0, 1, "PURCHASE_LIMIT_EXCEEDED" }
    Svc-->>API: Thread 1: Eligible
    Svc-->>API: Threads 2-10: Ineligible
    API-->>Scalper: Thread 1: 200 Proceed to Inventory Reservation
    API-->>Scalper: Threads 2-10: 403 Forbidden (Purchase limit exceeded)
```

```mermaid
flowchart TD
    Req[Incoming Purchase Request: POST /api/v1/flash-sales/:saleId/purchase] --> Gate1{Global Ingress Gate sale_global_ingress}
    Gate1 -->|Sustained > 200/s or Burst > 500| DenyGlobal[429 Ingress Ceiling Exceeded]
    Gate1 -->|Pass| Gate2{User Velocity Gate sale_user_purchase: user_id}
    Gate2 -->|User > 2 attempts / 2 sec| DenyUser[429 Purchase Rate Limit Exceeded]
    Gate2 -->|Pass| Downstream[Forward to Step 22 Atomic Inventory Reservation Lua]
```

- **Global Ingress Gate**: Shields downstream Redis single-threaded Lua script queues from unbounded saturation.
- **Per-User Velocity Gate**: Prevents automated client scripts and click-spamming from submitting duplicate checkout requests before the network completes.
- **Fail-Closed**: Under Redis degraded state, purchase attempts fail closed to prevent untracked overselling.

---

## 13. Inventory Reservation Lifecycle & State Machine (Step 21)

Inventory reservations serve as the durable state machine coordinating temporary stock holds between Redis and PostgreSQL.

```mermaid
stateDiagram-v2
    [*] --> Pending: Client initiates checkout (5-min lease)
    Pending --> Confirmed: Payment Webhook Received (Order paid)
    Pending --> Expired: 5-minute lease lapsed without payment
    Pending --> Cancelled: User manually aborts or payment explicitly fails

    Confirmed --> [*]: Durable inventory permanently decremented
    Expired --> [*]: Redis fast counter restored & per-user limit released
    Cancelled --> [*]: Redis fast counter restored & per-user limit released
```

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Express as Checkout API
    participant PG as PostgreSQL (inventory_reservations)
    participant Redis as Redis (Fast Stock & Quota)

    Client->>Express: POST /checkout (User: U1, Item: I1, Qty: 1)
    Express->>PG: INSERT INTO inventory_reservations (user_id, item_id, status='pending', expires_at=NOW()+5m)
    alt First Pending Reservation for User & Item
        PG-->>Express: 201 Created (UUID id)
        Express-->>Client: Reservation Granted (reservation_id, expires_at)
    else Concurrent Attempt (Same User & Item)
        PG-->>Express: 23505 Unique Violation (uq_user_pending_item_reservation)
        Express-->>Client: 409 Conflict (Active pending reservation already held)
    end
```

### Database Guardrails
- **Anti-Hoarding Partial Unique Index**: `CREATE UNIQUE INDEX uq_user_pending_item_reservation ON inventory_reservations (user_id, flash_sale_item_id) WHERE status = 'pending';` ensures a user cannot lock multiple pending reservations for the same flash sale item simultaneously.
- **Lease Expiry Constraint**: `CHECK (expires_at > created_at)` ensures corrupted clock/payload data cannot insert already-expired rows.
- **Strict Foreign Key Deletion Protection**: `ON DELETE RESTRICT` on `flash_sales`, `flash_sale_items`, and `users.users` prevents cascading data corruption while money or items are on hold.

---

## 14. Flash-Sale Creation & Product Enrollment Flow (Step 22)

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Merchant Admin
    participant Gateway as Express App
    participant Auth as adminAuthMiddleware + authorizeAdmin
    participant Validator as FlashSaleValidator
    participant Service as FlashSaleService
    participant Repo as FlashSaleRepository
    participant PG as PostgreSQL (flash_sales & flash_sale_items)

    Admin->>Gateway: POST /api/v1/admin/flash-sales (with items[])
    Gateway->>Auth: Verify JWT Admin role or x-admin-key
    alt Unauthorized
        Auth-->>Admin: 401 Unauthorized / 403 Forbidden
    end
    Gateway->>Validator: Validate Schema (title, ISO timestamps, item bounds)
    Gateway->>Service: createFlashSale(payload)
    Service->>Repo: getCurrentDatabaseTime()
    Repo-->>Service: authoritative DB timestamp
    Note over Service: Assert start_time > DB time & end_time > start_time
    loop For each enrolled product
        Service->>Repo: findProductById(product_id)
        Note over Service: Verify product active & flash_price < regular_price
        Service->>Repo: findOverlappingSaleForProduct(product_id, start_time, end_time)
        Note over Service: Assert zero temporal interval overlaps
    end
    Service->>Repo: createFlashSaleWithItems(saleData, validatedItems)
    Repo->>PG: BEGIN TRANSACTION
    Repo->>PG: INSERT INTO flash_sales ... RETURNING id
    Repo->>PG: INSERT INTO flash_sale_items ...
    Repo->>PG: COMMIT
    Repo-->>Service: saleWithItems
    Service-->>Gateway: 201 Created
    Gateway-->>Admin: { success: true, data: { flash_sale } }
```

---

## 15. Public Flash-Sale Discovery & Cache-Aside Flow (Step 23)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper as Shopper / Mobile App
    participant GW as Express Gateway
    participant Limiter as publicRateLimiter
    participant Svc as FlashSaleService
    participant Redis as Redis Cache (flashcart:flashsale:v1:*)
    participant Lock as Distributed Lock (lock:flashsale:detail:*)
    participant PG as PostgreSQL

    Shopper->>GW: GET /api/v1/flash-sales/:id
    GW->>Limiter: Check Token Bucket (30 burst, 10/s)
    Limiter-->>GW: OK
    GW->>Svc: getPublicFlashSaleById(saleId)
    Svc->>Redis: GET flashcart:flashsale:v1:detail:saleId
    alt Cache Hit (Sub-millisecond)
        Redis-->>Svc: Cached Enriched Sale JSON
        Svc-->>GW: 200 OK (Cached)
        GW-->>Shopper: JSON Payload
    else Cache Miss (Cold Cache or Expiry)
        Redis-->>Svc: null
        Svc->>Lock: acquireLock(lock:flashsale:detail:saleId, 3000ms)
        alt Lock Acquired (Winner)
            Lock-->>Svc: lockToken
            Svc->>PG: findFlashSaleById(saleId) with json_agg
            PG-->>Svc: Relational rows
            Note over Svc: Compute discount_percentage & remaining_quantity
            Svc->>Redis: SET flashcart:flashsale:v1:detail:saleId (EX 60s ±20%)
            Svc->>Lock: releaseLock(lockToken)
            Svc-->>GW: 200 OK
            GW-->>Shopper: JSON Payload
        else Lock Busy (Concurrent Request)
            Lock-->>Svc: null (Lock held by winner)
            Note over Svc: Backoff & retry cache read (up to 6 times)
            Svc->>Redis: GET flashcart:flashsale:v1:detail:saleId
            Redis-->>Svc: Freshly populated Cached JSON
            Svc-->>GW: 200 OK
            GW-->>Shopper: JSON Payload
        end
    end
```

---

## 16. Flash-Sale Lifecycle FSM & Atomic Transitions (Step 24)

```mermaid
stateDiagram-v2
    [*] --> scheduled: Merchant creates sale
    scheduled --> active: Start time reached / Activated
    scheduled --> cancelled: Cancelled before launch

    active --> paused: Emergency pause (stops checkout)
    paused --> active: Resumed

    active --> ended: Completed (end time or sold out)
    paused --> ended: Ended while paused

    active --> cancelled: Aborted
    paused --> cancelled: Aborted

    ended --> [*]: Terminal state (no further transitions)
    cancelled --> [*]: Terminal state (no further transitions)
```

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant Gateway as Express App
    participant Service as FlashSaleService
    participant Repo as FlashSaleRepository
    participant PG as PostgreSQL
    participant Redis as Redis Cache

    Admin->>Gateway: PATCH /api/v1/admin/flash-sales/:id/status { status: 'paused' }
    Gateway->>Service: updateSaleStatus(saleId, 'paused')
    Service->>Repo: updateFlashSaleStatus(saleId, 'paused', ['active'])
    Note over Repo,PG: UPDATE flash_sales SET status='paused' WHERE id=saleId AND status=ANY(['active']) RETURNING *
    alt Transition Succeeded (Atomic Winner)
        PG-->>Repo: Updated row
        Repo-->>Service: updatedSale
        Service->>Redis: DEL flashcart:flashsale:v1:detail:saleId
        Service->>Redis: DEL flashcart:flashsale:v1:list:*
        Service-->>Gateway: 200 OK
        Gateway-->>Admin: { success: true, data: { flash_sale } }
    else Status Incompatible or Concurrently Changed
        PG-->>Repo: 0 rows updated
        Repo-->>Service: null
        Service-->>Gateway: 409 Conflict (INVALID_STATUS_TRANSITION)
        Gateway-->>Admin: 409 Conflict
    end
```

---

## 17. Background Campaign Scheduler Architecture (Step 25)

The FlashCart background campaign scheduler automates the lifecycle of flash sales without requiring manual merchant action. It guarantees cluster-wide single execution, authoritative database time alignment, and instant cache invalidation upon status progression.

### Core Architecture Components

```mermaid
flowchart TD
    subgraph Scheduler Instances
        NodeA["FlashCart Node Instance 1"]
        NodeB["FlashCart Node Instance 2 (Worker)"]
        NodeC["FlashCart Node Instance N"]
    end

    subgraph Redis Coordination
        Lock["Redis Distributed Lock<br/>key: 'lock:flashsale:scheduler:cluster'<br/>TTL: 8000ms"]
        Cache["Redis Catalog Cache<br/>'flashcart:flashsale:v1:*'"]
    end

    subgraph PostgreSQL Database
        PGEngine["PostgreSQL Engine<br/>Authoritative Clock: CURRENT_TIMESTAMP"]
        TableSales[("flash_sales Table")]
    end

    NodeA -- "1. Try Acquire Lock" --> Lock
    NodeB -- "1. Try Acquire Lock" --> Lock
    NodeC -- "1. Try Acquire Lock" --> Lock

    Lock -. "Grant (Token X)" .-> NodeA
    Lock -. "Reject (Contention)" .-> NodeB
    Lock -. "Reject (Contention)" .-> NodeC

    NodeA -- "2. Check Scheduled Sales<br/>(start_time <= CURRENT_TIMESTAMP)" --> PGEngine
    PGEngine --> TableSales
    TableSales -- "3. Activate Sales<br/>(status: 'scheduled' -> 'active')" --> PGEngine

    NodeA -- "4. Check Expired Sales<br/>(end_time <= CURRENT_TIMESTAMP)" --> PGEngine
    PGEngine --> TableSales
    TableSales -- "5. End Sales<br/>(status: 'active'/'paused' -> 'ended')" --> PGEngine

    NodeA -- "6. Invalidate Stale Cache" --> Cache
    NodeA -- "7. Safe Lua Release Lock" --> Lock
```

### End-to-End Scheduler Lifecycle Flow

```mermaid
sequenceDiagram
    autonumber
    participant Scheduler as FlashSaleSchedulerService
    participant Redis as Redis Cluster
    participant PG as PostgreSQL (Authoritative Clock)
    participant Cache as Redis Catalog Cache

    Note over Scheduler: Timer / Worker tick fires
    Scheduler->>Redis: acquireLock("lock:flashsale:scheduler:cluster", 8000)
    alt Lock Acquisition Contended / Running
        Redis-->>Scheduler: null (Lock Held by Peer)
        Note over Scheduler: Skip run safely (prevents duplicate execution)
    else Lock Acquired Successfully
        Redis-->>Scheduler: lockToken
        
        rect rgb(240, 248, 255)
            Note over Scheduler,PG: Phase 1: Auto-Activate Scheduled Campaigns
            Scheduler->>PG: autoActivateScheduledSales(client)
            Note over PG: UPDATE flash_sales SET status = 'active'<br/>WHERE status = 'scheduled' AND start_time <= CURRENT_TIMESTAMP<br/>RETURNING id, title, start_time, end_time, status
            PG-->>Scheduler: [activatedSaleRows]
        end

        rect rgb(255, 240, 245)
            Note over Scheduler,PG: Phase 2: Auto-End Expired Campaigns
            Scheduler->>PG: autoEndExpiredSales(client)
            Note over PG: UPDATE flash_sales SET status = 'ended'<br/>WHERE status IN ('active', 'paused') AND end_time <= CURRENT_TIMESTAMP<br/>RETURNING id, title, start_time, end_time, status
            PG-->>Scheduler: [endedSaleRows]
        end

        alt Any Sales Transitioned
            Scheduler->>Cache: DEL flashcart:flashsale:v1:detail:<id> for each transition
            Scheduler->>Cache: DEL flashcart:flashsale:v1:list:* (pattern scan & del)
            Cache-->>Scheduler: Cache invalidated
        end

        Scheduler->>Redis: releaseLock("lock:flashsale:scheduler:cluster", lockToken)
        Redis-->>Scheduler: Released (Lua verified ownership)
    end
```

---

## 18. Atomic Inventory Reservation & Durable User Quota Flow (Steps 26 & 65)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant Service as InventoryReservationService
    participant Redis as Redis (Fast Accelerator)
    participant Lua as reserve_inventory.lua
    participant PG as PostgreSQL (Source of Truth)

    Shopper->>Service: reserve({ userId, flashSaleItemId, quantity })
    Service->>Service: Validate status='active' & start_time <= db_now < end_time
    Service->>Redis: EVAL reserve_inventory.lua
    Note over Redis,Lua: Keys: stock, user_claim, resv_token<br/>Args: qty, max_per_user, leaseTTL (300s), claimTTL (campaign end + 1h)

    alt Stock or User Claim Cache Missing (Cold Start / Eviction)
        Lua-->>Service: [0, "ERR_STOCK_NOT_INITIALIZED" | "ERR_CLAIM_NOT_INITIALIZED"]
        Service->>PG: Hydrate stock / authoritative claimed_quantity (NX)
        Service->>Redis: Retry EVAL reserve_inventory.lua
    else Out of Stock
        Lua-->>Service: [0, "ERR_SOLD_OUT"]
        Service-->>Shopper: 409 Conflict (SOLD_OUT)
    else User Limit Exceeded
        Lua-->>Service: [0, "ERR_USER_LIMIT_EXCEEDED"]
        Service-->>Shopper: 409 Conflict (USER_LIMIT_EXCEEDED)
    else Success
        Lua-->>Redis: SET stock (decremented), SET user_claim (campaign TTL), HMSET resv (300s)
        Lua-->>Service: [1, remaining_stock, claimed_units, reservation_id]

        Note over Service,PG: Step 2: Durable DB Window + Quota + Reservation Transaction
        Service->>PG: BEGIN
        Service->>PG: Verify fs.status='active' AND fs.start_time <= CURRENT_TIMESTAMP < fs.end_time
        Service->>PG: UPSERT flash_sale_user_claims WHERE claimed_quantity + qty <= max_per_user
        Service->>PG: INSERT INTO inventory_reservations (status='pending', expires_at=now+5min)
        Service->>PG: UPDATE flash_sale_items SET reserved_quantity = reserved_quantity + qty

        alt DB Commit Succeeded
            Service->>PG: COMMIT
            Service-->>Shopper: 201 Created { reservation_id, expires_at, status: 'pending' }
        else DB Window / Quota / Constraint Error
            Service->>PG: ROLLBACK
            Service->>Redis: Compensating RELEASE_INVENTORY_LUA + resync user_claim on USER_LIMIT_EXCEEDED
            Service-->>Shopper: 409 Conflict / 500
        end
    end
```
            Service->>Redis: EVAL release_inventory.lua
            Note over Redis: Restores stock counter & cleans user claim
            Service-->>Shopper: 500 / 409 Error
        end
    end
```

---

## 19. Order Creation & Reservation Linking Flow (Step 27)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant Service as OrderService
    participant Repo as OrderRepository
    participant PG as PostgreSQL (Durable Store)

    Shopper->>Service: createOrderFromReservation({ userId, reservationId })
    
    Service->>Repo: getReservationWithDetails(reservationId)
    Repo->>PG: SELECT ir.*, fsi.flash_price, p.* FROM inventory_reservations ir ...
    PG-->>Repo: Reservation, Product, and Item details
    Repo-->>Service: resvDetails

    Note over Service: Authorization & Temporal Validation
    alt Reservation not found
        Service-->>Shopper: 404 Not Found (RESERVATION_NOT_FOUND)
    else Reservation belongs to another user
        Service-->>Shopper: 403 Forbidden (UNAUTHORIZED_RESERVATION)
    else Reservation is expired
        Service-->>Shopper: 410 Gone (RESERVATION_EXPIRED)
    else Reservation is not 'pending'
        Service-->>Shopper: 409 Conflict (INVALID_RESERVATION_STATUS)
    else Valid & Active Reservation
        Service->>PG: BEGIN Transaction
        Service->>PG: INSERT INTO orders (id, user_id, reservation_id, total_amount, currency, status='pending_payment', expires_at)
        alt Unique Reservation Constraint Breach (Order already exists)
            PG-->>Service: SQLSTATE 23505 (uq_order_reservation)
            Service->>PG: ROLLBACK
            Service-->>Shopper: 409 Conflict (ORDER_ALREADY_EXISTS)
        else Insert Succeeded
            Service->>PG: INSERT INTO order_items (order_id, product_id, snapshotted_price, qty, total)
            Service->>PG: COMMIT
            Service-->>Shopper: 201 Created { order_id, total_amount, status: 'pending_payment', items: [...] }
        end
    end
```

---

## 20. Idempotent Checkout Architecture (Step 28)

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant MW as requireIdempotency
    participant Redis as Redis
    participant Controller as CheckoutController
    participant Svc as OrderService
    participant PG as PostgreSQL

    Client->>MW: POST /api/v1/checkout { reservation_id } [Header: Idempotency-Key]
    Note over MW: Hash body (SHA-256) & check key in Redis
    MW->>Redis: GET flashcart:idempotency:<userId>:<key>

    alt Status == 'RESOLVED' (Cached Response Replay)
        Redis-->>MW: { statusCode: 201, body, bodyHash }
        opt Body Hash Differs (Tampering)
            MW-->>Client: 422 Unprocessable Entity (IDEMPOTENCY_KEY_PAYLOAD_MISMATCH)
        end
        MW-->>Client: 201 Created [Header: X-Cache-Idempotency: HIT]
    else Status == 'IN_FLIGHT' (Concurrent In-Progress Request)
        MW-->>Client: 409 Conflict (CONCURRENT_IDEMPOTENT_REQUEST)
    else Key Miss (First Attempt)
        MW->>Redis: SET flashcart:idempotency:<userId>:<key> 'IN_FLIGHT' NX PX 30000
        MW->>Controller: checkout(req, res, next)
        Controller->>Svc: createOrderFromReservation(...)
        Svc->>PG: Order & Items Transaction
        PG-->>Svc: Created Order
        Svc-->>Controller: order
        Controller-->>MW: res.json({ success: true, data: { order } }) [Status 201]
        MW->>Redis: SET flashcart:idempotency:<userId>:<key> 'RESOLVED' (EX 86400)
        MW-->>Client: 201 Created [Header: X-Cache-Idempotency: MISS]
    end
```

---

## 21. Reservation Expiry Queue Architecture (Step 29)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant Svc as InventoryReservationService
    participant PG as PostgreSQL
    participant Queue as BullMQ (reservation-expiry-queue)
    participant Redis as Redis (wait:delayed ZSET)

    Shopper->>Svc: reserve({ userId, flashSaleItemId, quantity })
    Note over Svc,PG: 1. Atomic Redis Lua + Durable PostgreSQL Insert
    Svc->>PG: INSERT INTO inventory_reservations (expires_at = now + 5 min)
    PG-->>Svc: reservationRow
    
    Note over Svc,Queue: 2. Schedule Delayed Job
    Svc->>Queue: scheduleReservationExpiry({ reservationId, delayMs: 300000 })
    Queue->>Redis: ZADD wait:delayed (now + 300000) jobId: "resv-expiry-<id>"
    Redis-->>Queue: Job Registered
    Queue-->>Svc: jobInstance
    
    Svc-->>Shopper: 201 Created { reservation_id, expires_at }
```

---

## 22. Inventory Release Worker & Expiration Flow (Step 30)

```mermaid
sequenceDiagram
    autonumber
    participant Worker as BullMQ Worker (inventory-release)
    participant Repo as InventoryReservationRepository
    participant PG as PostgreSQL (ACID Source of Truth)
    participant Lua as Redis (release_inventory.lua)

    Worker->>Worker: Job fires: expire-reservation { reservationId, qty, itemId, userId }
    Worker->>Repo: expireReservationAndOrder(...)
    Repo->>PG: BEGIN
    Repo->>PG: UPDATE inventory_reservations SET status = 'expired' WHERE id = $resvId AND status = 'pending' RETURNING *

    alt rowCount == 0 (Already settled by payment or cancelled)
        PG-->>Repo: 0 rows updated
        Repo->>PG: ROLLBACK
        Repo-->>Worker: { expired: false }
        Note over Worker: Safe No-Op! Stock is retained for paid order.
    else rowCount == 1 (Atomic Expiration Winner)
        PG-->>Repo: Row updated to 'expired'
        Repo->>PG: UPDATE flash_sale_items SET reserved_quantity = reserved_quantity - $qty WHERE id = $itemId
        Repo->>PG: UPDATE orders SET status = 'expired' WHERE reservation_id = $resvId AND status = 'pending_payment'
        Repo->>PG: COMMIT
        Repo-->>Worker: { expired: true }

        Note over Worker,Lua: Restore In-Memory Capacity
        Worker->>Lua: EVAL release_inventory.lua (stockKey, userClaimKey, resvKey, qty)
        Lua-->>Worker: [1, restoredStock, remainingClaim]
        Note over Worker: Inventory is now available for new customer reservations.
    end
```

---

## 23. Payment Gateway Initiation & Intent Architecture (Step 31)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant API as Express (PaymentController)
    participant Svc as PaymentService
    participant Adapter as MockPaymentGatewayAdapter
    participant PG as PostgreSQL (payment_intents Table)

    Shopper->>API: POST /api/v1/payments/orders/:orderId/payment-intent
    API->>Svc: createPaymentIntentForOrder({ orderId, userId })
    
    Note over Svc,PG: 1. Order Verification
    Svc->>PG: SELECT * FROM orders WHERE id = $orderId
    PG-->>Svc: orderRow (total_amount, currency, status='pending_payment', expires_at)
    
    alt Order not found / Expired / Forbidden
        Svc-->>API: Error (404 / 410 / 403)
        API-->>Shopper: Error Response
    else Valid Pending Order
        Note over Svc,Adapter: 2. Provider-Neutral Intent Creation
        Svc->>Adapter: createPaymentIntent({ amount, currency, orderId, userId })
        Adapter-->>Svc: { paymentIntentId, clientSecret, status: 'requires_payment_method' }
        
        Note over Svc,PG: 3. Intent Persistence
        Svc->>PG: INSERT INTO payment_intents (id, order_id, user_id, amount, currency, status, client_secret)
        PG-->>Svc: paymentIntentRow
        
        Svc-->>API: intentDetails
        API-->>Shopper: 201 Created { payment_intent_id, client_secret, amount, currency }
    end
```

---

## 24. Payment Webhook Ingestion & Idempotency Architecture (Step 32)

```mermaid
sequenceDiagram
    autonumber
    actor Gateway as Payment Gateway (Stripe / Razorpay / Mock)
    participant Route as POST /api/v1/payments/webhook
    participant Adapter as PaymentGatewayAdapter
    participant PG as PostgreSQL (processed_webhooks Table)

    Gateway->>Route: POST /api/v1/payments/webhook<br/>Headers: { X-Webhook-Signature }<br/>Body: raw JSON string
    
    Note over Route,Adapter: 1. Cryptographic HMAC-SHA256 Verification
    Route->>Adapter: constructWebhookEvent(rawBody, signature)
    alt Signature Tampered or Mismatched
        Adapter-->>Route: Error: INVALID_WEBHOOK_SIGNATURE
        Route-->>Gateway: 401 Unauthorized
    else Signature Verified
        Adapter-->>Route: parsedEvent { id, type, ... }
        
        Note over Route,PG: 2. Durable Idempotency Deduplication
        Route->>PG: INSERT INTO processed_webhooks (event_id, provider, event_type, payload)<br/>ON CONFLICT (event_id) DO NOTHING RETURNING *;
        
        alt rowCount == 0 (Duplicate Delivery / Retry)
            PG-->>Route: 0 rows inserted
            Route-->>Gateway: 200 OK { received: true, status: 'duplicate_skipped' }
        else rowCount == 1 (First-Time Delivery)
            PG-->>Route: Inserted Row
            Route-->>Gateway: 200 OK { received: true, status: 'processed' }
        end
    end
```

---

## 25. Payment Success Settlement Flow (Step 33)

```mermaid
sequenceDiagram
    autonumber
    actor Gateway as Payment Gateway
    participant Webhook as PaymentController (Webhook)
    participant Svc as PaymentService
    participant Repo as PaymentRepository
    participant PG as PostgreSQL (Durable Store)
    participant BullMQ as BullMQ (reservation-expiry-queue)

    Gateway->>Webhook: POST /api/v1/payments/webhook [payment_intent.succeeded]
    Note over Webhook: Signature & Dedup Check Passed
    Webhook->>Svc: handlePaymentSuccess(paymentIntentId)
    Svc->>Repo: settleSuccessfulPayment({ paymentIntentId })
    
    Repo->>PG: BEGIN
    Repo->>PG: SELECT * FROM payment_intents WHERE id = $piId FOR UPDATE
    Repo->>PG: UPDATE orders SET status = 'paid', paid_at = NOW() WHERE id = $orderId AND status = 'pending_payment' RETURNING *
    
    alt Order already paid or expired (rowCount == 0)
        PG-->>Repo: 0 rows updated
        Repo->>PG: ROLLBACK
        Repo-->>Svc: { settled: false, reason: "ORDER_NOT_PENDING" }
    else Transition Succeeded (rowCount == 1)
        Repo->>PG: UPDATE inventory_reservations SET status = 'confirmed', confirmed_at = NOW() WHERE id = $resvId
        Repo->>PG: UPDATE flash_sale_items SET reserved_quantity = reserved_quantity - $qty, sold_quantity = sold_quantity + $qty WHERE id = $itemId
        Repo->>PG: UPDATE payment_intents SET status = 'succeeded' WHERE id = $piId
        Repo->>PG: COMMIT
        Repo-->>Svc: { settled: true, reservationId, order }
        
        Note over Svc,BullMQ: Cancel Expiration Timer
        Svc->>BullMQ: cancelReservationExpiryJob(reservationId)
        BullMQ-->>Svc: Job Removed
    end
    
    Svc-->>Webhook: settlementResult
    Webhook-->>Gateway: 200 OK { received: true, status: "processed", settlement: { settled: true } }
```

---

## 26. Order Cancellation & Immediate Inventory Release Flow (Step 34)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant API as CheckoutController
    participant Svc as OrderService
    participant Repo as OrderRepository
    participant PG as PostgreSQL (Durable Store)
    participant Redis as Redis (release_inventory.lua)
    participant BullMQ as BullMQ (reservation-expiry-queue)

    Shopper->>API: POST /api/v1/checkout/orders/:orderId/cancel
    API->>Svc: cancelOrder({ orderId, userId })
    Svc->>Repo: cancelOrderAndReservation({ orderId, userId })
    
    Repo->>PG: BEGIN
    Repo->>PG: UPDATE orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = $orderId AND status = 'pending_payment' RETURNING *
    
    alt Order cannot be cancelled (rowCount == 0)
        PG-->>Repo: 0 rows updated
        Repo->>PG: ROLLBACK
        Repo-->>Svc: { cancelled: false, reason: "ORDER_NOT_CANCELLABLE" }
        Svc-->>API: 409 Conflict
    else Cancellation Won (rowCount == 1)
        Repo->>PG: UPDATE inventory_reservations SET status = 'cancelled', cancelled_at = NOW() WHERE id = $resvId AND status = 'pending' RETURNING *
        Repo->>PG: UPDATE flash_sale_items SET reserved_quantity = GREATEST(0, reserved_quantity - $qty) WHERE id = $itemId
        Repo->>PG: COMMIT
        Repo-->>Svc: { cancelled: true, order, reservation }
        
        Note over Svc,Redis: Instant Redis Stock Restoration
        Svc->>Redis: EVAL release_inventory.lua (stockKey, userClaimKey, resvKey, qty)
        Redis-->>Svc: [1, restoredStock, remainingClaim]
        
        Note over Svc,BullMQ: Cancel Expiration Timer
        Svc->>BullMQ: cancelReservationExpiryJob(reservation.id)
        BullMQ-->>Svc: Job Removed
        
        Svc-->>API: order
        API-->>Shopper: 200 OK { success: true, message: "Order cancelled and inventory hold released" }
    end
```

---

## 27. Late Payment Webhook & Automated Refund Flow (Step 35)

```mermaid
sequenceDiagram
    autonumber
    actor Gateway as Payment Gateway
    participant Webhook as PaymentController (Webhook)
    participant Svc as PaymentService
    participant Redis as Redis (Refund Mutex)
    participant Adapter as MockPaymentGatewayAdapter
    participant Repo as PaymentRepository
    participant PG as PostgreSQL (Durable Store)

    Gateway->>Webhook: POST /api/v1/payments/webhook [payment_intent.succeeded]
    Note over Webhook: Signature & Dedup Check Passed
    Webhook->>Svc: handlePaymentSuccess(paymentIntentId, { expectedAmount, expectedCurrency })
    Svc->>Repo: settleSuccessfulPayment(...)

    Note over Repo,PG: Verify amount/currency against payment_intents & attempt pending_payment -> paid
    alt Order status is 'expired' or 'cancelled' (Inventory already released)
        Repo-->>Svc: { settled: false, reason: "ORDER_NOT_PENDING", orderStatus, order, intent }
        Svc->>Redis: acquireLock("lock:payment:refund:<intentId>", 10000)

        Svc->>Repo: getRefundByPaymentIntentId(intentId)
        alt Refund already recorded
            Repo-->>Svc: existingRefund
            Svc-->>Webhook: { refunded: false, alreadyRefunded: true }
        else Initiate Automated Refund
            Svc->>Adapter: refundPaymentIntent({ paymentIntentId, amount: intent.amount, currency: intent.currency, reason })
            Adapter-->>Svc: { refundId: "ref_mock_...", status: "succeeded" }

            Svc->>Repo: recordRefundAndTransitionOrder(...)
            Repo->>PG: BEGIN
            Repo->>PG: UPDATE orders SET status = 'refunded' WHERE id = $orderId AND status IN ('expired', 'cancelled')
            Repo->>PG: UPDATE payment_intents SET status = 'refunded' WHERE id = $intentId
            Repo->>PG: INSERT INTO payment_refunds (...) ON CONFLICT (payment_intent_id) DO NOTHING
            Repo->>PG: COMMIT
            Repo-->>Svc: { recorded: true, refund }

            Svc->>Redis: releaseLock(...)
            Svc-->>Webhook: { settled: false, refunded: true, refundId, orderStatus: "refunded" }
            Webhook-->>Gateway: 200 OK { received: true, status: "refund_initiated", settlement }
        end
    end
```

---

## 28. Transactional Outbox Pattern Architecture (Step 36)

```mermaid
sequenceDiagram
    autonumber
    participant Svc as PaymentService / OrderService
    participant Repo as PaymentRepository / OrderRepository
    participant Outbox as OutboxRepository
    participant PG as PostgreSQL (Single ACID Transaction)
    participant Relay as Outbox Publisher Worker (Step 37)

    Svc->>Repo: settleSuccessfulPayment / cancelOrderAndReservation / recordRefund
    Repo->>PG: BEGIN
    Repo->>PG: Mutate orders / inventory_reservations / flash_sale_items / payment_refunds
    Repo->>Outbox: enqueueEvent({ aggregateType, aggregateId, eventType, payload }, client)
    Outbox->>PG: INSERT INTO outbox_events (status='pending') ON CONFLICT DO NOTHING

    alt Transaction Fails & Rolls Back
        Repo->>PG: ROLLBACK
        Note over Outbox,PG: Both domain mutation and outbox row are discarded (zero phantom events)
    else Transaction Commits
        Repo->>PG: COMMIT
        Note over Outbox,Relay: Domain state & outbox event commit atomically
    end

    Note over Relay,PG: Async Worker (Step 37) polls idx_outbox_pending_available
```

---

## 29. Outbox Event Publisher Worker Flow (Step 37)

```mermaid
sequenceDiagram
    autonumber
    participant Worker as OutboxPublisherWorker
    participant Repo as OutboxRepository
    participant PG as PostgreSQL (outbox_events)
    participant Queue as BullMQ (domain-events Queue)

    Worker->>Repo: recoverStaleProcessingEvents(staleSeconds=60)
    Repo->>PG: UPDATE outbox_events SET status='pending' WHERE status='processing' AND updated_at <= NOW() - 60s

    Worker->>Repo: claimPendingEvents({ batchSize })
    Repo->>PG: BEGIN
    Repo->>PG: SELECT id FROM outbox_events WHERE status='pending' AND available_at <= NOW() LIMIT $batchSize FOR UPDATE SKIP LOCKED
    Repo->>PG: UPDATE outbox_events SET status='processing' WHERE id = ANY($ids) RETURNING *
    Repo->>PG: COMMIT

    loop Each Claimed Event
        Worker->>Queue: publishDomainEvent(event) [jobId: "outbox-" + event.id]
        alt Publish Succeeded
            Queue-->>Worker: { jobId }
            Worker->>Repo: markPublished(event.id)
            Repo->>PG: UPDATE outbox_events SET status='published', published_at=NOW()
        else Publish Failed
            Queue-->>Worker: Error
            Worker->>Repo: markRetryOrFailed({ eventId, errorMessage, maxRetries })
            Repo->>PG: Increment retry_count; either reschedule available_at ('pending') or mark 'failed'
        end
    end
```

---

## 30. Order Confirmation & Email Notification Worker Flow (Step 38)

```mermaid
sequenceDiagram
    autonumber
    participant Queue as BullMQ (domain-events Queue)
    participant Worker as OrderNotificationWorker
    participant Redis as Redis (Sent Marker & Mutex)
    participant PG as PostgreSQL (orders, order_items, users.users)
    participant Mailer as Mailer Service (SMTP / Nodemailer)

    Queue->>Worker: Deliver job { outboxEventId, eventType, payload }
    Worker->>Redis: GET flashcart:notif:sent:<outboxEventId>

    alt Marker Present
        Redis-->>Worker: "1"
        Worker-->>Queue: { status: "SKIPPED", reason: "ALREADY_SENT" }
    else Not Sent Yet
        Worker->>Redis: acquireLock("lock:notif:<outboxEventId>", 30000)
        Worker->>PG: JOIN orders + users.users & SELECT order_items
        PG-->>Worker: Authoritative recipient email, name, & itemized totals
        Worker->>Mailer: sendOrderLifecycleEmail({ eventType, to, fullName, order, items, payload })
        alt SMTP Delivery Succeeded
            Mailer-->>Worker: { messageId }
            Worker->>Redis: SET flashcart:notif:sent:<outboxEventId> "1" EX 604800
            Worker->>Redis: releaseLock(...)
            Worker-->>Queue: { status: "SENT", messageId }
        else SMTP Delivery Failed
            Mailer-->>Worker: Error (Sent marker NOT written)
            Worker->>Redis: releaseLock(...)
            Worker-->>Queue: Throw for BullMQ exponential retry
        end
    end
```

---

## 31. Inventory Reconciliation & Consistency Worker Flow (Step 39)

```mermaid
sequenceDiagram
    autonumber
    participant Reconciler as InventoryReconciliationWorker
    participant Lock as Redis Cluster Mutex
    participant PG as PostgreSQL (Authoritative Source)
    participant Redis as Redis (reconcile_stock_cas.lua)

    Reconciler->>Lock: acquireLock("lock:inventory:reconcile:cluster", 15000)
    alt Lock Contended
        Lock-->>Reconciler: acquired = false (Skip safely)
    else Lock Acquired
        Note over Reconciler,PG: Phase 1: Sweep Overdue Pending Reservations (15s grace buffer)
        Reconciler->>PG: findOverduePendingReservations(graceSeconds=15)
        loop Each Overdue Reservation
            Reconciler->>PG: expireReservationAndOrder(...)
            Reconciler->>Redis: release_inventory.lua & cancelReservationExpiryJob
        end

        Note over Reconciler,PG: Phase 2: Repair Durable reserved_quantity Drift
        Reconciler->>PG: reconcileActiveItemsStockState() [SUM(pending rows) vs reserved_quantity FOR UPDATE]
        PG-->>Reconciler: Authoritative available_quantity per active item

        Note over Reconciler,Redis: Phase 3: Atomic CAS Redis Stock Healing
        loop Each Active Item
            Reconciler->>Redis: GET flashcart:flashsale:stock:<itemId>
            alt Missing or Drifted
                Reconciler->>Redis: EVAL RECONCILE_STOCK_CAS_LUA (observedRaw -> freshAvailable)
                alt Concurrent Shopper Modified Redis
                    Redis-->>Reconciler: [0, "ERR_CONCURRENT_MODIFICATION"] (Abort overwrite)
                else CAS Succeeded
                    Redis-->>Reconciler: [1, freshAvailable]
                end
            end
        end
        Reconciler->>Lock: releaseLock(...)
    end
```

---

## 32. High-Concurrency 10,000-Request Flash Sale Fast Path (Step 40)

```mermaid
flowchart LR
    Burst["10,000 Concurrent Buyers<br/>(Concurrency = 250, Stock = 50)"] --> Meta["Redis Item Metadata Cache<br/>flashcart:flashsale:item_meta:<id> (TTL 10s)"]
    Meta -- "10,000 Hits (~1ms)" --> Lua["Atomic Redis Lua<br/>reserve_inventory.lua"]
    Lua -- "9,950 Rejections (SOLD_OUT)<br/>0 DB Queries" --> Fast409["409 Conflict (p50: 4.57ms, p99: 25.63ms)"]
    Lua -- "50 Winners" --> PG["PostgreSQL Transaction<br/>50 Durable Reservations"]
    PG --> Audit["Zero-Oversell Audit<br/>Redis=0, DB reserved=50, rows=50"]
```

---

## 33. Observability: Prometheus Metrics & W3C Trace Context Flow (Step 41)

```mermaid
flowchart LR
    Client["Client / Gateway<br/>(Optional traceparent header)"] --> ObsMW["observabilityMiddleware<br/>W3C traceId/spanId + X-Request-Id"]
    ObsMW --> Routes["Express Routes<br/>(/checkout, /payments, /flash-sales)"]
    Routes --> Domain["Services & Workers<br/>(Reservation, Order, Payment, Outbox)"]
    ObsMW -- "res.finish -> http_request_duration_seconds<br/>(Normalized route labels)" --> Reg["Shared prom-client Registry<br/>(metricsRegistry)"]
    Domain -- "Domain Counters<br/>(reservations, orders, webhooks, outbox)" --> Reg
    Prom["Prometheus Scraper"] -- "GET /metrics (samples outbox_pending)" --> Reg
```

---

## 34. Graceful Shutdown & Readiness Draining Sequence (Step 42)

```mermaid
sequenceDiagram
    autonumber
    participant LB as Load Balancer / Kubernetes
    participant App as Express (/health/ready)
    participant Shutdown as ShutdownManager (server.js)
    participant Workers as Workers & Schedulers
    participant HTTP as http.Server
    participant Infra as BullMQ Queues / Redis / pg.Pool

    LB->>App: GET /health/ready
    App-->>LB: 200 OK { ready: true, checks: { postgres: "up", redis: "up" } }

    Note over Shutdown: SIGTERM / SIGINT Received (Single-Flight Guard)
    Shutdown->>App: setDraining(true)
    LB->>App: GET /health/ready
    App-->>LB: 503 Service Unavailable { ready: false, status: "draining" }

    Shutdown->>Workers: Stop schedulers, pollers & close BullMQ Workers
    Shutdown->>HTTP: server.close() (drain active requests cleanly)
    HTTP-->>Shutdown: All in-flight HTTP requests completed
    Shutdown->>Infra: Close BullMQ Queues -> Quit Redis -> pool.end()
    Infra-->>Shutdown: Clean teardown (exit 0; bounded force timer cleared)
```

---

## 35. Containerized Deployment & Startup Topology (Step 43)

```mermaid
flowchart TD
    Compose["Docker Compose Stack"] --> PG["postgres:16-alpine<br/>(pg_isready + postgres_data)"]
    Compose --> Redis["redis:7-alpine<br/>(--appendonly yes + redis_data)"]
    PG -- "healthy" --> Migrate["migrate container<br/>node scripts/migrate.js"]
    PG -- "healthy" --> API["api container<br/>ENABLE_BACKGROUND_WORKERS=false<br/>/health/ready"]
    Redis -- "healthy" --> API
    Migrate -- "completed" --> API
    PG -- "healthy" --> Worker["worker container<br/>ENABLE_BACKGROUND_WORKERS=true<br/>(Scheduler, Outbox, Expiry, Notif, Reconciler)"]
    Redis -- "healthy" --> Worker
    Migrate -- "completed" --> Worker
```

---

## 36. Complete End-to-End FlashCart Checkout & Failure-Recovery Topology (Step 44)

```mermaid
flowchart LR
    Admin["Admin API (/api/v1/admin/flash-sales)"] --> PG[("PostgreSQL (ACID Source of Truth)")]
    Admin -. "Evicts item_meta & catalog" .-> Redis[("Redis (Lua, Rate Limit, Cache, Idempotency)")]
    Shopper["Shopper"] --> RL["Rate Limiters & Public Catalog"]
    RL --> Lua["reserve_inventory.lua (5m lease)"]
    Lua -- "Winners only" --> PG
    Shopper --> Checkout["POST /api/v1/checkout (Idempotency-Key)"]
    Checkout --> Intent["POST /api/v1/payments/orders/:id/payment-intent"]
    Gateway["Payment Gateway Webhook"] -- "HMAC-SHA256 + processed_webhooks" --> Settle["Settle / Fail / Auto-Refund"]
    Settle --> Outbox[("outbox_events (Same ACID Tx)")]
    Outbox -- "FOR UPDATE SKIP LOCKED" --> BullMQ["BullMQ (domain-events & reservation-expiry)"]
    BullMQ --> Workers["Email Receipt & Expiry Release Workers"]
    Reconciler["InventoryReconciliationWorker (CAS Lua)"] --> PG
    Reconciler --> Redis
```

---

## 37. Canonical Lock Ordering & Durable Reservation Idempotency (Step 66)

### A. Canonical Row-Level Lock Hierarchy (Deadlock-Free DAG)

All multi-table PostgreSQL transactions perform unlocked foreign-key discovery first (when starting from an `orderId` or `paymentIntentId`) and then acquire exclusive row locks (`FOR UPDATE` / `UPDATE`) in one strict total order wrapped in `withTransaction` (bounded exponential backoff + jitter retry for `40P01`):

```mermaid
flowchart LR
    K["1. reservation_idempotency_keys"] --> R["2. inventory_reservations"]
    R --> O["3. orders"]
    O --> P["4. payment_intents"]
    P --> C["5. flash_sale_user_claims"]
    C --> I["6. flash_sale_items"]
    I --> A["7. payment_refunds / outbox_events"]
```

- **Reserve (`createReservation`)**: `1 -> 2 -> 5 -> 6`
- **Create Order (`createOrderFromReservation`)**: `2 -> 3`
- **Expire Hold (`expireReservationAndOrder`)**: `2 -> 3 -> 5 -> 6`
- **Cancel Order / Failed Payment (`cancelOrderAndReservation`)**: `2 -> 3 -> (4) -> 5 -> 6 -> 7`
- **Settle Payment (`settleSuccessfulPayment`)**: `2 -> 3 -> 4 -> 6 -> 7`
- **Late-Payment Refund (`recordRefundAndTransitionOrder`)**: `2 -> 3 -> 4 -> 7`

### B. Two-Tier Reservation Idempotency Flow (`POST /api/v1/flash-sales/:saleId/items/:itemId/reserve`)

```mermaid
sequenceDiagram
    autonumber
    actor UI as CheckoutPage (sessionStorage key)
    participant MW as requireIdempotency(scope='reserve')
    participant Redis as Redis Cache & Lock
    participant Svc as InventoryReservationService
    participant PG as PostgreSQL (reservation_idempotency_keys)

    UI->>MW: POST /reserve { quantity } + Header: Idempotency-Key
    Note over UI: Reuses same key across retries of identical (saleId, itemId, qty)
    MW->>MW: SHA-256({ endpoint, saleId, itemId, body })
    MW->>Redis: GET flashcart:idempotency:reserve:<userId>:<key>

    alt Redis RESOLVED HIT
        MW-->>UI: 201 Replay (or 422 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH)
    else Redis MISS or IN_FLIGHT -> Consult Durable Lookup
        MW->>PG: SELECT * FROM reservation_idempotency_keys WHERE expires_at > NOW()
        alt Durable PG Record Found
            MW->>Redis: Rehydrate RESOLVED cache
            MW-->>UI: 201 Replay (or 422 Payload Mismatch)
        else First Execution
            MW->>Redis: SET NX PX 30000 IN_FLIGHT
            MW->>Svc: reserve({ userId, flashSaleItemId, quantity, idempotencyKey, requestHash })
            Svc->>Redis: RESERVE_INVENTORY_LUA
            Svc->>PG: BEGIN -> INSERT reservation_idempotency_keys ON CONFLICT DO NOTHING
            alt Concurrent Duplicate Caught in PG
                Svc->>PG: ROLLBACK
                Svc->>Redis: Compensating RELEASE_INVENTORY_LUA
                Svc-->>UI: 201 Durable Replay [X-Cache-Idempotency: HIT]
            else Committed Winner
                Svc->>PG: reserve row + user_claims + flash_sale_items + UPDATE idemp payload -> COMMIT
                MW->>Redis: SET RESOLVED (EX 86400)
                MW-->>UI: 201 Created [X-Cache-Idempotency: MISS]
            end
        end
    end
```

---

## 38. Explicit API vs. Worker Process Topology & Lazy Resource Teardown (Step 67)

```mermaid
flowchart TB
    Compose["Production / Compose Topology"] --> API["API Process (node server.js)<br/>Port 3001 | ENABLE_BACKGROUND_WORKERS=false"]
    Compose --> Worker["Worker Process (node worker.js)<br/>Health Port 3002 | worker-runtime.js"]

    API --> Queues["Lazy BullMQ Producer Proxies<br/>(email, reservation-expiry, domain-events)"]
    Worker --> Loops["Cluster-Locked & SKIP LOCKED Loops<br/>(Scheduler, Outbox, Reconciler)"]
    Worker --> Consumers["BullMQ Consumers (maxRetriesPerRequest: null)<br/>(inventory-release, order-notification, email-verification)"]

    Worker --> Health["Worker Probes & Metrics<br/>/health/live | /health/ready | /health/workers | /metrics"]
    API --> Shutdown["Ordered Teardown<br/>drain -> stop workers/timers -> close queues -> quit Redis -> end PG pool"]
    Worker --> Shutdown
```

- **Full-Stack CI Pipeline ([.github/workflows/ci.yml](file:///Users/manvendrasingh/Desktop/FlashCart/.github/workflows/ci.yml))**:
  1. `backend-unit-and-config`: Node 22 + Redis 7 service, entrypoint syntax checks (`server.js`, `worker.js`, `scripts/*.js`), `npm run test:unit`.
  2. `backend-integration`: PostgreSQL 16 + Redis 7 services, idempotent `npm run migrate` (twice), `npm run test:integration` executing naturally without `--test-force-exit`.
  3. `frontend-build-and-test`: `npm test` (43 client unit/hygiene tests) + `npm run build` (`vite build`).
  4. `infra-validation`: `docker compose config -q` + `Dockerfile`/`worker.js` verification.

---

## 39. Single-RTT Reservation CTE, Cold-Start Coalescing & Bounded Pool Tuning (Step 68)

```mermaid
flowchart LR
    Pool["Bounded pg.Pool<br/>(PG_POOL_MAX=20, connect=15s, idle=30s, stmt=10s)"] --> Path{Reservation Path}
    Path -- "Cold Redis (Item Meta / Stock)" --> SF["In-Process Single-Flight Coalescing<br/>(1 PG query + batch claim pipeline + claims_hydrated sentinel)"]
    Path -- "Service 1-RTT ACID" --> CTE1["Single SQL Statement (No BEGIN/COMMIT RTTs)<br/>elig -> pending_lock (FOR UPDATE) -> claim_upsert -> ins_resv -> upd_item<br/>(CHECK check_quantity_balance aborts & rolls back atomically on overflow)"]
    Path -- "HTTP /reserve + Idempotency-Key" --> TX2["withTransaction (BEGIN -> idempClaim -> CTE + upd_idemp -> COMMIT)"]
```

- **Why this cuts hot-row contention and pool starvation**:
  1. **Single-RTT Writable CTE**: Combining eligibility checks, canonical lock ordering, `flash_sale_user_claims` upsert, `inventory_reservations` insert, and `flash_sale_items` counter increment into one PostgreSQL statement collapses lock hold time inside `flash_sale_items` and eliminates `BEGIN`/`COMMIT` network round-trips when no external TX / idempotency key is required.
  2. **Cold-Start Batch Claim Hydration & Single-Flight Coalescing**: Pre-warming `stock`, `item_meta`, and existing non-zero claims (`getWarmSeed` -> pipelined Redis `user_claim` + `claims_hydrated` sentinel) plus in-process `inflightStockWarms` / `inflightItemMeta` coalescing eliminates the T=0 thundering herd where 200+ brand-new users all stampeded PG `warmUserClaim` before Redis decremented a single unit. Returning/evicted claim mismatches are still authoritatively caught by PG's `claim_upsert` CTE with compensating Redis release and self-healing `warmUserClaim(..., { forceOverwrite: true })`.
  3. **Bounded `pg.Pool` + PgBouncer Sizing**: Default `PG_POOL_MAX=20`, `PG_POOL_IDLE_TIMEOUT_MS=30000`, `PG_POOL_CONNECTION_TIMEOUT_MS=15000`, `PG_STATEMENT_TIMEOUT_MS=10000`. Keep `(API replicas * PG_POOL_MAX) + (Worker replicas * PG_POOL_MAX) < PG max_connections` (e.g., 4 API * 20 + 2 workers * 10 = 100 <= 120 PG slots, or add external PgBouncer transaction pooling when scaling > 5 API replicas). Note that increasing `PG_POOL_MAX` beyond concurrency on the same single `flash_sale_items` row hits diminishing returns because PostgreSQL row-level `UPDATE` locks serialize winners on that one row anyway.

### Architectural Trade-Off Comparison (Step 68 Part D)

| Architecture Option | Durability | Consistency / Oversell Risk | Recovery After API Crash / Redis Restart | Operational Complexity | Expected Throughput | DB Connection Usage |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Original Sync Redis + Multi-Query PG TX** | Synchronous PG commit | Strict zero oversell; high hot-row lock hold across sequential RTTs | Crash-safe in PG; Redis cold-start stampedes PG without coalescing | Moderate | Low under WAN latency (`~15.6 req/s` @ `200/25/50` burst) | High queue dwell per TX |
| **2. Adopted: Sync Redis Lua (Batch-Hydrated + Coalesced) + 1-RTT PG CTE** | Synchronous PG commit | Strict zero oversell (`CHECK` + canonical lock order + idempotency) | Immediate PG recovery; Redis rebuilds from 1 coalesced `getWarmSeed` query | Low–Moderate (no new moving parts) | **`948 req/s`** (`10,000/100/250`), **`37,462 req/s`** sold-out burst, **`~32 req/s`** high-winner WAN (`180/200`) | Bounded (`PG_POOL_MAX=20`, ~0 pool usage on sold-out reject) |
| **3. Partitioned / Sharded PG Inventory Buckets** | Synchronous PG commit across N shard rows | Zero oversell; requires scatter-gather/rebalance if one shard depletes early | Crash-safe in PG; added shard migration & reconciliation logic | High (routing + shard rebalancing + uneven tail depletion) | High for N concurrent winners (`~N` x single-row write throughput) | Moderate–High (concurrency spreads across N rows) |
| **4. Async Durable Reservation Ledger / Queue** | Weak unless pre-committed to local/Kafka durable log first | Risk of over-accept/lost win or UX mismatch if worker drops before PG | Complex replay / compensating UX rejection | Very High | Very high API ingress | Smooth worker drain |

---

## 40. Finite-State Machines & Pre-Gateway Settlement Correctness (Step 69)

```mermaid
stateDiagram-v2
    [*] --> pending_payment : createOrderFromReservation
    pending_payment --> paid : payment_intent.succeeded [reservation=pending & intent=open]
    pending_payment --> expired : expiry/reconciler [status=pending_payment]
    pending_payment --> cancelled : user cancel / payment_failed [status=pending_payment]
    expired --> refunded : late payment_intent.succeeded + refund.succeeded
    cancelled --> refunded : late payment_intent.succeeded + refund.succeeded
    paid --> [*]
    refunded --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> processing : claimEventForProcessing (INSERT ON CONFLICT)
    processing --> processed : business logic succeeded [markEventProcessed]
    processing --> failed : exception/timeout [markEventFailed]
    failed --> processing : webhook retry reclaims & increments attempts
    processing --> processing : stale lease (>30s) reclaim after worker crash
    processed --> [*]
```

### Authoritative State-Transition Matrices ([state-machines.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/state-machines.js))

1. **Inventory Reservations (`inventory_reservations`)**:
   - `∅ -> pending`: `InventoryReservationService.reserve` (`max_per_user`, `[start_time, end_time)`, `allocated >= reserved + sold + qty`, Redis Lua + PG 1-RTT CTE). *Terminal: No*.
   - `pending -> confirmed`: `PaymentRepository.settleSuccessfulPayment` (`WHERE status = 'pending'` under canonical lock; moves `reserved_quantity -> sold_quantity`). *Outbox: `order.paid`*. *Retry: Idempotent `ORDER_NOT_PENDING`*. *Terminal: Yes*.
   - `pending -> expired`: `expireReservationAndOrder` (`WHERE status = 'pending'`; decrements `reserved_quantity` & `claimed_quantity`; releases Redis stock). *Retry: `SKIPPED`*. *Terminal: Yes*.
   - `pending -> cancelled`: `OrderRepository.cancelOrderAndReservation` (`WHERE status = 'pending'`; decrements `reserved_quantity` & `claimed_quantity`; releases Redis stock). *Outbox: `order.cancelled`*. *Retry: `ORDER_NOT_CANCELLABLE`*. *Terminal: Yes*.

2. **Orders (`orders`)**:
   - `∅ -> pending_payment`: `OrderService.createOrderFromReservation` (`resv.status = 'pending'`, DB clock `expires_at > CURRENT_TIMESTAMP`, `uq_order_reservation`). *Terminal: No*.
   - `pending_payment -> paid`: `settleSuccessfulPayment` (`WHERE status = 'pending_payment'` + `resv.status = 'pending'` + `intent IN ('requires_payment_method','processing')`; server amount/currency match; `reserved -> sold`). *Outbox: `order.paid`*. *Terminal: Yes*.
   - `pending_payment -> expired`: `expireReservationAndOrder` (`WHERE status = 'pending_payment'`; cancels open intents). *Terminal: No (awaits late payment refund)*.
   - `pending_payment -> cancelled`: `cancelOrderAndReservation` (`WHERE status = 'pending_payment'`; transitions open intents to `'failed'` or `'cancelled'`). *Outbox: `order.cancelled`*. *Terminal: No (awaits late payment refund)*.
   - `expired | cancelled -> refunded`: `recordRefundAndTransitionOrder` / `reconcileRefundTransition` ONLY when `payment_refunds.status = 'succeeded'` (does **not** recreate reservation or modify inventory). *Outbox: `payment.refunded`*. *Terminal: Yes*.

3. **Payment Intents (`payment_intents`)**:
   - `∅ -> requires_payment_method`: `createPaymentIntentForOrder` (`orders FOR UPDATE` verifies `pending_payment` & unexpired). *Terminal: No*.
   - `requires_payment_method -> processing`: `markPaymentIntentProcessing` (`WHERE status = 'requires_payment_method'`). *Terminal: No*.
   - `requires_payment_method | processing -> succeeded`: `settleSuccessfulPayment` (`WHERE status IN ('requires_payment_method','processing')`). *Terminal: Until refund*.
   - `requires_payment_method | processing -> failed`: `handlePaymentFailure` (`WHERE status IN ('requires_payment_method','processing')`; never overwrites `'succeeded'` or `'refunded'`).
   - `requires_payment_method | processing -> cancelled`: `expireReservationAndOrder` / user `cancelOrderAndReservation`.
   - `* (non-refunded) -> refunded`: ONLY when `payment_refunds.status = 'succeeded'` on expired/cancelled late payment. *Terminal: Yes*.

4. **Payment Refunds (`payment_refunds`)**:
   - `∅ -> pending | succeeded | failed`: `_initiateLatePaymentRefund` under Redis refund lock `lock:payment:refund:<intentId>` + `uq_payment_refunds_intent`. Only `'succeeded'` moves `orders` & `payment_intents` to `'refunded'`.
   - `pending -> succeeded | failed`: `PaymentService.reconcileRefund` (`refund.succeeded` / `refund.failed` webhook or `gatewayAdapter.getRefundStatus`); rejects `'succeeded' -> 'failed'` (`409 ILLEGAL_STATE_TRANSITION`).
   - `failed -> pending | succeeded`: Safe retry inside `_initiateLatePaymentRefund` updates existing row cleanly. *Terminal: `'succeeded'`*.

5. **Webhook Processing Records (`processed_webhooks`)**:
   - `∅ -> processing`: `WebhookRepository.claimEventForProcessing` (`ON CONFLICT DO NOTHING` after cryptographic HMAC check on raw bytes).
   - `processing -> processed`: `markEventProcessed` (`WHERE status = 'processing'`); subsequent replays return `200 duplicate_skipped`. *Terminal: Yes*.
   - `processing -> failed`: `markEventFailed` on handler error/mismatch -> retry re-claims `'failed' -> 'processing'` (incrementing `attempts`).
   - concurrent/stale `processing`: active lease returns `409 EVENT_PROCESSING_IN_PROGRESS`; stale lease (`> 30s`) allows crash reclaim.

---

## 41. Razorpay Standard Checkout Integration — Test Mode Only (Step 70)

```mermaid
sequenceDiagram
    autonumber
    actor Buyer as Buyer (React PaymentPage)
    participant API as FlashCart API
    participant PG as PostgreSQL
    participant RZP as Razorpay API (Test Mode)

    Buyer->>API: POST /api/v1/payments/orders/:orderId/payment-intent
    API->>PG: Verify order ownership, pending_payment, unexpired window
    API->>RZP: POST /v1/orders { amount: paise, currency: "INR", payment_capture }
    RZP-->>API: order_xxx (status: created)
    API->>PG: Store provider='razorpay', provider_order_id, amount_subunits
    API-->>Buyer: { key_id: "rzp_test_...", provider_order_id, amount_subunits, currency }
    Buyer->>RZP: Open Standard Checkout (checkout.js) & authorize payment
    RZP-->>Buyer: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
    Buyer->>API: POST /api/v1/payments/orders/:orderId/verify
    API->>API: Verify HMAC(KEY_SECRET, order_id|payment_id) + match DB provider_order_id
    API->>RZP: GET /v1/payments/:id (verify amount, currency, status=authorized|captured)
    alt payment captured & order pending_payment
        API->>PG: settleSuccessfulPayment (paid + confirmed + sold_quantity += qty + outbox)
    else payment captured after expiry/cancel
        API->>RZP: POST /v1/payments/:id/refund
        API->>PG: Record payment_refunds ('pending'|'succeeded'), keep inventory released
    end
    RZP-->>API: POST /api/v1/payments/webhook [X-Razorpay-Signature, X-Razorpay-Event-Id]
```

- **Gateway Abstraction & Dual-Secret Separation**: [payment-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/payment-gateway.adapter.js) preserves `MockPaymentGatewayAdapter` (`PAYMENT_PROVIDER=mock`) alongside [razorpay-gateway.adapter.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/adapters/razorpay-gateway.adapter.js) (`PAYMENT_PROVIDER=razorpay`, `RAZORPAY_MODE=test` strictly enforced). `RAZORPAY_KEY_SECRET` signs `/verify` checkout callbacks and Basic Auth API requests, while `RAZORPAY_WEBHOOK_SECRET` verifies `X-Razorpay-Signature` over raw unparsed request bytes. Only the public `rzp_test_*` `key_id` reaches the browser.

---

## 42. Frontend Cart Deduplication, Compact Thumbnails & Scope Clarity (Step 71)

- **TanStack Query Single-Flight Availability Verification ([CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx))**:
  - Replaced manual `useEffect(verifyAllItems, [items.length])` fetching with `@tanstack/react-query` `useQueries` over deduplicated IDs from `getUniqueCartQueryTargets(items)` ([cart.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/cart.js)), sharing query keys (`["flash-sales", "detail", id]` and `["products", "detail", id]`) with `FlashSaleDetailPage` and `ProductDetailPage`.
  - Preserved `<StrictMode>` in [main.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/main.jsx); by omitting `signal` destructuring in `CartPage`'s `queryFn`, React Query retains the active in-flight promise across StrictMode's simulated unmount/remount (`4` completed / `0` canceled requests for `4` unique targets in both Dev `:5173` and Prod `:4173`).
- **Compact `ProductImage` & Mobile Grid Containment ([ProductImage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductImage.jsx), [ProductCard.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductCard.jsx))**:
  - Added `compact` sizing (`px-1.5`, `text-[9px]`), `max-w-full truncate font-mono`, `title={sku}` hover tooltip, and `role="img"` / `aria-label` accessibility on placeholders, keeping `h-16 w-20` (`80x64`) thumbnails fixed with zero horizontal overflow (`375px` mobile verified via `min-w-0` grid track constraints).
- **Explicit Flash-Sale vs. Saved Catalog Scope ([CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx), [ProductDetailPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/ProductDetailPage.jsx))**:
  - Clearly distinguishes checkout-enabled **Flash-Sale Drops** (`Checkout Drop` / `Checkout Next Eligible Drop`, plus active/expired 5-minute reservation hold banner via `evaluateCheckoutHoldDisplay`) from **Saved Catalog Items** (`Saved Only`, explicit non-checkoutable info banner, disabled `Catalog Checkout Unavailable` action, and honest catalog PDP copy).

---

## 43. Final Architectural Verification Summary (Step 72)

- The complete end-to-end production-hardening architecture (`server.js` API-only + `worker.js` runtime + Razorpay Test Mode gateway + single-RTT writable CTE reservations + persistent `flash_sale_user_claims` quotas + canonical lock DAG + React 19 TanStack Query SPA) is verified and baselined in [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md).
- Readiness boundaries separate **Local / Demo / Razorpay Test Mode (`GO`)** from **Staging (`CONDITIONAL GO`)** and **Live-Payment Production (`NO-GO`)**, explicitly locking `rzp_live_*` keys out in [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js#L87-L104) until live-payment onboarding and remaining operational findings are resolved.
















