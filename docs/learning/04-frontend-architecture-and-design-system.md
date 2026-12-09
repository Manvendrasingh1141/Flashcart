# FlashCart Frontend Architecture & Design System (`04`)

> **Phase H Deliverable (Step 45)** — Technology stack, workspace architecture, authentication & state strategy, and strict light-themed editorial visual design specification.

---

## 1. Existing Frontend State & Stack Proposal

- **Current `client/` directory status**: Empty (`0` files). No `package.json`, build tool, or CSS framework existed prior to Step 45.
- **Root `package.json`**: Contains only `"bcrypt": "^6.0.0"`. Backend (`server/package.json`) uses **ESM JavaScript** (`"type": "module"`), `npm`, and `package-lock.json`.

### Proposed Frontend Stack (Requires Approval Before Installation in Step 47)

| Concern | Choice | Rationale |
| :--- | :--- | :--- |
| **UI Library** | `react` + `react-dom` (v18/v19) | Industry standard, clean declarative composition for stateful countdowns, reservation locks, and admin forms. |
| **Build Tool** | `vite` + `@vitejs/plugin-react` | Fast HMR, native ESM alignment with `server/`, clean `VITE_*` public env boundary, optional `/api` dev proxy. |
| **Language** | **JavaScript (ESM / JSX)** | Explicitly aligns with `server/` codebase conventions. |
| **Routing** | `react-router-dom` | Nested layouts for Storefront, Checkout, Customer Account (`/account/*`), and Admin (`/admin/*`) with route guards. |
| **HTTP Client** | `axios` | Clean request/response interceptors for `Authorization: Bearer`, `withCredentials: true` HttpOnly refresh cookie, request cancellation (`AbortController`), and single-flight 401 refresh queuing. |
| **Styling** | `tailwindcss` (v3 or v4 Vite plugin) | Utility-first consistency for strict spacing, thin borders, light surfaces, typography hierarchy, and zero bloat. |
| **Icons (Minimal)** | `lucide-react` | Crisp, thin-stroke functional icons only where strictly purposeful (cart, search, alert, clock, shield) — no decorative emojis or icon clutter. |
| **Server State / Caching** | Custom hooks (`useAsyncQuery`) or `@tanstack/react-query` | Either lightweight domain hooks or React Query (`@tanstack/react-query`) for cache invalidation, focus refetch on authoritative order/payment state, and deduplication. Prefer `@tanstack/react-query` if approved, else clean modular hooks with zero bloat. |

---

## 2. Target Directory Architecture (`client/`)

```text
client/
├── .env.example                  # VITE_API_BASE_URL, optional VITE_DEV_PROXY_TARGET (NO secrets!)
├── index.html                    # Clean typography imports (Inter / Plus Jakarta Sans)
├── package.json                  # React, Vite, Router, Axios, Tailwind
├── vite.config.js                # Optional dev proxy + build settings
└── src/
    ├── main.jsx                  # App entry point + providers
    ├── App.jsx                   # Router configuration & route guards
    ├── index.css                 # Tailwind base + CSS custom tokens
    ├── api/
    │   ├── client.js             # Configured Axios instance + single-flight refresh + error normalizer
    │   ├── auth.api.js           # register, login, verifyEmail, resendOtp, refresh, logout, logoutAll, me
    │   ├── products.api.js       # list, getById, getBySku, create, update, delete, adminList
    │   ├── flashSales.api.js     # listPublic, getPublicById, reserve, adminCreate, enrollItem, getAdminById, updateStatus
    │   ├── checkout.api.js       # createOrder (with Idempotency-Key), getOrder, cancelOrder, listMyOrders
    │   ├── payments.api.js       # createPaymentIntent, sandboxConfirm (dev adapter only if approved)
    │   └── admin.api.js          # listOrders, overview metrics (real backend data only)
    ├── state/
    │   ├── auth.context.jsx      # In-memory accessToken, current user, session restore via refresh cookie
    │   └── cart.context.jsx      # Client cart for catalog browsing + active server reservation tracker
    ├── hooks/
    │   ├── useCountdown.js       # Drift-resistant server-clock countdown for reservations & flash sales
    │   └── useDebouncedValue.js  # Search input debouncing
    ├── components/
    │   ├── layout/               # StorefrontLayout, AdminLayout, TopNav, Footer, Breadcrumbs
    │   ├── ui/                   # Button, Input, Select, Badge, Card, Table, Modal, EmptyState, AlertBanner, Skeleton
    │   └── domain/               # ProductCard, FlashSaleBanner, ReservationTimer, OrderStatusBadge, PriceDisplay
    ├── pages/
    │   ├── public/               # HomePage, ProductsPage, ProductDetailPage, FlashSalesPage, FlashSaleDetailPage, CartPage
    │   ├── auth/                 # LoginPage, RegisterPage, VerifyEmailPage
    │   ├── customer/             # CheckoutPage, PaymentPage, AccountOrdersPage, AccountOrderDetailPage, ProfilePage
    │   └── admin/                # AdminDashboardPage, AdminProductsPage, AdminFlashSalesPage, AdminFlashSaleDetailPage, AdminOrdersPage
    └── utils/
        ├── format.js             # Currency (INR default from backend `currency`), date/time, percent formatting
        └── errors.js             # Error code -> actionable user recovery message mapping
```

