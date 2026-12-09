# FlashCart API Endpoint Inventory

> **Step 45 Verification Artifact** — Independently verified against `server/src/app.js`, `server/src/routes/*`, `server/src/validators/*`, `server/src/controllers/*`, and `server/src/middlewares/*`. Do not modify endpoints or contracts silently.

---

## 1. Authentication & Email Verification Endpoints (`/api/auth`)

| Method | Endpoint | Purpose | Auth | Role | Request | Response | Frontend consumer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/register` | Create user (`pending_verification`) and enqueue 6-digit OTP | Public (Rate-limited) | Any | Body JSON: `{ full_name, email, password }` (`full_name` <= 120 chars, `email` <= 254 chars, `password` <= 72 UTF-8 bytes) | `201`: `{ message, user: { id, full_name, email }, accountStatus }`<br>`202`: `{ message, accountStatus }` | `RegisterPage` |
| `POST` | `/api/auth/verify-email` | Verify 6-digit OTP and activate user account | Public (Rate-limited) | Any | Body JSON: `{ email, otp }` (`otp`: `/^\d{6}$/`) | `200`: `{ message, account: { id, email, account_status: "active", email_verified_at } }` | `VerifyEmailPage` |
| `POST` | `/api/auth/resend-otp` | Re-send verification OTP with anti-enumeration response | Public (Rate-limited) | Any | Body JSON: `{ email }` | `202`: `{ message }` | `VerifyEmailPage` |
| `POST` | `/api/auth/login` | Authenticate user, create `auth.sessions` row, set HttpOnly refresh cookie, issue access JWT (incl. `session_id`) | Public (Rate-limited) | Active user | Body JSON: `{ email, password }` | `200`: `{ message, user: { id, full_name, email, is_admin }, accessToken }` + `Set-Cookie: refreshToken` | `LoginPage` |
| `POST` | `/api/auth/refresh-token` | Rotate HttpOnly `refreshToken` cookie (`refreshMiddleware`) and issue new access JWT + user snapshot | HttpOnly Cookie (`refreshToken`) | Active session | Cookie: `refreshToken` (path `/api/auth`) | `200`: `{ message, accessToken, tokenType: "Bearer", expiresIn: 600, user: { id, full_name, email, is_admin } }` + rotated `Set-Cookie` | Axios interceptor & session restore |
| `GET` | `/api/auth/me` | Restore active profile and non-authoritative `is_admin` UI hint | `authMiddleware` (`Bearer`) | Authenticated user | Header: `Authorization: Bearer <token>` | `200`: `{ user: { id, full_name, email, account_status, email_verified_at, created_at, last_login_at, is_admin } }` | Session bootstrap, `ProfilePage` |
| `POST` | `/api/auth/logout` | Revoke current session + active refresh token, clear cookie | `authMiddleware` (`Bearer`) | Authenticated user | Header: `Authorization: Bearer <token>` + Cookie | `200`: `{ message: "Logged out successfully" }` | Top navigation / Account |
| `POST` | `/api/auth/logout-all` | Revoke all active sessions for user across devices | `authMiddleware` (`Bearer`) | Authenticated user | Header: `Authorization: Bearer <token>` | `200`: `{ message, revokedSessions }` | `ProfilePage` / Security settings |
| `GET` | `/api/auth/get-all-users` | List safe user projections from `users.users` | `authMiddleware` + `authorizeAdmin` | Admin | Header: `Authorization: Bearer <adminToken>` | `200`: `{ users: [{ id, full_name, email, account_status, created_at, last_login_at }] }` | Internal Admin only |

---

## 2. Product Catalog Endpoints (`/api/v1/products`)

| Method | Endpoint | Purpose | Auth | Role | Request | Response | Frontend consumer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/categories` | List active product categories | Public | Any | None | `200`: `{ success: true, data: { categories: [{ id, parent_id, name, slug, description, status }] } }` | `ProductsPage`, `AdminProductsPage` |
| `GET` | `/api/v1/products` | List, search, filter, sort, and paginate active products | Public | Any | Query: `page` (1+), `limit` (1–100), `search` (1–100), `categoryId`, `status` (must be `"active"`), `minPrice`, `maxPrice`, `sortBy` (`newest`, `oldest`, `price_low`, `price_high`, `name_asc`, `name_desc`) | `200`: `{ success: true, message, data: Product[], pagination: { page, limit, total, totalPages, hasNextPage, hasPreviousPage } }` (Product includes `images[]`) | `HomePage`, `ProductsPage` |
| `GET` | `/api/v1/products/:productId` | Retrieve single product detail with ordered `images[]` | Public | Any | Params: `productId` (positive BigInt) | `200`: `{ success: true, message, data: { product } }` | `ProductDetailPage` |
| `GET` | `/api/v1/products/sku/:sku` | Retrieve single product detail by SKU | Public | Any | Params: `sku` (`^[A-Za-z0-9][A-Za-z0-9._-]*$`) | `200`: `{ success: true, message, data: { product } }` | Optional deep link |
| `POST` | `/api/v1/products` | Create catalog product (`draft`, `active`, `archived`) | `authMiddleware` | Admin (`authorizeAdmin`) | Body JSON: `{ sku, name, price, category_id?, description?, currency?, status? }` (`rejectUnknownFields` strictly enforced) | `201`: `{ success: true, message, data: { product } }` | `AdminProductsPage` |
| `PATCH` | `/api/v1/products/:productId` | Partial update of product fields or lifecycle status | `authMiddleware` | Admin (`authorizeAdmin`) | Params: `productId`; Body JSON: >=1 of `{ category_id, sku, name, description, price, currency, status }` | `200`: `{ success: true, message, data: { product } }` | `AdminProductsPage` |
| `DELETE` | `/api/v1/products/:productId` | Delete catalog product | `authMiddleware` | Admin (`authorizeAdmin`) | Params: `productId` | `200`: `{ success: true, message, data: { product } }` | `AdminProductsPage` |

