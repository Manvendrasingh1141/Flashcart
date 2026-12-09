# FlashCart — Authentication Enhancement Plan (Steps 73–77)

## Forgot Password with Email OTP + Continue with Google (OpenID Connect)

**Created:** 2026-12-03 (Step 73 — Planning Only, Zero Application Code Modified)  
**Prerequisite Baseline:** FlashCart Core Backend (`Steps 1–44`), React 19 Storefront & Admin (`Steps 45–61`), Production Hardening (`Steps 62–72`).

---

## 1. Existing Authentication Audit (Verified From Source)

| Layer | Current File(s) | Verified Implementation Details | Preservation / Impact Decision |
|---|---|---|---|
| **User Schema & Passwords** | [users.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/users/users.sql), [002_user_roles.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/users/002_user_roles.sql), [register.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/register.controller.js) | `bcrypt` with cost `12` and explicit `<= 72` UTF-8 byte cap (`password_hash TEXT NOT NULL`, `CHECK (length(password_hash) > 0)`), `role` (`'customer' \| 'admin'` default `'customer'`), `account_status` (`'pending_verification' \| 'active' \| 'suspended' \| 'disabled'`), `password_changed_at TIMESTAMPTZ`. | Preserve `bcrypt` (`12`) and `72`-byte enforcement. Step 75 additive migration makes `password_hash` nullable (`password_hash IS NULL OR length(password_hash) > 0`) for passwordless Google accounts; `loginUser` & reset eligibility treat `password_hash IS NULL` safely. |
| **Sessions & Refresh Tokens** | [auth.schema.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/auth/auth.schema.sql), [auth.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/auth.controller.js), [logout.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/logout.controller.js) | PostgreSQL `auth.sessions` (7d idle / 30d absolute) + `auth.refresh_tokens` (64-byte opaque token SHA-256 hashed, single-use rotation with reuse detection). Cookie: `refreshToken`, `httpOnly: true`, `sameSite: "lax"`, `path: "/api/auth"`, `secure: NODE_ENV === "production"`. Redis caches `auth:session:<sid>` & `auth:user:<uid>` (`30s` lookup TTL / `3600s` login seed) + `auth:user-sessions:<uid>`. | Extract a shared session-establishment helper (`issueUserSession`) in [auth.controller.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/auth.controller.js) so password login and Google OIDC issue identical PG sessions, Redis entries, `HttpOnly` refresh cookies, and 10m HS256 JWTs (`user_id`, `session_id`, `email`, `full_name`). Extract shared session revocation helper for `password/reset` and `logoutAll`. |
| **Access Auth & DB RBAC** | [access.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/access.middleware.js), [admin-auth.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/admin-auth.middleware.js) | Verifies `Bearer` JWT, checks Redis (`AUTH_CACHE_TTL = 30s`) with PG fallback, asserts `session.status === "active"` & `user.account_status === "active"`, and enforces `authorizeAdmin` directly against DB `users.users.role`. Currently `access.middleware.js` does not enforce `decoded.iat` against `password_changed_at`. | In Step 74, add `password_changed_at` check in `access.middleware.js` (`decoded.iat * 1000` vs `password_changed_at` epoch seconds) alongside session revocation (`revoke_reason = 'password_reset'`) and Redis cache purge. |
| **OTP & Async Email Pipeline** | [otp.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/otp.js), [otp.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/otp.service.js), [otp.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/otp.script.js), [email.queue.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/queues/email.queue.js), [email.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/email.worker.js), [mailer.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/mailer.js) | 6-digit `crypto.randomInt`, HMAC-SHA256 with `OTP_PEPPER` (domain `"email-verification:v1:..."`), AES-256-GCM encryption (`OTP_ENCRYPTION_KEY`) in Redis, 10m TTL, max `5` verify attempts, `60s` resend cooldown, max `5` deliveries, BullMQ job deduplication (`email-verification` queue). Note: `email.worker.js` line 123 explicitly skips any user where `account_status !== "pending_verification"`. | Reuse `generateOtp`, `encryptOtp`, `decryptOtp`, `OTP_PEPPER`, `OTP_ENCRYPTION_KEY`, and `mailer.js` transporter cleanly. Build a purpose-separated password-reset OTP namespace (`auth:pwd-reset-otp:*` & `password-reset:v1:<userId>:<email>:<challengeId>:<otp>`) and distinct job type `"send-password-reset-email"` in `email.worker.js` / `email.queue.js` without modifying registration/activation checks. |
| **Rate Limiters & Routes** | [rate-limit.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/rate-limit.middleware.js), [user.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/user.route.js), [app.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/app.js) | `/api/auth` mounts `authIpRateLimiter` (`20 req / min`, fail-open) + `otpSendRateLimiter` (`3 / 300s` fail-closed), `otpVerifyRateLimiter` (`5 / 160s` fail-closed), `loginIdentityRateLimiter` (`5 / 100s` fail-closed). | Apply `otpSendRateLimiter` (or dedicated password-reset send limiter) to `/password/forgot`, `otpVerifyRateLimiter` to `/password/verify-otp`, and strict fail-closed IP/identity limiting to `/password/reset` & `/google/*`. |
| **Frontend Auth & UI** | [auth.context.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/state/auth.context.jsx), [auth.api.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/api/auth.api.js), [LoginPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/LoginPage.jsx), [VerifyEmailPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/VerifyEmailPage.jsx), [ProfilePage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/ProfilePage.jsx), [validation.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/utils/validation.js) | Access token in memory only; initial refresh gated by `localStorage["flashcart_has_session"] === "1"`; white editorial `AuthLayout` + `Input` / `Button` / `AlertBanner`. | Keep existing `LoginPage`, `RegisterPage`, `VerifyEmailPage` contracts untouched; add `"Forgot password?"`, `"Continue with Google"` button, `/forgot-password` flow, `/auth/google/callback` silent session exchange page, and explicit Google Connect section in `ProfilePage`. |

