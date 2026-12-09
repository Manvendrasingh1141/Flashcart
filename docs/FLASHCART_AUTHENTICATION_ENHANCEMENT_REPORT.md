# FlashCart — Authentication Enhancement Verification Report (Step 77)

**Audit Date:** 2026-12-03  
**Scope:** Steps 73–77 — Email OTP Password Reset + Google OpenID Connect Authentication Enhancement  
**Status Summary:**  
- **Email OTP Password Reset:** Implemented, unit-tested, integration-tested, and live browser-verified (with SMTP inbox delivery mocked in worker/integration suites; local live flow verified via encrypted Redis challenge decryption alongside BullMQ worker consumption).  
- **Google OpenID Connect (`Continue with Google` & Account Linking):** Implemented, unit-tested, integration-tested against mocked Google `OAuth2Client` token exchange/verification, and frontend-verified for configuration fallback and error recovery screens. **Google Sign-In against live Google Cloud OAuth servers is BLOCKED BY EXTERNAL CONFIGURATION** (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL` are empty in local `server/.env`) and **is NOT declared fully operational in production/staging until valid Google OAuth client credentials and registered redirect callbacks are configured and tested live.**

---

## 1. Classification Matrix (`Implemented` / `Tested` / `Verified` / `Blocked by External Configuration`)

| Area / Requirement | Implemented | Tested (Automated) | Verified (Runtime / Browser / DB) | Blocked by External Config | Evidence & Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **1. Request Password-Reset OTP (`POST /api/auth/password/forgot`)** | Yes | Yes | Yes | Live external SMTP inbox delivery | Purpose-bound HMAC (`password_reset`) + AES-256-GCM encrypted transit in `password-reset-otp.service.js`, `password-reset.test.js`, `fullstack-client-api.test.js`, live `/forgot-password` browser flow. |
| **2. Verify Password-Reset OTP (`POST /api/auth/password/verify-otp`)** | Yes | Yes | Yes | — | Atomic Lua check (`VERIFY_RESET_OTP_AND_ISSUE_GRANT_SCRIPT`) issues 10-min opaque `resetToken` stored SHA-256 hashed (`auth:pwd-reset-grant:<hash>`). |
| **3. Reset Password (`POST /api/auth/password/reset`)** | Yes | Yes | Yes | — | Atomic `CONSUME_RESET_GRANT_SCRIPT`, unchanged-password check (`400 PASSWORD_UNCHANGED`), bcrypt `12` (`<=72` UTF-8 bytes), `password_changed_at`, `users.security_events`. |
| **4. Sign In Using New Password** | Yes | Yes | Yes | — | Verified in `password-reset.test.js`, `fullstack-client-api.test.js`, and live Chrome login on `http://localhost:5173/login`. |
| **5. Reject Old Password (`401`)** | Yes | Yes | Yes | — | Verified old password returns `HTTP 401 Invalid credentials` in `password-reset.test.js`, `fullstack-client-api.test.js`, and live browser test. |
| **6. Revoke Existing Sessions & Invalidate Tokens** | Yes | Yes | Yes | — | `revokeAllUserSessionsTx` revokes PostgreSQL `auth.sessions` & `auth.refresh_tokens`, `invalidateSessionCache` clears Redis session/user caches, and `access.middleware.js` rejects `decoded.iat < password_changed_at`. Verified across multiple active sessions & old refresh cookies in `password-reset.test.js`. |
| **7. Reject OTP Replay** | Yes | Yes | Yes | — | Verified in 5-way concurrency race (`password-reset.test.js` subtest #3: 1 grant issued, 4 rejected) and atomic challenge consumption (`status = 'verified'`). |
| **8. Reject Reset-Grant Replay** | Yes | Yes | Yes | — | Consuming `grant1` on rejected unchanged-password attempt prevents reuse with a valid new password (`400 INVALID_RESET_GRANT`, `password-reset.test.js` subtest #4). |
| **9. Enforce OTP Expiry, Attempt Lock & Resend Limits** | Yes | Yes | Yes | — | `PASSWORD_RESET_OTP_TTL_MS = 600s`, `60s` cooldown (`COOLDOWN`), `5`-attempt brute-force lock wiping ciphertext (`429 OTP_ATTEMPTS_EXCEEDED`), plus Redis rate limiters (`otpSendRateLimiter`, `otpVerifyRateLimiter`, `passwordResetSubmitRateLimiter`). |
| **10. Account Enumeration Protection** | Yes | Yes | Yes | — | Non-existent, `pending_verification`, `suspended`, and passwordless emails return identical generic `200` message (`GENERIC_FORGOT_PASSWORD_MESSAGE`) without triggering email delivery (`password-reset.test.js` #1). |
| **11. Register & Sign In with Google (New User)** | Yes | Yes (Mocked Google OIDC) | Partial (Backend logic verified via mock; Frontend `/login` button verified safely returning unconfigured error) | **Yes — Live Google Cloud OAuth credentials** | `google-oauth.test.js` (#2) verifies new `customer` creation (`password_hash = NULL`, `users.oauth_identities` row, `HttpOnly refreshToken` cookie). Real Google consent exchange awaits `GOOGLE_CLIENT_*`. |
| **12. Sign In with Existing Google Identity** | Yes | Yes (Mocked Google OIDC) | Partial (via mock) | **Yes — Live Google Cloud OAuth credentials** | `google-oauth.test.js` (#2) confirms returning user lookup strictly by immutable `(provider='google', provider_subject=sub)`, even if email changes. |
| **13. Reject Invalid Google Identity Tokens** | Yes | Yes (Unit mock) | Unit verified | — | `tests/unit/google-oauth.test.js` verifies bad signature, wrong `aud`, wrong `iss`, expired `exp`, and `email_verified !== true` rejections. |
| **14. Reject Invalid OAuth State & Nonce** | Yes | Yes (Unit + Integration) | Verified | — | `CONSUME_OAUTH_STATE_SCRIPT` prevents `state` replay, `fc_oauth_tx` cookie binding blocks CSRF (`OAUTH_INVALID_STATE`), and `nonce` mismatch raises `OAUTH_INVALID_NONCE`. |
| **15. Safe Existing-Account Linking** | Yes | Yes | Partial (Mocked OAuth link; UI `503` verified) | **Live Google consent completion for linking** | Matching local email blocks silent OAuth takeover (`ACCOUNT_LINK_REQUIRED`); authenticated `POST /api/auth/google/link/start` verifies owner (`expected_user_id`) and prevents duplicate `sub` hijacking (`google-oauth.test.js` #3); `ProfilePage.jsx` displays Sign-In Methods & Connect CTA. |
| **16. Customer-Only Role Assignment** | Yes | Yes | Yes | — | OAuth sign-ups default unconditionally to `role = 'customer'` (`is_admin: false`); admin endpoints return `403` (`google-oauth.test.js` #2, `rbac-admin-roles.test.js`). |
| **17. Existing Email Login Unaffected** | Yes | Yes | Yes | — | Verified in `password-reset.test.js`, `frontend-readiness.test.js`, `fullstack-client-api.test.js`, and live browser login. |
| **18. Refresh-Token Rotation & Logout Unaffected** | Yes | Yes | Yes | — | Verified `POST /api/auth/refresh-token`, reuse-detection/revocation, `logout`, `logoutAll`, and hard-reload browser restoration on `/account`. |
| **19. Admin Authorization Unaffected** | Yes | Yes | Yes | — | DB-backed `authorizeAdmin` and registration privilege escalation blocks verified in `rbac-admin-roles.test.js` (`4/4`) and `fullstack-client-api.test.js`. |
| **20. FlashCart Shopping, Checkout & Payment Unaffected** | Yes | Yes | Yes | — | `inventory-reservation.test.js`, `idempotent-checkout.test.js`, `payment-success-settlement.test.js`, `e2e-lifecycle.test.js`, `razorpay-checkout.test.js` (`order_U7JRMpgqh1pcw6`), and `fullstack-client-api.test.js` passed cleanly. |

---

## 2. Infrastructure, Database, Redis, Cookie, CORS & Frontend Audit

1. **PostgreSQL Migrations & Constraints (`npm run migrate` & live inspection)**:
   - All `17` schema migrations are applied and idempotently tracked in `public.schema_migrations`:
     - `users/003_security_events.sql`: adds `users.security_events` (`id`, `user_id`, `event_type`, `metadata`, `created_at`) for password reset and OAuth audit logging without storing secrets.
     - `users/004_oauth_identities.sql`: alters `users.users.password_hash` to nullable (`CHECK (password_hash IS NULL OR length(password_hash) > 0)`), and adds `users.oauth_identities` with `uq_oauth_provider_subject (provider, provider_subject)` and `uq_oauth_user_provider (user_id, provider)`.
2. **Redis Key Namespaces & State**:
   - Live `redisClient.ping()` -> `PONG`.
   - Clean separation between email-verification keys (`auth:email-otp:user:*`, `auth:otp-delivery:*`), password-reset keys (`auth:pwd-reset:user:*`, `auth:pwd-reset-delivery:*`, `auth:pwd-reset-grant:*`), Google OAuth transactions (`auth:oauth:google:state:*`), and session cache (`auth:session:*`, `auth:user:*`, `auth:user-sessions:*`).
3. **Cookie Security (`auth.controller.js`, `logout.controller.js`, `google-oauth.controller.js`)**:
   - `refreshToken`: `{ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/auth" }`.
   - `fc_oauth_tx`: `{ httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/auth/google", maxAge: 600_000 }`, cleared immediately on callback entry (`clearCookie`).
   - Access JWTs and `resetToken` grants remain strictly in JavaScript runtime memory — never written to `localStorage`, `sessionStorage`, or URL query strings.
4. **CORS Configuration (`server/src/app.js`, `server/src/configs/env.js`)**:
   - Explicit allowlist via `CORS_ORIGIN` (`http://localhost:5173,http://127.0.0.1:5173` in current dev runtime) with `credentials: true` and `403 CORS_ORIGIN_FORBIDDEN` rejection on unallowlisted browser origins (verified in `frontend-readiness.test.js`).
5. **Frontend Navigation (`client/src/App.jsx`, `RouteGuards.jsx`)**:
   - `/login`, `/register`, `/forgot-password` wrapped in `<GuestOnlyRoute>`.
   - `/verify-email` and `/auth/google/callback` mounted as standalone routes so callback state sync completes cleanly regardless of prior auth state.
   - `/checkout`, `/payment/:orderId`, `/account/*` protected by `<ProtectedRoute>`, `/admin/*` protected by `<AdminRoute>`, and `*` fallback navigates safely to `/`.

---

## 3. Executed Test Results (Observed Runs)

### Backend & Integration Suites
- **Migrations**: `cd server && npm run migrate` -> exit code `0` (`applied: []`, all `17` migrations already up to date).
- **Unit Suite**: `cd server && npm run test:unit` -> **71 / 71 passed across 10 suites** (`0` failed, `0` skipped, `2610.87ms`).
- **Focused Sequential Integration Batch (`--test-concurrency=1`, external `worker.js` running)**: `10 / 11` test files passed **100%**, specifically:
  - `password-reset.test.js`: **4 / 4 passed** (`26488.78ms`)
  - `google-oauth.test.js`: **3 / 3 passed** (`16342.93ms`)
  - `auth-rate-limit.test.js`: **2 / 2 passed** (`4136.39ms`)
  - `rbac-admin-roles.test.js`: **4 / 4 passed** (`25892.98ms`)
  - `frontend-readiness.test.js`: **2 / 2 passed** (`36613.22ms`)
  - `fullstack-client-api.test.js`: **4 / 4 passed** (`67459.20ms`)
  - `idempotent-checkout.test.js`: **3 / 3 passed** (`12346.74ms`)
  - `inventory-reservation.test.js`: **6 / 6 passed** (`15983.85ms`)
  - `payment-success-settlement.test.js`: **2 / 2 passed** (`17134.05ms`)
  - `razorpay-checkout.test.js` (isolated with Razorpay Test Mode credentials `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_MODE=test`): **4 / 4 passed** (`95695.90ms`, including live Razorpay Test Order `order_U7JRMpgqh1pcw6`, `29900` paise `INR`). *(Without `RAZORPAY_KEY_*` in default env, the optional live Razorpay subtest skips as designed.)*
  - `e2e-lifecycle.test.js` (isolated in default `mock` mode with external `worker.js` stopped so queues are not externally drained mid-test): **4 / 4 passed** (`31888.04ms`).

### Frontend Suite, Build & Live Browser Walkthrough
- **Client Unit Suite**: `cd client && npm test` -> **56 / 56 passed** (`0` failed, `0` skipped, `428.68ms`).
- **Vite Production Build**: `cd client && npm run build` -> exit code `0` (`323ms`), emitting code-split chunks (`ForgotPasswordPage-CI7iQdWk.js`, `GoogleCallbackPage-GJGn0EnU.js`).
- **Live Browser Verification (`http://localhost:5173`, Chrome `1280×800` & `375×812`)**:
  - Verified `/login` UI (`"Forgot password?"`, `"Continue with Google"` -> clean `/login?oauthError=GOOGLE_OAUTH_NOT_CONFIGURED` banner), `/auth/google/callback?oauthError=OAUTH_CANCELLED` & `ACCOUNT_LINK_REQUIRED` banners, `/forgot-password` `0px` mobile/desktop overflow, `60s` resend cooldown, invalid vs valid OTP verification, password mismatch validation, password reset -> old password `401` / new password `200`, `ProfilePage` Sign-In Methods card, `POST /api/auth/google/link/start` `503` banner, hard-reload `refresh-token` persistence on `/account`, and clean sign out.

---

## 4. Remaining Blockers to Declare Google Sign-In Live-Operational

Before marking live Google Sign-In operational in staging or production:
1. Register an OAuth 2.0 Web Client in Google Cloud Console with the exact server callback URI (e.g. `https://<api-host>/api/auth/google/callback` or local `http://localhost:3001/api/auth/google/callback`).
2. Populate non-empty `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, and `GOOGLE_ALLOWED_REDIRECT_URL` in `server/.env` (or deployment secret manager).
3. Run an end-to-end browser login + explicit `/account` `"Connect Google Account"` walkthrough against real Google Accounts (`accounts.google.com`) and verify live SMTP email inbox receipt for password-reset OTPs.
