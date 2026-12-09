# FlashCart API Integration Inventory & User Flows (`05`)

> **Phase H Deliverable (Step 45)** — Complete endpoint audit derived strictly from inspecting `server/src/app.js`, `server/src/routes/*`, `server/src/controllers/*`, `server/src/validators/*`, `server/src/middlewares/*`, `server/src/services/*`, and `server/src/repositories/*`.

---

## 1. Backend Error, Auth, Cookie & Rate-Limit Mechanics (Observed)

### 1.1 Auth & Cookie Strategy (`server/src/controllers/users/auth.controller.js`, `access.middleware.js`, `refresh.middleware.js`)
- **Access Token**: JWT (`HS256`, `expiresIn: "10m"`) transmitted via `Authorization: Bearer <accessToken>` header.
  - `authMiddleware` verifies JWT signature (`JWT_SECRET`), requires `decoded.user_id` AND `decoded.session_id`, checks Redis (`auth:session:<session_id>`, `auth:user:<user_id>`) with PostgreSQL fallback (`auth.sessions` JOIN `users.users`), checks `session.status === 'active'`, `idle_expires_at > now`, `absolute_expires_at > now`, and `user.account_status === 'active'`. Sets `req.user = { user_id, session_id, email }`.
- **Refresh Token**: Opaque 64-byte random hex stored as `HttpOnly` cookie:
  - Cookie name: `refreshToken`
  - Options: `{ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/auth", maxAge: 30d }`
  - Rotation: Single-use SHA-256 hashed in `auth.refresh_tokens`; reuse revokes the entire session (`revoke_reason = 'refresh_token_reuse'`).
- **CORS**: **`cors` package is in `server/package.json` (`^2.8.6`), but `cors()` is NOT mounted in `server/src/app.js`**.
- **CSRF**: No CSRF token endpoint exists; protection relies on `SameSite=Lax` cookie scoped to `/api/auth` plus Bearer Authorization headers for API mutations.

### 1.2 Error Response Envelopes (Inconsistent Across Modules — Must Normalize in Axios Client)
1. **Standardized Error Middleware (`server/src/middlewares/error.middleware.js`)** — used by Products, Flash Sales, Checkout, Payments, 404:
   ```json
   {
     "success": false,
     "error": {
       "code": "STRING_ERROR_CODE",
       "message": "Human readable message"
     }
   }
   ```
2. **Auth Middleware / Auth Controllers (`auth.controller.js`, `access.middleware.js`, `logout.controller.js`, `register.controller.js`)**:
   ```json
   { "message": "Human readable message" }
   ```
   *(And optional `accountStatus` in `register.controller.js` `202` responses.)*