---

## 2. Feature A — Forgot Password with Email OTP (Architecture)

### 2.1 User & API Contract (`/api/auth/password/*`)
All forgot-password routes stay under `authRouter` (`/api/auth`, inheriting `authIpRateLimiter`).

1. **`POST /api/auth/password/forgot`** (guarded by fail-closed `otpSendRateLimiter` + per-account cooldown)
   - **Input**: `{ email }` (validated string, trimmed, lowercased, `<= 254` chars).
   - **Behavior**:
     - Lookup `users.users` by `LOWER(email)`.
     - **Eligible account rule**: exists AND `account_status === 'active'` AND `password_hash IS NOT NULL` (Google-only accounts without a local password do not receive a password-reset OTP so existing login posture is never bypassed silently; optional security log notes attempted reset on passwordless/suspended account).
     - If eligible:
       - Attempt atomic challenge creation or resend cooldown check in Redis (`auth:pwd-reset:user:<userId>` + `auth:pwd-reset:delivery:<deliveryId>`):
         - **6-digit CSPRNG OTP** (`crypto.randomInt`), `10`-minute TTL (`600_000ms`), `5` max verify attempts, `60s` resend cooldown, max `5` deliveries per challenge.
         - **Purpose-bound HMAC**: ``HMAC-SHA256(OTP_PEPPER, `password-reset:v1:${userId}:${normalizedEmail}:${challengeId}:${otp}`)``.
         - Encrypted OTP (`AES-256-GCM`) stored temporarily in Redis (`auth:pwd-reset:user:<userId>`) **only** for the email worker until delivery completes (`SENT`) or TTL expires; cleared when `markSent` deletes plaintext delivery risk or on verification/consumption! Raw OTP NEVER logged, returned, put in BullMQ job payload, or placed in URLs.
       - Enqueue BullMQ job `"send-password-reset-email"` containing only `{ userId, challengeId, deliveryId }` -> `email.worker.js` sends purpose-specific password-reset template (`mailer.sendPasswordResetEmail`).
     - **Response (Account Enumeration Protection)**:
       - For valid, nonexistent, unverified, suspended, or Google-only accounts alike, ALWAYS return HTTP `200 OK`:
         `{ message: "If an eligible active account exists for this email, a verification code has been sent." }`
       - Equalize early-return timing/failure handling cleanly on the hot path so missing vs Google-only vs active accounts do not leak existence via distinct HTTP codes or distinct body payloads!
       - **Redis unavailability**: Return HTTP `503 SERVICE_UNAVAILABLE` (`failMode = "closed"`) — never fall back to unverified reset flows.