---

## 3. Visual Design System — Strict Light Editorial Spec

Designed to feel like a restrained, commercial retail storefront (inspired by clean editorial hardware/apparel storefronts) — **strictly light-themed, high-contrast, calm, and legible under time-sensitive flash sales**.

### Color Tokens

| Role | Token | Hex | Usage |
| :--- | :--- | :--- | :--- |
| **Primary Background** | `--bg-canvas` | `#FFFFFF` | Page background, main viewport |
| **Secondary Surface** | `--bg-subtle` | `#F8F8F7` | Cards, panels, sticky order summaries, subtle table headers |
| **Muted Surface** | `--bg-muted` | `#F1F1EF` | Neutral image fallback frames, skeleton loaders, subtle pills |
| **Primary Text** | `--text-primary` | `#171717` | Headings, prices, product names, primary labels |
| **Secondary Text** | `--text-secondary` | `#525252` | Descriptions, metadata, table sub-labels |
| **Muted Text** | `--text-muted` | `#737373` | Captions, timestamps, helper text |
| **Border** | `--border-subtle` | `#E5E5E3` | Hairline 1px borders (`1px solid`), dividers, inputs |
| **Strong Border** | `--border-strong` | `#D4D4D0` | Hover states, focused inputs |
| **Brand Accent (Single)** | `--accent` | `#C2410C` | Restrained Burnt Terracotta (`#C2410C` / hover `#9A3412`) for primary CTAs ("Reserve Now", "Complete Order") and live flash-sale badge only |
| **Primary Dark CTA** | `--cta-ink` | `#171717` | Solid charcoal buttons for standard commerce actions (Add to Cart, Sign In) |
| **Semantic Success** | `--status-success` | `#15803D` / `#F0FDF4` | `paid`, `active`, verified status |
| **Semantic Warning** | `--status-warning` | `#B45309` / `#FFFBEB` | `pending_payment`, `paused`, reservation countdown < 60s |
| **Semantic Danger** | `--status-danger` | `#B91C1C` / `#FEF2F2` | `expired`, `cancelled`, `SOLD_OUT`, validation errors |

### Typography & Layout Rules

- **Font Stack**: `Inter` (loaded cleanly with `system-ui, -apple-system, sans-serif` fallback) + `tabular-nums` (`font-variant-numeric: tabular-nums`) on **all prices, stock counts, and reservation countdown timers** so digits never jitter during live ticks.
- **Scale**: Clear hierarchy (`30px/1.2` page headings, `20px/1.3` section titles, `15px/1.6` body, `13px/1.4` metadata, `12px` uppercase tracked labels).
- **Radii & Shadows**: Restrained radii (`6px` buttons/inputs, `8px` cards/panels, `4px` badges). Hairline `1px` borders preferred over heavy drop shadows; only dropdowns/modals use subtle `0 4px 16px rgba(0,0,0,0.06)`.
- **Media Ratios**: Consistent `4:3` or `1:1` product frames inside `--bg-muted` containers; fallback placeholder uses subtle product initial/SKU frame rather than broken image icons or fabricated stock photos.
- **Forbidden Patterns**: Zero dark themes, zero violet/purple/neon, zero gradients/glassmorphism/floating blobs, zero decorative animations, zero fake charts or fabricated revenue stats.

### 3.1 Component Specifications (Buttons, Inputs, Cards, Nav, Tables, Mobile)

- **Spacing Scale**: Base `4px` grid (`4, 8, 12, 16, 20, 24, 32, 48, 64`). Page containers `max-w-7xl mx-auto px-4 sm:px-6 lg:px-8`; `24px`–`32px` section gaps.
- **Buttons (`6px` radius, `40px` standard height / `34px` compact admin)**:
  - *Primary Commerce (`bg-[#171717] text-white hover:bg-[#262626]`) *: Add to Cart, Sign In, Save Product.
  - *Flash-Sale Accent (`bg-[#C2410C] text-white hover:bg-[#9A3412]`) *: Reserve Now, Complete Checkout, Pay Now.
  - *Secondary (`bg-white border border-[#E5E5E3] text-[#171717] hover:bg-[#F8F8F7]`) *: Cancel, Back, Reset Filters.
  - *Destructive (`bg-white border border-[#FECACA] text-[#B91C1C] hover:bg-[#FEF2F2]`) *: Cancel Order, Delete Product, Cancel Sale.
  - *Disabled / Submitting*: `opacity-60 cursor-not-allowed` with inline spinner, only disabling the active action control.
- **Inputs & Form Validation**:
  - Single-line height `40px`, `1px solid #E5E5E3`, `#FFFFFF` fill, focus ring `border-[#171717] ring-1 ring-[#171717]/10`, `14px` text.
  - Client-side pre-validation mirrors exact backend validator rules (e.g. `password <= 72` UTF-8 bytes, `6`-digit OTP, price `<= 9999999999.99` max 2 decimals, SKU `^[A-Za-z0-9][A-Za-z0-9._-]*$`), displaying inline field errors plus normalized server `VALIDATION_ERROR` banners cleanly.
