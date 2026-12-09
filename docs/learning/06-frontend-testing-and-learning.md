# FlashCart Frontend Engineering Log, Challenges & Interview Prep (`06`)

> Companion engineering log for **Phases H–M (Steps 45–61)** capturing architectural trade-offs, backend integration discoveries, security decisions, and interview questions.

---

## Step 45 — Complete Backend Audit & Frontend Architecture Planning

### What Was Audited
- Inspected the entire `server/src/` tree (`app.js`, `routes/*`, `controllers/*`, `validators/*`, `middlewares/*`, `services/*`, `repositories/*`, `adapters/*`, `configs/env.js`, `schema/products/product.schema.sql`).
- Confirmed `client/` is completely empty and root `package.json` holds only `bcrypt`.
- Verified live backend readiness locally (`GET /health/ready`, `GET /health/live`, `GET /api/v1/flash-sales` returned `200 OK` on port `3001`).
- Executed baseline test verification:
  - `cd server && npm run test:unit` -> exit code `0`, **37/37 tests passed across 10 suites** (`2412.84ms`).
  - `cd server && node --test tests/integration/e2e-lifecycle.test.js` -> exit code `0`, **4/4 E2E tests passed** (`28707.43ms`).
- Audited backend test coverage gaps in `server/tests/integration/`:
  - No integration test authenticates through `POST /api/auth/login` and passes the issued `accessToken` to `authMiddleware` (which explains why `loginUser` missing `session_id` was undetected).
  - Existing checkout tests (`idempotent-checkout.test.js`, `e2e-lifecycle.test.js`) bypass `authMiddleware` using `body.user_id` and call `InventoryReservationService.reserve` directly rather than HTTP.
  - Existing flash-sale admin tests use `x-admin-key` rather than admin JWT (`*@admin.flashcart.com`), and there are no HTTP integration tests covering `POST/PATCH/DELETE /api/v1/products` or auth register/verify/refresh/logout flows.

---

## Step 46 — Minimal Backend Integration Fixes & Contract Verification