2. **`POST /api/auth/password/verify-otp`** (guarded by fail-closed `otpVerifyRateLimiter`)
   - **Input**: `{ email, otp }` (strict 6-digit regex `^\d{6}$`).
   - **Behavior**:
     - Lookup eligible active user (`password_hash IS NOT NULL`); if missing/ineligible, return generic `400` (`"Invalid or expired verification code."`).
     - Atomically execute Redis Lua script (`VERIFY_AND_ISSUE_RESET_OTP_SCRIPT`) against `auth:pwd-reset:user:<userId>`:
       - Rejects if missing, expired (`DEL` stale), locked (`attempts >= max_attempts` -> `429`), or already consumed/verified (`status !== "pending"`).
       - Compares `submittedHash === storedHash` using constant-time logic / strict equality on keyed SHA-256 HMAC inside single-threaded Lua (HMAC digest length is fixed 64 hex chars + Lua runs server-side atomically while controller also validates hash parity via `crypto.timingSafeEqual` during verification lease, **or** compute `HMAC(userId, email, challengeId, submittedOtp)` cleanly: wait — to include `challengeId` in `password-reset:v1:${userId}:${email}:${challengeId}:${otp}`, Node first reads `(challenge_id, status, expires_at, attempts, max_attempts, otp_hash)` or acquires a short Lua `verifying` lock returning `{ challengeId, otpHash, expiresAt }`, runs `crypto.timingSafeEqual` on the HMAC in Node, and either calls Lua `FAIL_ATTEMPT` -> increment `attempts` or Lua `CONSUME_AND_CREATE_GRANT` -> marks OTP `consumed`/deletes `auth:pwd-reset:user:<userId>` + stores reset grant! That guarantees **purpose + user + email + challengeId binding AND `crypto.timingSafeEqual`!**).
     - Generates a **256-bit CSPRNG Reset Grant** (`const rawGrant = crypto.randomBytes(32).toString("base64url")`), hashes it with HMAC-SHA256 (`grantHash = hmac(OTP_PEPPER, "pwd-reset-grant:v1:" + rawGrant)`), stores `{ user_id, email, challenge_id, purpose: "password_reset", expires_at }` in Redis at `auth:pwd-reset-grant:<grantHash>` (`EX 600` = `10` minutes), and consumes/deletes the OTP challenge so OTP cannot be replayed.
   - **Output (`200 OK`)**: `{ message: "Verification code confirmed.", resetToken: rawGrant, expiresInSeconds: 600 }` (held in React memory on `/forgot-password`, never `localStorage`/URL query).