- **Product Card**:
  - `1px solid #E5E5E3`, `8px` radius, `#FFFFFF` background, flat surface (`hover:border-[#D4D4D0]`).
  - Top `4:3` image container (`#F1F1EF`), SKU micro-label (`12px`, `#737373`), 2-line clamped product title (`15px` medium `#171717`), formatted price (`tabular-nums`), subtle stock/flash discount tag (`#C2410C` only when discounted), single clean action row.
- **Navigation (Storefront vs Admin)**:
  - *Customer TopNav*: Sticky `#FFFFFF/95` with hairline bottom border (`#E5E5E3`), max-height `64px`. Left: clean wordmark (`FlashCart`), Links (`Catalog`, `Flash Sales`), Right: concise search shortcut, Account link (or Sign In), Cart counter pill.
  - *Admin Shell*: Left vertical sidebar (`240px` desktop, collapsible drawer on mobile) on `#F8F8F7` surface separated by `1px solid #E5E5E3`, linking `Overview`, `Products`, `Flash Sales`, `Orders`, plus `"Back to Storefront"` exit link.
- **Admin Data Tables**:
  - Flat bordered containers (`#FFFFFF`), `#F8F8F7` table header (`12px` uppercase `#525252` tracked labels), `13px–14px` rows with `1px solid #E5E5E3` horizontal dividers, monospace/tabular numeric columns (`price`, `allocated_quantity`, `sold_quantity`, `id`), right-aligned row action menu. Horizontal scroll wrapper on small viewports.
- **Mobile Layout Principles**:
  - Single-column product cards below `640px` (`grid-cols-1 sm:grid-cols-2 lg:grid-cols-4`), slide-over mobile nav drawer, sticky bottom reservation/checkout bar on product/flash-sale detail pages when a timer is active, minimum `44x44px` tap targets.

### 3.2 Cart & Data-Fetching Strategy

- **Data Fetching**: Centralized `src/api/client.js` (Axios) + `@tanstack/react-query` (or lightweight `useAsyncQuery` hooks) for caching, `AbortController` cancellation on filter/search changes, and polling (`refetchInterval: 2000ms`) strictly while an order is in `pending_payment` awaiting webhook settlement.
- **Cart State Strategy**:
  - Standard catalog browsing cart persisted safely in `localStorage` (`flashcart:cart:v1`) storing non-sensitive item metadata `{ productId, sku, name, price, currency, imageUrl, quantity }`.
  - **Active Flash-Sale Reservation State** kept synced with server `reservation_id` + `expires_at` (with clear UI separation: standard catalog cart is for saved browsing/multi-item exploration since `POST /api/v1/checkout` only checks out server-issued `reservation_id`s).

---

## 4. Security & State Rules

1. **Access Token in Memory Only**: Stored in React state / module-scoped ref — **never in `localStorage` or `sessionStorage`**, limiting XSS persistence.
2. **Refresh Token Untouched by JS**: Managed exclusively by the backend as an `HttpOnly`, `SameSite=Lax` cookie scoped to `path=/api/auth`. Frontend sends `withCredentials: true`.
3. **Single-Flight Refresh Queue**: Concurrent `401` responses share one in-flight `POST /api/auth/refresh-token` promise; all queued requests replay once resolved or fail cleanly and redirect to `/login` preserving `returnTo` path.
4. **No Client-Only Admin Security**: Route guards provide UX convenience, while the backend enforces `authMiddleware` + DB-backed `authorizeAdmin` on every privileged API call. `ADMIN_KEY`, `PAYMENT_WEBHOOK_SECRET`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` are **never** exposed in `VITE_*` variables.
5. **Step 71–72 Audit Update**: [ProductImage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/components/domain/ProductImage.jsx) `compact` mode prevents SKU clipping inside `80×64` thumbnails, [CartPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/public/CartPage.jsx) deduplicates live availability queries via `useQueries` inside `min-w-0` grid tracks (`0px` overflow at `375px`), and [FLASHCART_FINAL_ENGINEERING_REPORT.md](file:///Users/manvendrasingh/Desktop/FlashCart/docs/FLASHCART_FINAL_ENGINEERING_REPORT.md) captures final frontend/backend sign-off.
6. **Step 76 Auth Enhancement Update**: [ForgotPasswordPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/ForgotPasswordPage.jsx) holds the single-use `resetToken` grant strictly in React state (never `localStorage` or URL query params), [GoogleCallbackPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/GoogleCallbackPage.jsx) uses a `StrictMode`-safe `startedRef` lock alongside `sanitizeAppRedirectPath()` before calling `completeOAuthLogin()` (`POST /api/auth/refresh-token` + `GET /api/auth/me`), [LoginPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/LoginPage.jsx) preserves existing email/password login while surfacing `"Forgot password?"` and `"Continue with Google"`, and [ProfilePage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/ProfilePage.jsx) displays linked provider status (`has_password` / `linked_providers`) plus explicit `"Connect Google Account"`.