3. **Rate Limit Middleware (`server/src/middlewares/rate-limit.middleware.js`)** — HTTP `429`:
   Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`
   Body:
   ```json
   {
     "success": false,
     "error": {
       "code": "RATE_LIMIT_EXCEEDED",
       "message": "...",
       "retryAfterSeconds": 12
     }
   }
   ```

---

## 2. Classified Endpoint Inventory (All Observed Routes)

### Group 1: Public Client Endpoints

| Method & Route | Purpose | Auth / Authz | Request Params / Query / Body | Success Response | Known Errors | Consumer Page | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `POST /api/auth/register` | Create user account & send 6-digit email OTP | Public | Body: `{ full_name, email, password }` (name <=120, email <=254, pwd <=72 UTF-8 bytes) | `201`: `{ message, user: { id, full_name, email }, accountStatus }`<br>`202`: `{ message, accountStatus }` | `400` validation, `409` email exists, `500` | `RegisterPage` | Ready (no rate limit issue) |
| `POST /api/auth/verify-email` | Verify 6-digit OTP & activate account | Public | Body: `{ email, otp }` (`^\d{6}$`) | `200`: `{ message, account: { id, email, account_status: "active", email_verified_at } }` | `400` invalid/expired OTP, `503` service unavailable | `VerifyEmailPage` | Ready |
| `POST /api/auth/resend-otp` | Resend email verification OTP | Public | Body: `{ email }` | `202`: `{ message }` (anti-enumeration generic message) | `400` missing email, `500` conflict | `VerifyEmailPage` | Ready |
| `POST /api/auth/login` | Sign in & issue access JWT + refresh cookie | Public (active verified account) | Body: `{ email, password }` | `200`: `{ message, user: { id, full_name, email }, accessToken }` + `Set-Cookie: refreshToken` | `400` missing fields, `401` invalid credentials, `403` suspended / unverified | `LoginPage` | **BLOCKER #1** (JWT missing `session_id`) |
| `POST /api/auth/refresh-token` | Rotate HttpOnly refresh cookie & issue fresh access JWT | Public w/ HttpOnly `refreshToken` cookie | Cookie: `refreshToken` | `200`: `{ message, accessToken, tokenType: "Bearer", expiresIn: 600 }` + rotated `Set-Cookie` | `401` missing/invalid/expired/reused token, `403` account inactive, `503` | `api/client.js` & session bootstrap | Needs CORS/proxy; also missing `user` or `GET /me` |
| `GET /api/v1/products` | Browse/search/filter/sort active products | Public | Query: `page` (1+), `limit` (1–100), `search` (1–100), `categoryId`, `status="active"`, `minPrice`, `maxPrice`, `sortBy` (`newest`, `oldest`, `price_low`, `price_high`, `name_asc`, `name_desc`) | `200`: `{ success: true, message, data: Product[], pagination: { page, limit, total, totalPages, hasNextPage, hasPreviousPage } }` | `400` validation error (non-active status, minPrice>maxPrice, unknown fields) | `HomePage`, `ProductsPage` | Ready (note: no `/categories` endpoint yet) |
| `GET /api/v1/products/sku/:sku` | Fetch product by SKU | Public | Params: `sku` | `200`: `{ success: true, message, data: { product } }` | `400` invalid SKU, `404` not found | Optional deep link | Ready |
| `GET /api/v1/products/:productId` | Fetch single product detail + images | Public | Params: `productId` (positive BigInt) | `200`: `{ success: true, message, data: { product } }` | `400` invalid ID, `404` not found | `ProductDetailPage` | Ready |
| `GET /api/v1/flash-sales` | List flash-sale campaigns | Public | Query: `status` (`active`, `scheduled`, `ended`, `paused`; default `active`), `page` (1+), `limit` (1–50) | `200`: `{ success: true, data: { flash_sales: [...with item_count], pagination: { page, limit, total, total_pages } } }` | `400` validation error (`cancelled` rejected on public query) | `HomePage`, `FlashSalesPage` | Ready |
| `GET /api/v1/flash-sales/:id` | Flash-sale detail + items, discount math & remaining qty | Public | Params: `id` (positive BigInt) | `200`: `{ success: true, data: { flash_sale: { ...sale, items: [...] } } }` | `400` invalid ID, `404` not found | `FlashSaleDetailPage` | Ready |

### Group 2: Authenticated Customer Endpoints

| Method & Route | Purpose | Auth / Authz | Request Params / Body | Success Response | Known Errors | Consumer Page | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `POST /api/auth/logout` | Revoke current session & clear refresh cookie | `authMiddleware` | Bearer token + cookie | `200`: `{ message: "Logged out successfully" }` | `401`, `503` | `TopNav` / `ProfilePage` | Blocked until Blocker #1 fixed |
| `POST /api/auth/logout-all` | Revoke all active sessions for user | `authMiddleware` | Bearer token | `200`: `{ message, revokedSessions }` | `401`, `503` | `ProfilePage` | Blocked until Blocker #1 fixed |
| `POST /api/v1/checkout` | Convert active reservation into `pending_payment` order | **Currently NONE (BUG!)**; `requireIdempotency()` | Header: `Idempotency-Key` (>=8 chars)<br>Body: `{ reservation_id }` (fallback `user_id`) | `201`: `{ success: true, data: { order: { ...order, items: [...] } } }` | `400` missing key/id, `403` wrong user, `404` resv not found, `409` duplicate/invalid state, `410` expired, `422` payload mismatch | `CheckoutPage` | **BLOCKER #4** (missing `authMiddleware` & `req.user.id` vs `user_id`) |
| `GET /api/v1/checkout/:orderId` | Fetch authoritative order status & line items | **Currently NONE (BUG!)** | Params: `orderId` (UUID) | `200`: `{ success: true, data: { order } }` | `403` wrong user (only works if `userId` populated), `404` not found | `CheckoutPage`, `PaymentPage`, `AccountOrderDetailPage` | **BLOCKER #4** (missing `authMiddleware` & `req.user.user_id`) |
| `POST /api/v1/checkout/orders/:orderId/cancel` | Cancel unpaid order & immediately release Redis/DB stock | **Currently NONE (BUG!)** | Params: `orderId` | `200`: `{ success: true, message, data: { order } }` | `403`, `404`, `409` not cancellable | `CheckoutPage`, `AccountOrderDetailPage` | **BLOCKER #4** |
| `POST /api/v1/payments/orders/:orderId/payment-intent` | Create/reuse payment intent for unpaid order | **Currently NONE (BUG!)** | Params: `orderId` | `201`: `{ success: true, data: { payment_intent: { payment_intent_id, client_secret, amount, currency, status, order_id } } }` | `400`, `403`, `404`, `409` invalid status, `410` expired | `PaymentPage` | **BLOCKER #4** + **BLOCKER #6** (sandbox payment completion) |
| *(MISSING)* `POST /api/v1/flash-sales/:id/items/:itemId/reserve` | Atomically reserve flash-sale stock for 300s (`InventoryReservationService.reserve`) | Should require `authMiddleware` + `flashSalePurchaseRateLimiter` | Params: `id`, `itemId`; Body: `{ quantity }` | Should return `{ success: true, data: { reservation } }` | `409` SOLD_OUT / limit, `429` rate limited | `FlashSaleDetailPage` / `CartPage` | **BLOCKER #3 (Route missing)** |
| *(MISSING)* `GET /api/auth/me` | Restore user profile + non-authoritative UI role hint | `authMiddleware` | Bearer token | `{ user: { id, full_name, email, account_status, is_admin } }` | `401`, `403` | App session bootstrap, `ProfilePage` | **GAP #7** |
| *(MISSING)* `GET /api/v1/orders` | List authenticated customer's order history | `authMiddleware` | Query: `page`, `limit`, `status` | `{ success: true, data: { orders, pagination } }` | `401` | `AccountOrdersPage` | **GAP #8** |

### Group 3: Admin-Only Endpoints

| Method & Route | Purpose | Auth / Authz | Request Params / Body | Success Response | Known Errors | Consumer Page | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `POST /api/v1/products` | Create catalog product | `authMiddleware` + `authorizeAdmin` (`*@admin.flashcart.com` or `admin@flashcart.com`) | Body: `{ category_id, sku, name, description, price, currency, status }` (`status`: `draft`/`active`/`archived`) | `201`: `{ success: true, message, data: { product } }` | `400`, `401`, `403`, `409` duplicate SKU | `AdminProductsPage` | Ready (once login JWT fixed) |
| `PATCH /api/v1/products/:productId` | Update product fields / status | `authMiddleware` + `authorizeAdmin` | Params: `productId`; Body: partial of allowed fields | `200`: `{ success: true, message, data: { product } }` | `400`, `401`, `403`, `404`, `409` | `AdminProductsPage` | Ready |
| `DELETE /api/v1/products/:productId` | Delete product | `authMiddleware` + `authorizeAdmin` | Params: `productId` | `200`: `{ success: true, message, data: { product } }` | `400`, `401`, `403`, `404` | `AdminProductsPage` | Ready |
| `POST /api/v1/admin/flash-sales` | Create flash sale campaign (optionally with items) | `adminAuthMiddleware` + `authorizeAdmin` | Body: `{ title, description?, start_time, end_time, status?: 'scheduled'|'active', items?: [...] }` | `201`: `{ success: true, message, data: { flash_sale } }` | `400`, `401`, `403`, `409`/`422` | `AdminFlashSalesPage` | Ready |
| `POST /api/v1/admin/flash-sales/:id/items` | Enroll product item into campaign | `adminAuthMiddleware` + `authorizeAdmin` | Params: `id`; Body: `{ product_id, flash_price, allocated_quantity, max_per_user?, status? }` | `201`: `{ success: true, message, data: { item } }` | `400`, `401`, `403`, `404`, `409`, `422` | `AdminFlashSaleDetailPage` | Ready |
| `GET /api/v1/admin/flash-sales/:id` | Retrieve admin flash sale detail + items | `adminAuthMiddleware` + `authorizeAdmin` | Params: `id` | `200`: `{ success: true, data: { flash_sale } }` | `400`, `401`, `403`, `404` | `AdminFlashSaleDetailPage` | Ready |
| `PATCH /api/v1/admin/flash-sales/:id/status` | FSM status transition (`active`, `paused`, `ended`, `cancelled`) | `adminAuthMiddleware` + `authorizeAdmin` | Params: `id`; Body: `{ status }` | `200`: `{ success: true, message, data: { flash_sale } }` | `400`, `401`, `403`, `404`, `409` invalid transition | `AdminFlashSaleDetailPage` | Ready |
| `GET /api/auth/get-all-users` *(BUGGY/UNPROTECTED)* | Returns raw `SELECT * FROM users` | **NONE (BUG!)** | None | `200`: `{ users }` | `500` (`relation "users" does not exist`) | **DO NOT EXPOSE** until fixed/protected or removed | **SECURITY BUG #5** |
| *(MISSING)* `GET /api/v1/admin/products` | List all products including `draft` and `archived` | `authMiddleware` + `authorizeAdmin` | Query: `page`, `limit`, `search`, `status` | `{ success: true, data, pagination }` | `401`, `403` | `AdminProductsPage` | **GAP #9** |
| *(MISSING)* `GET /api/v1/admin/flash-sales` | List all campaigns across all statuses incl. `cancelled` | `adminAuthMiddleware` + `authorizeAdmin` | Query: `page`, `limit`, `status` | `{ success: true, data }` | `401`, `403` | `AdminFlashSalesPage` | **GAP #9** |
| *(MISSING)* `GET /api/v1/admin/orders` & `/overview` | Real order listing & operational summary for Admin UI | `authMiddleware` + `authorizeAdmin` | Query: `page`, `limit`, `status` | `{ success: true, data }` | `401`, `403` | `AdminDashboardPage`, `AdminOrdersPage` | **GAP #9** |

### Group 4: Internal, Webhook, Ops & Infrastructure Endpoints (DO NOT Expose as Ordinary Browser UI)

| Method & Route | Purpose | Classification | Notes |
| :--- | :--- | :--- | :--- |
| `POST /api/v1/payments/webhook` | Server-to-server payment provider webhook (`express.raw` + HMAC `x-webhook-signature`) | Payment Webhook | Browser MUST NEVER call or hold `PAYMENT_WEBHOOK_SECRET`. |
| `GET /health/live` | Liveness probe (`{ status: "alive", uptime_seconds }`) | Operational Health | Safe for container probes; optional read-only status indicator in Admin system view if desired. |
| `GET /health/ready` | Readiness probe checking PostgreSQL + Redis connectivity | Operational Health | Load balancer probe. |
| `GET /metrics` | Prometheus text exposition format (`prom-client`) | Operational Metrics | Internal monitoring scraper endpoint; not for customer browser UI. |
| `GET /admin`, `/admin/redis`, `/admin/workers`, `/admin/postgres` | Legacy SSR HTML inspection pages | Internal Ops **(Currently unprotected!)** | Should be gated behind auth+admin or disabled in prod; not part of the React customer/admin SPA. |

---

## 3. Identified Backend Blockers & Smallest Safe Fix Proposals (Awaiting Approval)

Per Section 3 (*Backend Must Remain Stable*), **no backend files have been modified**. Below are the exact blockers discovered during Step 45 and the smallest safe proposals:

1. **BLOCKER #1 — `loginUser` omits `session_id` from `accessToken` (`server/src/controllers/users/auth.controller.js`)**:
   - `loginUser` signs `accessToken` at lines 90–98 before creating `session` at lines 123–148. `authMiddleware` rejects any JWT missing `decoded.session_id`.
   - **Smallest Safe Fix**: Sign `accessToken` *after* creating `session` in `loginUser`, using `{ user_id, session_id: session.id, email, full_name }` (matching `refreshTokenController`).
2. **BLOCKER #2 — `cors()` is installed in `server/package.json` but not mounted in `server/src/app.js`**:
   - Browser `withCredentials: true` cookie requests (`refreshToken`) fail cross-origin without `Access-Control-Allow-Origin: <explicit origin>` + `Access-Control-Allow-Credentials: true`.
   - **Smallest Safe Fix**: Mount `cors({ origin: config.CORS_ORIGIN || "http://localhost:5173", credentials: true })` cleanly in `app.js` (keeping non-browser/test clients working).
3. **BLOCKER #3 — No HTTP Route Exposes `InventoryReservationService.reserve`**:
   - Flash-sale purchases require a `reservation_id` to call `POST /api/v1/checkout`, and `flashSalePurchaseRateLimiter` + `InventoryReservationService.reserve` are complete, but no Express route mounts them.
   - **Smallest Safe Fix**: Add `POST /api/v1/flash-sales/:id/items/:itemId/reserve` with `authMiddleware` + `flashSalePurchaseRateLimiter`, passing `{ userId: req.user.user_id, flashSaleItemId: req.params.itemId, quantity: req.body?.quantity ?? 1 }`.
4. **BLOCKER #4 — `CheckoutController` & `PaymentController` lack `authMiddleware` and read `req.user?.id` instead of `req.user?.user_id`**:
   - `authMiddleware` sets `req.user.user_id`, whereas `CheckoutController`, `PaymentController`, and `idempotency.middleware.js` read `req.user?.id || req.body?.user_id`. Meanwhile routes have no `authMiddleware`, leaving `GET /:orderId` open when `req.user?.id` is `undefined`.
   - **Smallest Safe Fix**: Support `req.user?.user_id || req.user?.id`, mount `authMiddleware` on checkout routes and `POST /payments/orders/:orderId/payment-intent` (or keep optional backward compat only for tests? Better: inspect existing tests so existing tests keep passing cleanly!).
5. **SECURITY BUG #5 — Unprotected `/api/auth/get-all-users` & SSR `/admin/*`**:
   - `GET /api/auth/get-all-users` is public and crashes on `SELECT * FROM users` (`users.users`). `/admin/*` SSR routes have no auth guard.
   - **Smallest Safe Fix**: Protect `/get-all-users` with `authMiddleware` + `authorizeAdmin` (projecting safe non-secret columns from `users.users`) and gate `/admin/*` SSR pages behind `adminAuthMiddleware` + `authorizeAdmin`.
6. **BLOCKER #6 — Sandbox Payment Execution Flow (`MockPaymentGatewayAdapter`)**:
   - In non-Stripe/Razorpay local mock mode, there is no real external checkout page URL, and browser clients **must not** possess `PAYMENT_WEBHOOK_SECRET` or call `/api/v1/payments/webhook`.
   - **Smallest Safe Fix**: When sandbox mock adapter is active, add a strictly authenticated mock payment confirmation route (e.g., `POST /api/v1/payments/sandbox/complete` guarded by `authMiddleware` + ownership check + `MockPaymentGatewayAdapter` guard) that triggers server-side settlement (`handlePaymentSuccess` / `handlePaymentFailure`), OR inspect how user wants mock payment triggered so UI never fakes payment state client-side.
7. **FUNCTIONAL GAPS (#7–#10 — Supporting Required Customer & Admin Screens Without Fake Data)**:
   - `GET /api/auth/me`: returns `{ user: { id, full_name, email, account_status, is_admin } }` for session restoration & profile page (`auth.controller` / `refreshTokenController` can also include `is_admin` / `user`).
   - `GET /api/v1/orders`: returns authenticated customer's paginated orders + items for Order History page.
   - `GET /api/v1/admin/products` (including `draft`/`archived`), `GET /api/v1/admin/flash-sales` (including `cancelled`), `GET /api/v1/admin/orders`, and `GET /api/v1/admin/overview` (real SQL counts & totals for Admin Dashboard).
   - **Unsupported Features (Will NOT Fabricate)**: Shipping addresses (`orders` table has no address fields), direct catalog-cart multi-item checkout (`OrderService.createOrderFromReservation` creates an order strictly from a single `reservation_id` of a flash-sale item), product image upload/management endpoints (read-only `product_images` returned on `GET /products`). Frontend will clearly label client cart as a saved wishlist/bag for catalog items while flash-sale reservations check out directly via backend contracts, unless catalog checkout is requested separately.

---

## 4. Production Deployment, Environment Variables & CORS Specification (Step 61)

### 4.1 Environment Variables

**Frontend (`client/.env` / `client/.env.example`) — Public Build-Time Only (`VITE_*`)**:
- `VITE_API_BASE_URL`: Leave empty when served from the same origin (reverse proxy forwarding `/api/*` to Express) or using Vite's dev proxy; set to the explicit HTTPS API origin (e.g., `https://api.flashcart.com`) for decoupled SPA hosting.
- `VITE_DEV_PROXY_TARGET`: Local Vite dev proxy target (`http://localhost:3001`), used strictly by `vite.config.js` in dev.
- *Never* place `JWT_SECRET`, `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, `POSTGRES_URL`, or `REDIS_URL` in `client/.env*`.

**Backend (`server/.env` / `server/.env.example`) — Mandatory for Production (`NODE_ENV=production`)**:
- `PORT`, `POSTGRES_URL`, `REDIS_URL`, `JWT_SECRET`, `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`, and `CORS_ORIGIN` (comma-separated exact origins, e.g. `https://shop.flashcart.com`).

### 4.2 CORS & Cookie Topology
- Refresh tokens use `HttpOnly`, `SameSite=Lax`, `path=/api/auth`, `secure: NODE_ENV === "production"`.
- **Same-Origin Recommended Deployment** (Nginx / Cloud Load Balancer routing `/api/*` -> Node API and `/*` -> `client/dist`): cookies flow on the exact same site/origin with zero cross-origin friction.
- **Cross-Origin SPA Deployment** (e.g. `app.domain` calling `api.domain`): set `CORS_ORIGIN` on the backend (`credentials: true`), deploy both on HTTPS, and note that cross-site subdomain deployments may require matching parent domains or `SameSite=None; Secure` if origins differ across eTLD+1 sites.

### 4.3 Build & Startup Commands
1. **Backend Database Migrations & API + Worker**:
   ```bash
   cd server
   npm ci
   npm run migrate
   npm start
   ```
2. **Frontend Production Build**:
   ```bash
   cd client
   npm ci
   npm run build    # outputs optimized static bundle to client/dist/
   npm run preview  # local preview of production dist/
   ```
3. **Local Full-Stack Dev Mode**:
   - Terminal 1 (`server`): `npm run dev` (listens on `:3001`)
   - Terminal 2 (`client`): `npm run dev` (listens on `:5173`, proxying `/api` & `/health` to `:3001`)

### 4.4 Known Limitations & Final Audit Boundary (Updated Step 72)
- **Payment Gateway Status (`Step 70–72`)**: Razorpay Standard Checkout (**Test Mode Only**, `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_MODE=test`) is wired via `POST /orders/:orderId/payment-intent`, `POST /orders/:orderId/verify`, and `POST /api/v1/payments/webhook` while keeping `MockPaymentGatewayAdapter` (`PAYMENT_PROVIDER=mock`) for offline CI; live-money transactions (`rzp_live_*`) remain blocked by `env.js` and `NOT VERIFIED`.
- **Standard Catalog Checkout**: Backend supports checkout exclusively via flash-sale `reservation_id`. Catalog items added to `/cart` (`Saved Only`) verify live price/status and display explicit `Catalog Checkout Unavailable` messaging without implying purchase support.
- **Shipping Addresses**: Customer shipping address persistence is not implemented in this storefront.
- **Password Reset & Google OIDC (`Steps 74–76`)**: Implemented via `POST /api/auth/password/{forgot,verify-otp,reset}`, `GET /api/auth/google`, `GET /api/auth/google/callback`, and `POST /api/auth/google/link/start` (`ForgotPasswordPage`, `GoogleCallbackPage`, `LoginPage`, and `ProfilePage`). Live Google Cloud consent-screen login requires operator-configured `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL` in `server/.env`.
- **Product Image Uploads & Flash-Sale Item Images**: `product_images` supports read-only display on catalog endpoints; there is no admin image upload API, and `GET /api/v1/flash-sales/:id` item entries render clean initials/SKU fallbacks.
- **Full Audit Matrix**: See [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md) for all verified API flows and remaining findings (including `PaymentPage.jsx` post-cancel `Order Items` cache refresh).