3. **`POST /api/auth/password/reset`** (guarded by fail-closed `passwordResetRateLimiter`)
   - **Input**: `{ resetToken, newPassword, confirmPassword }` (validates non-empty `resetToken`, `newPassword === confirmPassword`, `newPassword.length >= 8`, UTF-8 byte length `<= 72`).
   - **Atomic Consumption & Session Revocation**:
     1. Hash `resetToken` (`grantHash`) -> atomically consume in Redis via Lua `GETDEL` (`CONSUME_RESET_GRANT_LUA`, validating `purpose === "password_reset"` and TTL). A second attempt with the same `resetToken` fails immediately (`400 Invalid or expired reset session`) — zero TOCTOU race! *(If Redis is unavailable, fail closed with `503`.)*
     2. Inside a single PostgreSQL transaction (`BEGIN ... COMMIT`):
        - `SELECT id, password_hash, account_status FROM users.users WHERE id = $1 FOR UPDATE`.
        - Verify `account_status === 'active'` and `password_hash IS NOT NULL`.
        - Check `await bcrypt.compare(newPassword, user.password_hash)` -> if `true`, `ROLLBACK` and reject with `400` (`"New password must differ from your current password."`).
        - Hash new password using `await bcrypt.hash(newPassword, 12)`.
        - `UPDATE users.users SET password_hash = $1, password_changed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2`.
        - Revoke ALL active sessions & refresh tokens (`auth.sessions` `status = 'revoked', revoke_reason = 'password_reset', revoked_at = CURRENT_TIMESTAMP` and `auth.refresh_tokens` `status = 'revoked'`), returning affected `sessionIds`.
        - Insert audit record into `users.security_events` (`event_type: 'password_reset_completed'`, `revoked_sessions_count`, zero secrets/hashes/OTPs logged).
     3. **Post-Commit Redis Session Invalidation**:
        - Call shared `invalidateSessionCache(userId, sessionIds)` + `redisClient.del('auth:user:' + userId)` (which clears cached user roles/`password_changed_at` and every active session key).
        - Clear browser `refreshToken` cookie cleanly (`clearRefreshCookie(res)`).
     4. **Cross-Store Atomicity Disclosure**:
        - PostgreSQL commit is atomic across password hash, `password_changed_at`, all `auth.sessions`, and `auth.refresh_tokens`. Redis cache deletion executes immediately after commit (`await invalidateSessionCache`); if Redis fails right after PG commit, existing refresh tokens fail immediately (because `POST /api/auth/refresh-token` reads PG directly), and cached access tokens expire naturally within `<= 30s` (`AUTH_CACHE_TTL`). We will never claim distributed XA atomicity between PG and Redis.
   - **Access-Token Enforcement ([access.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/access.middleware.js))**:
     - Include `password_changed_at` in cached `auth:user:<userId>` payload and PG query; reject with `401` (`"Session invalidated due to password change"`) if `decoded.iat < Math.floor(new Date(user.password_changed_at).getTime() / 1000)`!

---

## 3. Feature B — Google OpenID Connect & Identity Linking (Architecture)

### 3.1 Official OIDC Flow (Server-Side Authorization Code + `state` + `nonce` + `PKCE S256`)
Install maintained official library **`google-auth-library`** in Step 75 (`server/package.json`).