### Fixes & Endpoints Implemented
- Extracted [admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js) (`isAdminEmail`, `adminAuthMiddleware`, `authorizeAdmin`) to eliminate circular imports between `app.js` and routers.
- Fixed [auth.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/auth.controller.js): imported missing `config`, moved `accessToken` signing after `auth.sessions` insertion so `session_id` is included, returned `user` (with `is_admin` UI hint) on login & refresh, added `GET /api/auth/me`, and fixed `getAllUsers` to project non-secret columns from `users.users` behind `authMiddleware + authorizeAdmin`.
- Mounted explicit `cors({ origin, credentials: true })` in [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js) configured via `CORS_ORIGIN` in [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js) & [server/.env.example](file:///Users/manvendrasingh/Desktop/FlashCart/server/.env.example).
- Secured `/api/v1/checkout/*`, `/api/v1/payments/orders/:orderId/payment-intent`, and `/admin/*` behind auth/admin middlewares, unified `req.user.user_id` extraction (`idempotency.middleware.js`, `CheckoutController`, `PaymentController`), and added `POST /api/v1/payments/orders/:orderId/sandbox-complete` (disabled in production) for realistic mock gateway testing without exposing `PAYMENT_WEBHOOK_SECRET`.
- Added public `GET /api/v1/categories`, customer `GET /api/v1/orders`, `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` (`flashSalePurchaseRateLimiter`), and admin `GET /api/v1/admin/{overview,products,flash-sales,orders}`.

### Pitfall Discovered During Step 46
- **`productRepository.getProducts({ status = "active" })` Default Parameter**: Omitting `status` (`undefined`) silently fell back to `"active"`, hiding `draft` and `archived` items in admin queries until `status: null` was passed explicitly.
- **`payment_refunds` Table Naming**: Verified schema defines `payment_refunds` (not `refunds`) when writing order/admin SQL joins.

---

## Step 47 — Frontend Scaffolding, Env Hygiene & Editorial Design System

- Configured `client/` using native ESM React + Vite + Tailwind CSS v4 (`@tailwindcss/vite`) matching `server/` conventions.
- Configured Vite `/api` and `/health` dev proxy (`VITE_DEV_PROXY_TARGET=http://localhost:3001`) alongside empty `VITE_API_BASE_URL` so `HttpOnly`, `SameSite=Lax` `refreshToken` cookies work seamlessly in local development without loosening cookie flags, while supporting decoupled origins via `VITE_API_BASE_URL` + CORS in production.
- Built flat editorial primitives (`Button`, `Input`, `Select`, `Badge`, `Card`, `Table`, `AlertBanner`, `EmptyState`, `Skeleton`) enforcing `tabular-nums`, `1px solid #E5E5E3` borders, `#FFFFFF`/`#F8F8F7` surfaces, and `prefers-reduced-motion` compliance.

---

## Step 48 — Centralized API Client, Error Normalization & Single-Flight Refresh

- Implemented [errors.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/errors.js) normalizing both backend error contracts (`{ success: false, error: { code, message } }` on `/api/v1/*` and `{ message, accountStatus }` on `/api/auth/*`), `429 Retry-After` headers, network failures, and `AbortController` cancellations into typed `ApiError` instances.
- Implemented [client.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/api/client.js) keeping the access JWT strictly in closure memory (never `localStorage`) and sharing one `refreshPromise` across concurrent `401` failures so single-use refresh-token rotation never triggers reuse revocation.
- Created feature modules (`auth.api.js`, `products.api.js`, `flashSales.api.js`, `checkout.api.js`, `payments.api.js`, `admin.api.js`) strictly matching verified backend routes and `Idempotency-Key` headers.

---

## Step 49 — Authentication Context, Email OTP Flow & Route Guards

- Implemented `AuthProvider` ([auth.context.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/state/auth.context.jsx)) with single-flight `HttpOnly` refresh-cookie session restoration on app mount (`bootstrapStartedRef` protecting React 19 `StrictMode` double-mount against single-use refresh-token reuse), reactive `onSessionExpired` cleanup, and full cache clearing on logout / logout-all.
- Implemented `RegisterPage`, `VerifyEmailPage` (with 30s resend cooldown + `429 Retry-After` handling), `LoginPage` (surfacing `403` unverified-account quick redirect to `/verify-email`), `ProfilePage`, and explicit `403 ForbiddenPage` via `AdminRoute` (`ProtectedRoute` / `GuestOnlyRoute`).
- Verified client UTF-8 byte password limit (`<= 72 bytes`) matching PostgreSQL/bcrypt backend validation rules.

---

## Step 50 — Product Discovery, Catalog Filtering & Product Details

- Implemented `StorefrontLayout` with responsive mobile navigation drawer and header quick-search routing straight to `/products?search=...`.
- Implemented `ProductsPage` backed by `GET /api/v1/products` and `GET /api/v1/categories`:
  - Syncs `search`, `categoryId`, `minPrice`, `maxPrice`, `sortBy`, and `page` with `URLSearchParams` so filters persist across reloads and browser navigation.
  - Passes React Query's `AbortSignal` into Axios to cancel superseded in-flight searches while debouncing typing (`300ms`).
  - Validates `minPrice` / `maxPrice` bounds client-side (`validatePriceRange`) matching backend `product.validator.js` before issuing requests.
- Implemented `ProductImage` with neutral `#F1F1EF` SKU/initials fallback when `images` is empty or fails to load, and built multi-image gallery switching on `ProductDetailPage`.

---

## Step 51 — Flash-Sale Experience & Server-Authoritative Countdowns

- Implemented `FlashSalesPage` and `FlashSaleDetailPage` consuming `GET /api/v1/flash-sales` and `GET /api/v1/flash-sales/:id`.
- Enforced server authority in `getFlashSaleCountdownMeta` and `isFlashSaleItemAvailable`: client clocks are used exclusively to display `MM:SS`/`HH:MM:SS` countdowns (`useCountdown`) and trigger a backend `refetch()` when a boundary passes — never claiming a `scheduled` or `paused` drop is active locally.
- Rendered backend-computed `discount_percentage`, `remaining_quantity`, `allocated_quantity`, and `max_per_user` limits without fabricating unavailable inventory counts.

---

## Step 52 — Shopping Cart & Live Server Eligibility Checks

- Implemented [cart.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/cart.js) and [cart.context.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/state/cart.context.jsx) persisting non-sensitive bag items in `localStorage` (`flashcart:cart:v1`), enforcing `max_per_user` bounds on flash-sale items, and separating saved catalog items from flash-sale items eligible for atomic reservation checkout.
- Implemented [CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx) verifying live campaign status, remaining allocation, and unit prices directly against `GET /api/v1/flash-sales/:id` and `GET /api/v1/products/:id` before enabling **"Checkout Drop"**.
- Kept inventory mutations strictly server-side — adding/updating items in the browser bag never claims durable stock until Step 53 triggers `POST /api/v1/flash-sales/:saleId/items/:itemId/reserve`.

---

## Step 53 — Checkout, Atomic Inventory Reservation & Idempotent Order Creation

- Implemented [CheckoutPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/CheckoutPage.jsx) orchestrating the two-step server checkout contract (`POST /api/v1/flash-sales/:saleId/items/:itemId/reserve` -> `POST /api/v1/checkout`).
- Paired each server-issued `reservation_id` with a single `Idempotency-Key` persisted in `sessionStorage` (`flashcart:checkout-hold:v1`) alongside a `submitLockRef` duplicate-submission lock so rapid clicks never issue duplicate reservations, and network retries replay the exact `Idempotency-Key`.
- Built [ReservationTimer.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ReservationTimer.jsx) driven strictly by backend `expires_at` (300s default lease) and wired explicit order cancellation (`POST /api/v1/checkout/orders/:orderId/cancel`) to restore stock immediately.

---

## Step 54 — Authoritative Payment Settlement & Failure Matrix

- Implemented [payment.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/payment.js) and [PaymentPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/PaymentPage.jsx) where **order finality comes strictly from `GET /api/v1/checkout/:orderId`**.
- Query params like `?redirect_status=succeeded` only transition the UI into `awaiting_confirmation` (`2000ms` server polling) — never declaring success locally.
- Distinct UI recovery states cover `paid`, `cancelled` (manual or gateway payment failure), `expired`, and `refunded` (automated late-payment refund when capture arrives after reservation expiration).

---

## Step 55 — Customer Account, Order History & Order Details

- Implemented `AccountLayout` sub-navigation (`/account`, `/account/orders`, `/account/orders/:orderId`), updating `ProfilePage` with recent order summaries and an inline confirmation gate before revoking all device sessions (`POST /api/auth/logout-all`).
- Implemented `OrdersHistoryPage` consuming `GET /api/v1/orders` with URL-synced status filter tabs (`pending_payment`, `paid`, `cancelled`, `expired`, `refunded`) and pagination.
- Implemented `OrderDetailPage` consuming `GET /api/v1/checkout/:orderId` with live reservation timers, inline-confirmed order cancellation, and payment resume links.

---

## Step 56 — Admin Product & Flash-Sale Management

- Implemented separate [AdminLayout.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/layout/AdminLayout.jsx) that verifies server authorization against `GET /api/v1/admin/overview` (rendering `ForbiddenPage` on `403`), rather than trusting client-only nav flags.
- Built [AdminProductsPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminProductsPage.jsx) using `buildProductPayload` to strip extraneous client properties so strict `rejectUnknownFields` validation on `POST`/`PATCH /api/v1/products` passes cleanly, with inline confirmation before `DELETE`.
- Built [AdminFlashSalesPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminFlashSalesPage.jsx) and [AdminFlashSaleDetailPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminFlashSaleDetailPage.jsx) mirroring exact backend FSM transitions (`scheduled -> active/cancelled`, `active -> paused/ended/cancelled`, `paused -> active/ended/cancelled`) and item enrollment constraints (`flash_price < regular_price`, `max_per_user <= allocated_quantity`).

---

## Step 57 — Admin Overview, Order Audit & Code-Splitting

- Built [AdminDashboardPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminDashboardPage.jsx) and [AdminOrdersPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/admin/AdminOrdersPage.jsx) driven strictly by real PostgreSQL counts/sums (`GET /api/v1/admin/overview` and `GET /api/v1/admin/orders`), with expandable audit drawers showing reservation IDs, payment intent IDs, refund IDs, and line-item totals.
- Verified backend `403` authorization inside both pages + `AdminLayout`, and introduced `React.lazy` + `Suspense` splitting in `App.jsx` so admin bundles stay separate from the public storefront chunk.

---

## Step 58 — Full-Stack Integration Testing Discovery

- Exercised the actual frontend `client/src/api/*` modules and domain helpers directly against an ephemeral Express + PostgreSQL + Redis instance in [fullstack-client-api.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/tests/integration/fullstack-client-api.test.js).
- **Real Bug Caught & Fixed**: `api/client.js` previously passed `null` as the body to `client.post("/api/auth/refresh-token", null, ...)`. With default `Content-Type: application/json`, Axios serialized `"null"` and Express 5's strict `express.json()` threw `400 Bad Request` (`Unexpected token 'n', "null" is not valid JSON`) before reaching `refreshMiddleware`. Passing `undefined` resolved silent refresh cleanly.

---

## Step 59 — Responsive & Accessibility Hardening

- Verified single-column mobile (`375px`), 2-column tablet (`768px`), and 4-column desktop (`1280px`) grids plus horizontal-scroll wrappers on all Admin & Customer tables.
- Added `"Skip to main content"` links (`#main-content`) across `StorefrontLayout`, `AdminLayout`, and `AuthLayout`; converted `AccountLayout` to `<main>`; wired `aria-describedby` on `Input`/`Select`; added `htmlFor`/`id` bindings to Admin textareas; added `Escape`-key mobile drawer closing + `aria-expanded`; added global `:focus-visible` outlines and `motion-reduce:animate-none` on loading primitives.

---

## Step 60 — Performance & Security Audit

- **Bug Fixed in `ProductImage.jsx`**: Reset internal `failed` image error state on `src` prop change (`useEffect([src])`) and enabled `decoding="async"` so switching thumbnails on `ProductDetailPage` after a broken URL loads cleanly.
- **Route-Level Code Splitting (`App.jsx`)**: Split secondary auth, detail, bag, checkout, payment, account, and admin bundles using `React.lazy` + `Suspense` to minimize initial storefront payload.
- **Security Hygiene (`security-hygiene.test.js` + `dist/` audit)**: Confirmed zero `localStorage` tokens, zero `dangerouslySetInnerHTML`, zero `x-admin-key` / `x-webhook-signature`, and zero leaked server credentials in `client/.env.example`, `client/src/`, and compiled `client/dist/`.

---

### Step 61 — Initial Release Verification Matrix
- Verified initial React 19 SPA (`43/43` client checks, `vite build`, `37/37` backend unit tests, `frontend-readiness.test.js`, `fullstack-client-api.test.js`) before Phase N production hardening.

---

## Steps 71–72 — Final Frontend Verification & End-to-End Audit Update

- **Client Unit Suite Expansion ([cart.test.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/tests/cart.test.js))**: Expanded to **50 / 50 passing tests** covering query target deduplication, catalog-vs-flash checkout states, API fetch fallback errors, and 5-minute reservation hold expiry notices; Vite production build produces 30 code-split chunks (`390ms`).
- **Step 72 Live E2E Browser Walkthrough (`1280×800` & `375×812`)**: Verified live registration -> Redis OTP verification -> customer `403` admin block -> discovery & deduplicated cart (`4` requests / `0` canceled) -> `POST /reserve` + `POST /checkout` -> ticking `04:39 -> 03:35` hold -> Razorpay Test Mode order (`order_U7CexkWS77MYmz`, `checkout.razorpay.com/v1/checkout.js` modal) -> `POST /cancel` stock release -> `/account/orders` -> Admin KPIs/CRUD/audit -> mobile `0px` horizontal overflow. Complete results and remaining UI quirks logged in [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md).

---

## Step 76 — Forgot Password & Google Sign-In Frontend Integration

- **Authentication UI & Security Design**:
  - Kept existing registration, email OTP activation, login, and `HttpOnly` refresh-cookie restoration untouched (`AuthProvider` adds `completeOAuthLogin`, and `client.js` excludes `/api/auth/password/*` from 401 refresh retries).
  - `/forgot-password` ([ForgotPasswordPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/ForgotPasswordPage.jsx)) handles email entry, 6-digit OTP verification with a `60s` resend countdown, password-match + `<= 72` UTF-8 byte validation, invalid/expired grant recovery, and holds `resetToken` strictly in component state until cleared on submit.
  - `/auth/google/callback` ([GoogleCallbackPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/GoogleCallbackPage.jsx)) validates `oauthError` codes via `getOAuthErrorMessage()`, sanitizes relative redirects via `sanitizeAppRedirectPath()`, and calls `completeOAuthLogin()` exactly once per mount (`startedRef`).
  - [ProfilePage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/ProfilePage.jsx) adds the Sign-In Methods card (`has_password`, `linked_providers`, `"Connect Google Account"` via `POST /api/auth/google/link/start`, and `?googleLinked=1` / `?oauthError=` feedback).
- **Verification**: Client suite expanded to **56 / 56 passing tests** (`auth-flow.test.js`), clean `vite build` code-split output, full-stack `fullstack-client-api.test.js` (**4 / 4 passing**), and live browser verification on `http://localhost:5173` (`1280×800` and `375×812` zero overflow) covering Forgot Password -> invalid OTP rejection -> live Redis OTP -> reset -> old password `401` / new password `200`, Google callback error banners, Sign-In Methods card, and hard reload session persistence.

### Critical Backend Integration Bugs & Gaps Uncovered by Deep Code Reading
1. **Access JWT Claim Mismatch (`auth.controller.js` vs `access.middleware.js`)**:
   - `loginUser` signs `accessToken` *before* creating the `auth.sessions` row, omitting `session_id`.
   - `authMiddleware` explicitly rejects tokens without `decoded.session_id` (`401 Invalid access token`), even though `refreshTokenController` includes `session_id`.
   - *Lesson*: Never assume a login endpoint's JWT matches the auth middleware just because unit/integration tests hit refresh or mock auth — verify token claims end-to-end.
2. **Middleware Identity Field Mismatch (`req.user.user_id` vs `req.user.id`)**:
   - `authMiddleware` attaches `req.user = { user_id, session_id, email }`.
   - `CheckoutController`, `PaymentController`, and `requireIdempotency` read `req.user?.id || req.body?.user_id` and lack `authMiddleware` on their routes.
3. **Missing HTTP Bridge to Redis/DB Reservation Engine**:
   - `InventoryReservationService.reserve` + `flashSalePurchaseRateLimiter` exist and are stress-tested (572 req/s, 0 oversell), yet no HTTP `POST` route exposes them to browsers.
4. **CORS & Auth Cookie Interaction**:
   - `cors` is listed in `server/package.json` but unmounted in `app.js`. Additionally, `refreshToken` cookie has `path: "/api/auth"`, `httpOnly: true`, `sameSite: "lax"`. In dev, pairing explicit CORS (`credentials: true`) or a Vite same-origin `/api` proxy guarantees cookie delivery cleanly.
5. **Security Exposure on `/api/auth/get-all-users` & `/admin/*`**:
   - Both route groups lack authentication middleware and must be locked down.

### Senior Frontend Interview Q&A (Step 45)
1. **Q: Why keep `accessToken` in memory rather than `localStorage`, while relying on an `HttpOnly` cookie for `refreshToken`?**
   - **A**: Any JavaScript running in the origin (including third-party scripts or an XSS payload) can read `localStorage`. Keeping the short-lived (`10m`) access JWT strictly in JS memory prevents persistent token theft, while storing the `refreshToken` in an `HttpOnly`, `SameSite=Lax` cookie scoped to `path=/api/auth` prevents JS access entirely and lets the browser silently restore the session on page reload via `POST /api/auth/refresh-token`.
2. **Q: Suppose 4 parallel API calls fail with `401` simultaneously when an access token expires, and the backend rotates single-use refresh tokens with reuse detection (`auth.controller.js`). What happens if the frontend naively retries `POST /api/auth/refresh-token` 4 times?**
   - **A**: Request 1 rotates `T1 -> T2` (`T1` becomes `status = 'used'`). Requests 2–4 replay `T1`, triggering the backend's refresh-token reuse detector (`revoke_reason = 'refresh_token_reuse'`), which immediately revokes the entire user session and logs the user out! This is why a **single-flight refresh promise lock** in the Axios interceptor is mandatory in Step 48.
3. **Q: Why must the browser never mark an order `paid` from a client-side callback or call `/api/v1/payments/webhook`?**
   - **A**: Client code is completely untrusted and cannot hold `PAYMENT_WEBHOOK_SECRET` (Vite embeds `VITE_*` variables into public bundles). Payment finality happens exclusively server-to-server via HMAC-verified webhooks + PostgreSQL transactions + outbox events (`Step 32–36`). The browser only initiates `payment-intent`, executes the provider step, and polls `GET /api/v1/checkout/:orderId` for authoritative `paid` / `pending_payment` / `cancelled` / `refunded` status.
