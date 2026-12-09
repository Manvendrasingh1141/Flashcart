# FlashCart Production Operations Runbook

This runbook documents startup, database migrations, health verification, monitoring alerts, and incident recovery playbooks for the FlashCart backend.

---

## 1. Architecture & Runtime Roles

FlashCart ships a single immutable container image (`server/Dockerfile`) running under two separated runtime roles in [docker-compose.yml](file:///Users/manvendrasingh/Desktop/FlashCart/docker-compose.yml):

| Service | Command / Env | Responsibilities |
|---|---|---|
| `postgres` | `postgres:16-alpine` | Durable ACID store of record (`orders`, `inventory_reservations`, `flash_sales`, `payment_intents`, `payment_refunds`, `processed_webhooks`, `outbox_events`) |
| `redis` | `redis:7-alpine --appendonly yes` | Atomic inventory Lua reservation (`reserve_inventory.lua`), distributed token-bucket rate limiting, idempotency cache, catalog cache, cluster locks, BullMQ backing store |
| `migrate` | `node scripts/migrate.js` | One-shot ordered schema migration tracked via `schema_migrations` |
| `api` | `node server.js` (`ENABLE_BACKGROUND_WORKERS=false`) | Stateless horizontally scalable Express HTTP API (`/api/v1/*`, `/health/*`, `/metrics`). Never spawns background worker fleets unless `ENABLE_BACKGROUND_WORKERS=true` in local combined dev mode (`npm run dev:combined`). |
| `worker` | `node worker.js` (`WORKER_HEALTH_PORT=3002`) | Dedicated background worker fleet (`worker-runtime.js`): `FlashSaleSchedulerService`, `OutboxPublisherWorker`, `InventoryReconciliationWorker`, plus BullMQ consumers (`inventory-release`, `domain-events`, `email-verification`), each toggleable via `WORKER_RUN_*` flags. Exposes `:3002/health/live`, `/health/ready`, `/health/workers`, `/metrics`. |

---

## 2. Deployment & Startup Procedure

### 2.1 Environment Configuration Checklist
Copy [server/.env.example](file:///Users/manvendrasingh/Desktop/FlashCart/server/.env.example) to `.env`. When `NODE_ENV=production`, [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js) enforces fail-fast validation at boot and rejects development fallback defaults:
- **Required**: `PORT`, `POSTGRES_URL`, `REDIS_URL`, `JWT_SECRET` (>= 16 chars), `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`.
- **Lifecycle & Worker Flags**:
  - `ENABLE_BACKGROUND_WORKERS=false` on API replicas (`node server.js`), or run `npm run dev:combined` locally when single-process combined mode is desired.
  - `WORKER_HEALTH_PORT` (default `3002`) on dedicated worker processes (`node worker.js` / `npm run start:worker`).
  - Selective consumer toggles (default `true`): `WORKER_RUN_SCHEDULER`, `WORKER_RUN_OUTBOX`, `WORKER_RUN_RECONCILER`, `WORKER_RUN_RELEASE`, `WORKER_RUN_NOTIFICATIONS`, `WORKER_RUN_EMAIL`.
  - `SHUTDOWN_TIMEOUT_MS` (default `15000`).

### 2.2 Ordered Deployment Sequence
```bash
# 1. Validate compose manifest
docker compose config -q

# 2. Run ordered database migrations before starting app containers
cd server && npm run migrate

# 3. Boot stack cleanly via Docker Compose
docker compose up -d
```
*(Note: If connecting against an existing pre-tracked database, execute `node scripts/migrate.js --baseline` once to record existing schemas in `schema_migrations`.)*

---

## 3. Health Probes, Graceful Shutdown & Observability

- **Liveness Probe**: `GET /health/live` ➔ `200 OK` (`{ status: "alive", uptime_seconds }`). Exempt from rate limiters.
- **Readiness Probe**: `GET /health/ready` ➔ `200 OK` when PostgreSQL `SELECT 1` and Redis `PING` succeed within 2.5s; returns `503 Service Unavailable` with `status: "draining"` immediately upon `SIGTERM`/`SIGINT` or `status: "degraded"` if a store is unreachable.
- **Shutdown Order** ([shutdown.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/lifecycle/shutdown.js)):
  `setDraining(true)` ➔ stop schedulers/pollers/BullMQ workers ➔ `server.close()` HTTP drain ➔ close BullMQ producer queues ➔ quit `redisClient` ➔ close `pg.Pool`.
- **Prometheus Scrape Endpoint**: `GET /metrics` exposes default Node metrics plus:
  - `flashcart_http_request_duration_seconds` & `flashcart_http_requests_total` (normalized route labels)
  - `flashcart_inventory_reservations_total{outcome}`
  - `flashcart_orders_transitions_total{status}`
  - `flashcart_payment_webhooks_total{event_type, outcome}`
  - `flashcart_outbox_events_total{outcome}` & `flashcart_outbox_pending_events` gauge
  - `flashcart_cache_requests_total{outcome}`

---

## 4. Incident Response Playbooks

### Playbook A: Emergency Campaign Pause (Pricing Error / Stock Anomaly)
1. Call the atomic admin FSM endpoint:
   ```bash
   curl -X PATCH http://<host>:3001/api/v1/admin/flash-sales/<SALE_ID>/status \
     -H "Content-Type: application/json" \
     -H "x-admin-key: $ADMIN_KEY" \
     -d '{"status":"paused"}'
   ```
2. Verify catalog & item metadata caches (`flashcart:flashsale:v1:*` and `flashcart:flashsale:item_meta:*`) are evicted automatically; active `reserve()` attempts immediately reject with `SALE_NOT_ACTIVE`.

### Playbook B: Redis Restart / Cache Eviction / Stock Drift
1. Confirm Redis availability via `GET /health/ready`.
2. Ensure `InventoryReconciliationWorker` is active (`ENABLE_BACKGROUND_WORKERS=true`) or trigger a manual reconciliation cycle:
   ```bash
   cd server && node --input-type=module -e "
   import reconciler from './src/workers/inventory-reconciliation.worker.js';
   const res = await reconciler.runReconciliationCycle({ graceSeconds: 15 });
   console.log(res);
   process.exit(0);
   "
   ```
3. The worker sweeps missed expired `pending` reservations, repairs `flash_sale_items.reserved_quantity`, and uses `RECONCILE_STOCK_CAS_LUA` to resync Redis without overwriting concurrent checkouts.

### Playbook C: Dead-Letter `'failed'` Events in `outbox_events`
1. Inspect failed rows and error messages:
   ```sql
   SELECT id, aggregate_type, aggregate_id, event_type, retry_count, last_error, updated_at
   FROM outbox_events
   WHERE status = 'failed'
   ORDER BY updated_at DESC
   LIMIT 50;
   ```
2. After resolving the downstream Redis/SMTP issue, requeue eligible rows safely:
   ```sql
   UPDATE outbox_events
   SET status = 'pending', retry_count = 0, available_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
   WHERE status = 'failed' AND id = '<EVENT_UUID>';
   ```

### Playbook D: Auditing Late-Payment Automatic Refunds
When a payment webhook succeeds after the 5-minute reservation expired or the shopper cancelled, FlashCart transitions the order to `'refunded'` without deducting stock. Audit refunds cleanly:
```sql
SELECT r.id AS refund_id, r.order_id, r.payment_intent_id, r.amount, r.currency, r.reason, r.status, r.created_at
FROM payment_refunds r
ORDER BY r.created_at DESC
LIMIT 50;
```
Verify invariant parity (`allocated >= reserved + sold` on all `flash_sale_items`):
```sql
SELECT id, flash_sale_id, allocated_quantity, reserved_quantity, sold_quantity
FROM flash_sale_items
WHERE reserved_quantity + sold_quantity > allocated_quantity;
```
This query must always return `0` rows.