- **Routes under `/api/auth/google/*`**:
  1. **`GET /api/auth/google`** (public entry initiated by `"Continue with Google"` button, optional `?redirect=/account` validated strictly against `GOOGLE_ALLOWED_REDIRECT_URL` origin/allowlist — defaults to `"/auth/google/callback"`):
     - Checks `isGoogleOAuthConfigured()`; if `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_CALLBACK_URL` / `GOOGLE_ALLOWED_REDIRECT_URL` missing, redirects safely back to frontend `/login?oauthError=GOOGLE_UNAVAILABLE` (or `503` for JSON clients) without crashing boot when Google env vars are empty!
     - Generates:
       - `state = crypto.randomBytes(32).toString("base64url")`
       - `nonce = crypto.randomBytes(32).toString("base64url")`
       - `codeVerifier = crypto.randomBytes(32).toString("base64url")`
       - `codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url")`
       - `txBindingToken = crypto.randomBytes(24).toString("base64url")` (stored in `HttpOnly`, `SameSite=Lax`, `path="/api/auth/google"`, `maxAge=600_000` cookie `fc_oauth_tx`)
     - Stores `{ nonce, codeVerifier, redirectPath, purpose: "login", expectedUserId: null, bindingHash: sha256(txBindingToken) }` in Redis at `auth:oauth:google:state:<sha256(state)>` (`EX 600`, fail-closed if Redis down!).
     - Redirects (`302`) to `https://accounts.google.com/o/oauth2/v2/auth` with `response_type=code`, `client_id`, `redirect_uri=GOOGLE_CALLBACK_URL`, `scope="openid email profile"`, `state`, `nonce`, `code_challenge`, `code_challenge_method="S256"`.

  2. **`POST /api/auth/google/link/start`** (protected by `authMiddleware` — authenticated explicit linking only!):
     - Requires active logged-in FlashCart user (`req.user.user_id`).
     - Verifies user has no conflicting Google link yet, creates identical Redis `state` + `nonce` + `S256` PKCE + `fc_oauth_tx` cookie with `purpose: "link"` and `expectedUserId: req.user.user_id`, and returns `{ authorizeUrl }` so the SPA navigates without ever putting a Bearer JWT in query params.

  3. **`GET /api/auth/google/callback`**:
     - Clear `fc_oauth_tx` cookie immediately on entry (`res.clearCookie(...)`).
     - **Provider cancellation / error**: If `?error=access_denied` or other `?error=` returned from Google, safely redirect to `<frontendOrigin>/login?oauthError=CANCELLED` (or `PROVIDER_ERROR`) using strict allowlist validation — zero stack leaks.
     - **State & Login-CSRF Validation**: Requires non-empty `code`, `state`, and matching `fc_oauth_tx` cookie. Atomically consume Redis state via Lua `GETDEL` (`CONSUME_OAUTH_STATE_LUA`) and verify `crypto.timingSafeEqual(sha256(cookie), bindingHash)`. Reject replayed/expired/mismatched state with redirect `<frontendOrigin>/login?oauthError=INVALID_STATE`.
     - **Server Code Exchange & ID Token Verification**:
       - Exchange `{ code, codeVerifier, redirect_uri: GOOGLE_CALLBACK_URL }` via `OAuth2Client.getToken(...)`.
       - Verify `id_token` via `oauth2Client.verifyIdToken({ idToken, audience: config.GOOGLE_CLIENT_ID })` (validating Google's RS256 JWKS signatures, `aud === GOOGLE_CLIENT_ID`, `iss` in `['https://accounts.google.com', 'accounts.google.com']`, and non-expired `exp`).
       - Explicitly assert `payload.nonce === stateData.nonce`, `payload.email_verified === true`, valid non-empty `payload.sub`, and normalized non-empty `payload.email`.
     - **Identity Resolution & Strict Anti-Takeover Linking Policy**:
       - **Case `purpose === "link"`**: Verify `stateData.expectedUserId`, ensure `('google', sub)` is not already bound to another user (`23505` -> redirect `/account?oauthError=IDENTITY_IN_USE`), check user has no conflicting `'google'` link, require verified email match (`LOWER(user.email) === normalizedGoogleEmail`) or allow explicit owner link with audit log (`google_account_linked`), redirect `/account?googleLinked=1`.
       - **Case `purpose === "login"`**:
         1. Look up `users.oauth_identities WHERE provider = 'google' AND provider_subject = $1` (NEVER match by email first!).
         2. **Returning Google user**: Load `users.users` row; ensure `account_status === 'active'`. Refresh `provider_email`/`updated_at`, log `google_login`, issue standard FlashCart session (`auth.sessions` + `auth.refresh_tokens` + `HttpOnly` cookie + Redis cache) via shared `issueUserSession`, redirect to allowlisted `<frontendOrigin>/auth/google/callback?status=success` (NO tokens in URL!).
         3. **No Google identity row — check `LOWER(email)` collision**:
            - If existing `users.users` row shares `LOWER(email)`: **DO NOT SILENTLY LINK OR SIGN IN!** Record `google_login_conflict_blocked` security event and redirect to `<frontendOrigin>/login?oauthError=ACCOUNT_LINK_REQUIRED`. User must authenticate via password first, then link Google explicitly from `/account`.
            - If no `users.users` row matches: Inside PG TX (`BEGIN`), insert `users.users (full_name, email, password_hash = NULL, role = 'customer', account_status = 'active', email_verified_at = CURRENT_TIMESTAMP)` (`role` ALWAYS `'customer'`), insert `users.oauth_identities ('google', sub, email)`, log `google_user_registered`, commit, issue standard FlashCart session, and redirect to allowlisted `/auth/google/callback?status=success`.

### 3.2 Additive Migration `server/src/schema/users/003_oauth_identities.sql` (Registered in `MIGRATION_ORDER`)
1. `ALTER TABLE users.users ALTER COLUMN password_hash DROP NOT NULL;` + updated `CHECK (password_hash IS NULL OR length(password_hash) > 0)`.
2. `CREATE TABLE IF NOT EXISTS users.oauth_identities`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `user_id UUID NOT NULL REFERENCES users.users(id) ON DELETE CASCADE`
   - `provider VARCHAR(32) NOT NULL CHECK (provider IN ('google'))`
   - `provider_subject VARCHAR(255) NOT NULL`
   - `provider_email VARCHAR(254)`
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`
   - `updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`
   - `CONSTRAINT uq_oauth_provider_subject UNIQUE (provider, provider_subject)`
   - `CONSTRAINT uq_oauth_user_provider UNIQUE (user_id, provider)`
3. `CREATE TABLE IF NOT EXISTS users.security_events`:
   - `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
   - `user_id UUID REFERENCES users.users(id) ON DELETE CASCADE`
   - `event_type VARCHAR(64) NOT NULL`
   - `metadata JSONB NOT NULL DEFAULT '{}'::jsonb` (never contains OTPs, tokens, hashes, or secrets)
   - `created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`

---

## 4. Environment & Google Cloud Setup Guide (Step 75)

Placeholders added to `server/.env.example` (never committed to `client/.env*` or logged):
```env
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_CALLBACK_URL=http://localhost:3001/api/auth/google/callback
GOOGLE_ALLOWED_REDIRECT_URL=http://localhost:5173
```
**Validation in [env.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/configs/env.js)**:
- Partial configuration fails fast cleanly (e.g., setting `GOOGLE_CLIENT_ID` without `GOOGLE_CLIENT_SECRET` / `GOOGLE_CALLBACK_URL` throws at startup).
- `GOOGLE_ALLOWED_REDIRECT_URL` validates strict `http:`/`https:` origin list (`Set` allowlist) so open redirects (`//evil.com`, `https://evil.com`) are always rejected.
- Google OAuth buttons on the frontend remain usable cleanly against live config and render actionable notices if Google OAuth env vars are not configured on the backend (`GOOGLE_UNAVAILABLE`).

**Operator Setup Steps (Google Cloud Console)**:
1. Create/select a Google Cloud project (`APIs & Services` -> `OAuth consent screen` -> External/Internal, add app name, support email, and scopes `openid`, `email`, `profile`; add Test Users if app publishing status is `Testing`).
2. Create `OAuth 2.0 Client ID` (`Web application`):
   - **Authorized redirect URIs**: `http://localhost:3001/api/auth/google/callback` (and production HTTPS callback e.g. `https://api.flashcart.com/api/auth/google/callback`).
   - *(Optional if reverse-proxied through Vite `/api`):* keep `GOOGLE_CALLBACK_URL` exact across Google Console, `env`, and OAuth token exchange (`http://localhost:5173/api/auth/google/callback` or `http://localhost:3001/api/auth/google/callback`).
3. Populate `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` only in backend `.env` / secret manager.

---

## 5. Frontend User Journeys (Step 76)

Preserves FlashCart's white-themed `AuthLayout`, `Input`, `Button`, `AlertBanner`, and in-memory access-JWT architecture:
1. **`LoginPage.jsx`**:
   - Adds a restrained link (`"Forgot password?"`) -> `/forgot-password`.
   - Adds `"Continue with Google"` CTA initiating full-browser redirect to `/api/auth/google` (plus actionable inline banner for `oauthError` codes: `CANCELLED`, `INVALID_STATE`, `ACCOUNT_LINK_REQUIRED`, `PROVIDER_ERROR`, `GOOGLE_UNAVAILABLE`).
2. **`ForgotPasswordPage.jsx` (`/forgot-password`, `GuestOnlyRoute`)**:
   - **Step 1 (Email Entry)**: Submits `POST /api/auth/password/forgot`, always renders generic neutral guidance without revealing account existence, transitions to Step 2 with a 60s resend countdown matching backend cooldown & 429 `Retry-After`.
   - **Step 2 (OTP Verification)**: Accepts 6-digit code (`inputMode="numeric"`), submits `POST /api/auth/password/verify-otp`; stores returned `resetToken` strictly in React state (never `localStorage` or URL); handles wrong/expired/max-attempt errors clearly.
   - **Step 3 (New & Confirm Password)**: Validates match + `>= 8` chars + `<= 72` UTF-8 bytes (`validation.js`), submits `POST /api/auth/password/reset` with `resetToken`; handles expired/reused grant (`return to Step 1`) and unchanged password feedback.
   - **Step 4 (Success)**: Confirms password updated & prior sessions revoked; links directly back to `/login`.
3. **`GoogleCallbackPage.jsx` (`/auth/google/callback`)**:
   - Invokes `completeOAuthLogin()` in [auth.context.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/state/auth.context.jsx) -> sets session hint, calls `POST /api/auth/refresh-token` (reading backend-issued `HttpOnly` cookie) + `GET /api/auth/me`, clears location query params, and navigates to the allowlisted destination (`/` or `/admin` if already admin).
4. **`ProfilePage.jsx` (`/account`)**:
   - Displays linked provider badge (`Google Connected` vs `Password Credential`), exposes `"Connect Google Account"` via `POST /api/auth/google/link/start` for authenticated local-password users (safe explicit linking).

---

## 6. Security & Regression Test Strategy (Steps 74–77)

- **Password Reset Suite (Unit + Integration)**: Registered vs unregistered vs Google-only identical public `200`, correct/wrong/expired/reused OTP, brute-force `5`-attempt lock (`429`), `60s` cooldown & send limit, cross-purpose email-verification OTP rejection, invalid/expired/reused reset grant, unchanged password rejection, password update (`bcrypt` 12), `password_changed_at` JWT invalidation, revoked `auth.sessions`/`auth.refresh_tokens`, Redis failure fail-closed `503`, BullMQ email failure resilience, and zero-OTP-in-logs/responses assertions.
- **Google OIDC Suite (Unit + Integration, Mocked Provider + Optional Live Sandbox)**: New Google customer (`role = 'customer'`), returning Google user, valid/invalid JWKS signature, wrong `aud`, wrong `iss`, expired token, `nonce` mismatch, missing/replayed/cross-browser `state`, `email_verified: false` rejection, existing local email collision -> `ACCOUNT_LINK_REQUIRED` (no takeover), explicit authenticated link flow + duplicate `('google', sub)` rejection, user cancellation, missing env creds handling, open-redirect allowlist check. *(Clearly distinguishes mocked OIDC tests from live Google sandbox verification.)*
- **Regression Matrix**: Existing registration, email OTP activation, password login, refresh rotation, logout/logout-all, DB RBAC, `/admin/*`, flash-sale reserve/checkout, and Razorpay Test Mode flows must continue passing with zero modifications to unrelated commerce/payment paths.

---

## 7. Step-by-Step Execution Sequence (Steps 74–77)

- **Step 74**: Forgot-password backend (`password-reset-otp.service.js`, Redis Lua scripts, purpose-bound HMAC, reset grants, `email.queue` / `email.worker` / `mailer` password-reset email, `/api/auth/password/{forgot,verify-otp,reset}`, `access.middleware.js` `password_changed_at` check, `users.security_events`, migration + unit & integration tests).
- **Step 75**: Backend Google OpenID Connect (`google-auth-library`, `users/003_oauth_identities.sql`, `google-oauth.service.js`, `/api/auth/google`, `/api/auth/google/callback`, `/api/auth/google/link/start`, shared `issueUserSession`, `env.js` & `.env.example`, unit & integration tests including invalid sig/issuer/audience/nonce/state/email_verified/collision linking).
- **Step 76**: Frontend UI integration (`LoginPage.jsx` `"Forgot password?"` + `"Continue with Google"`, `ForgotPasswordPage.jsx`, `GoogleCallbackPage.jsx`, `ProfilePage.jsx` `"Connect Google Account"` + password-less user badge cleanly, `auth.api.js`, `auth.context.jsx`, `validation.js`, client unit tests + `vite build`).
- **Step 77**: Full security, E2E browser, and regression test sweep across registration, login, email OTP, forgot-password, Google OIDC (distinguishing mocked/unit vs live Google sandbox if configured), RBAC, admin, cart, checkout, Razorpay Test Mode, and learning docs (`07-password-reset-and-email-otp.md`, `08-google-oauth-and-account-linking.md`, updated roadmap & engineering report).