---

## 3. Flash-Sale Discovery & Administration Endpoints

| Method | Endpoint | Purpose | Auth | Role | Request | Response | Frontend consumer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/flash-sales` | List public flash sales with Redis Cache-Aside | Public | Any | Query: `status` (`active`\|`scheduled`\|`ended`\|`paused`, default `active`), `page` (1+), `limit` (1–50) | `200`: `{ success: true, data: { flash_sales: [...with item_count], pagination: { page, limit, total, total_pages } } }` | `HomePage`, `FlashSalesPage` |
| `GET` | `/api/v1/flash-sales/:id` | Flash sale detail with items, computed discount & remaining qty | Public | Any | Params: `id` (positive BigInt) | `200`: `{ success: true, data: { flash_sale: { ...sale, items: [{ id, product_id, product_name, product_sku, regular_price, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status, discount_percentage, remaining_quantity }] } } }` | `FlashSaleDetailPage` |
| `POST` | `/api/v1/admin/flash-sales` | Create flash sale campaign (with optional initial items) | `adminAuthMiddleware` | Admin (`authorizeAdmin`) | Body JSON: `{ title, description?, start_time, end_time, status?: 'scheduled'\|'active', items?: [{ product_id, flash_price, allocated_quantity, max_per_user?, status? }] }` | `201`: `{ success: true, message, data: { flash_sale } }` | `AdminFlashSalesPage` |
| `POST` | `/api/v1/admin/flash-sales/:id/items` | Enroll product into existing flash sale | `adminAuthMiddleware` | Admin (`authorizeAdmin`) | Params: `id`; Body JSON: `{ product_id, flash_price, allocated_quantity, max_per_user?, status? }` | `201`: `{ success: true, message, data: { item } }` | `AdminFlashSaleDetailPage` |
| `GET` | `/api/v1/admin/flash-sales/:id` | Fetch raw admin flash sale & enrolled items | `adminAuthMiddleware` | Admin (`authorizeAdmin`) | Params: `id` | `200`: `{ success: true, data: { flash_sale } }` | `AdminFlashSaleDetailPage` |
| `PATCH` | `/api/v1/admin/flash-sales/:id/status` | Transition flash sale FSM state (`active`, `paused`, `ended`, `cancelled`) | `adminAuthMiddleware` | Admin (`authorizeAdmin`) | Params: `id`; Body JSON: `{ status }` | `200`: `{ success: true, message, data: { flash_sale } }` | `AdminFlashSaleDetailPage` |

---

## 4. Cart, Inventory Reservation, Checkout, Orders & Payments

| Method | Endpoint | Purpose | Auth | Role | Request | Response | Frontend consumer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| *(None)* | *(Cart routes)* | **No backend cart endpoints exist** | N/A | N/A | N/A | N/A | Client-side cart UI for browsing; flash-sale checkout via reservations |
| `POST` | `/api/v1/flash-sales/:saleId/items/:itemId/reserve` | Atomically reserve flash-sale inventory via Redis Lua + PostgreSQL (`300s` TTL) | `authMiddleware` + `flashSalePurchaseRateLimiter` | Customer | Params: `saleId`, `itemId`; Body: `{ quantity }` (`1..10`, default `1`) | `201`: `{ success: true, data: { reservation: { reservation_id, expires_at, remaining_stock, ... } } }` | `FlashSaleDetailPage` |
| `POST` | `/api/v1/checkout` | Convert pending reservation into `pending_payment` order | `authMiddleware` + `requireIdempotency()` | Authenticated customer | Header: `Idempotency-Key` (>=8 chars); Body: `{ reservation_id }` | `201`: `{ success: true, data: { order: { ...order, items: [...] } } }` | `CheckoutPage` |
| `GET` | `/api/v1/orders` | List authenticated customer's paginated orders + items + payment/refund summary | `authMiddleware` | Authenticated customer | Query: `page`, `limit`, `status` | `200`: `{ success: true, data: { orders, pagination } }` | `AccountOrdersPage` |
| `GET` | `/api/v1/checkout/:orderId` | Retrieve order + `order_items` | `authMiddleware` | Owner/Customer | Params: `orderId` (UUID) | `200`: `{ success: true, data: { order } }` | `CheckoutPage`, `PaymentPage`, `AccountOrderDetailPage` |
| `POST` | `/api/v1/checkout/orders/:orderId/cancel` | Cancel unpaid order & release inventory hold immediately | `authMiddleware` | Owner/Customer | Params: `orderId` | `200`: `{ success: true, message, data: { order } }` | `CheckoutPage`, `AccountOrderDetailPage` |
| `POST` | `/api/v1/payments/orders/:orderId/payment-intent` | Create or reuse active payment intent for order | `authMiddleware` | Owner/Customer | Params: `orderId` | `201`: `{ success: true, data: { payment_intent: { payment_intent_id, client_secret, amount, currency, status, order_id } } }` | `PaymentPage` |
| `POST` | `/api/v1/payments/orders/:orderId/sandbox-complete` | Non-production server-side mock gateway settlement (disabled in `NODE_ENV=production`) | `authMiddleware` | Owner/Customer | Params: `orderId`; Body: `{ outcome: "succeeded" \| "failed" }` | `200`: `{ success: true, data: { outcome, settlement_status, settlement, order } }` | `PaymentPage` (Sandbox mode) |

---

## 5. Step 46 Admin Read & Overview Endpoints

| Method | Endpoint | Purpose | Auth | Role | Request | Response | Frontend consumer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/admin/overview` | Real PostgreSQL summary counts, paid revenue by currency, active holds & outbox status | `adminAuthMiddleware` + `authorizeAdmin` | Admin | None | `200`: `{ success: true, data: { products_by_status, flash_sales_by_status, orders_by_status, paid_revenue_by_currency, active_reservations, outbox_by_status } }` | `AdminDashboardPage` |
| `GET` | `/api/v1/admin/products` | Admin catalog listing including `draft` and `archived` products | `adminAuthMiddleware` + `authorizeAdmin` | Admin | Query: `page`, `limit`, `search`, `categoryId`, `status` (`all`\|`draft`\|`active`\|`archived`), `sortBy` | `AdminProductsPage` |
| `GET` | `/api/v1/admin/flash-sales` | Admin campaign listing across all statuses incl. `cancelled` | `adminAuthMiddleware` + `authorizeAdmin` | Admin | Query: `page`, `limit`, `status` (`all`\|`scheduled`\|`active`\|`paused`\|`ended`\|`cancelled`) | `AdminFlashSalesPage` |
| `GET` | `/api/v1/admin/orders` | Admin paginated order listing with customer email, items, payment & refund status | `adminAuthMiddleware` + `authorizeAdmin` | Admin | Query: `page`, `limit`, `status` | `AdminOrdersPage` |

---

## 6. Internal Endpoints — MUST NOT Be Called Directly from Browser UI

| Method | Endpoint | Purpose | Reason Browser Must Not Call |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/payments/webhook` | Ingests HMAC-SHA256 signed provider events (`x-webhook-signature`) via `express.raw` | Server-to-server only; requires `PAYMENT_WEBHOOK_SECRET`, never exposed to clients |
| `GET` | `/metrics` | Prometheus text exposition metrics (`prom-client`) | Operational telemetry scraper endpoint |
| `GET` | `/health/live` | Liveness probe (`{ status, uptime_seconds }`) | Load balancer / Kubernetes probe |
| `GET` | `/health/ready` | Readiness probe checking PostgreSQL + Redis | Load balancer / Kubernetes probe (read-only status badge in Admin optional) |
| `GET` | `/admin`, `/admin/redis`, `/admin/workers`, `/admin/postgres` | Legacy SSR HTML diagnostics views | Internal ops pages (currently unprotected — must be gated, not used by customer SPA) |
