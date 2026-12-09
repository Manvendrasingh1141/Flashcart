# FlashCart Authentication Guide (`08`) — Google OpenID Connect & Safe Account Linking

> **Steps 75 & 76 Implementation Reference** — Official `google-auth-library` authorization code flow, PKCE S256, `state` + cookie binding, `nonce` & ID token validation, PostgreSQL identity mapping, and explicit anti-takeover linking.

---

## 1. OpenID Connect Security Architecture

Google authentication in FlashCart runs purely as a **server-side OpenID Connect authorization code flow** ([google-oauth.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/google-oauth.service.js)):

- Client secrets (`GOOGLE_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CALLBACK_URL`) reside strictly on the Express API server (`server/src/configs/env.js`). No client secret or client-side OIDC token decoding is trusted by the frontend.
- Scopes are restricted to `["openid", "email", "profile"]`.
- Every authorization start (`GET /api/auth/google` or authenticated `POST /api/auth/google/link/start`) generates:
  - CSPRNG `state` (32 bytes base64url), stored SHA-256 hashed in Redis (`auth:oauth:google:state:<sha256(state)>`, 10-minute TTL).
  - Browser-binding token `fc_oauth_tx` set in an `HttpOnly`, `SameSite=Lax`, `path=/api/auth/google` cookie (its SHA-256 digest is stored inside the Redis transaction record for CSRF mitigation).
  - Cryptographic `nonce` (validated against the ID token claim).
  - PKCE `S256` (`code_verifier` stored server-side in Redis, `code_challenge` sent to Google).
  - Target redirect validated strictly against `GOOGLE_ALLOWED_REDIRECT_URL` via `resolveSafeRedirectTarget()` to prevent open redirects.

---

## 2. Callback Verification & Single-Use Consumption

Inside [GoogleOAuthController.handleGoogleCallback](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/google-oauth.controller.js):

1. Clears `fc_oauth_tx` cookie immediately and inspects provider errors (`error=access_denied` -> `OAUTH_CANCELLED`).
2. Atomically reads and deletes the Redis transaction record in one Lua script ([oauth.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/oauth.script.js) — `CONSUME_OAUTH_STATE_SCRIPT`), preventing `state` replay attacks even under concurrent callback requests.
3. Validates timing-safe cookie binding (`sha256Hex(bindingCookie) === txPayload.binding_hash` -> `OAUTH_INVALID_STATE`).
4. Exchanges authorization code on the backend using `client.getToken({ code, codeVerifier, redirect_uri })`.
5. Calls `client.verifyIdToken({ idToken, audience: envConfig.GOOGLE_CLIENT_ID })` and explicitly asserts:
   - Valid cryptographic signature & expiration (`verifyIdToken`)
   - Issuer `iss` ∈ `{"https://accounts.google.com", "accounts.google.com"}`
   - Audience `aud === GOOGLE_CLIENT_ID`
   - Exact `nonce` match (`OAUTH_INVALID_NONCE`)
   - `email_verified === true` (`OAUTH_EMAIL_NOT_VERIFIED`) and valid non-empty `sub`.

---

## 3. PostgreSQL Schema & Anti-Takeover Linking Rules

Additive migration [004_oauth_identities.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/users/004_oauth_identities.sql):

- Alters `users.users.password_hash` to be nullable (preserving `CHECK (password_hash IS NULL OR length(password_hash) > 0)`), enabling passwordless Google sign-up users cleanly.
- Creates `users.oauth_identities` mapped by `(provider, provider_subject)` with two uniqueness invariants:
  - `uq_oauth_provider_subject UNIQUE (provider, provider_subject)` — a Google `sub` can belong to at most one FlashCart account.
  - `uq_oauth_user_provider UNIQUE (user_id, provider)` — a FlashCart user links at most one Google identity.

### Safe Linking Policy

1. **Returning Linked Google User**: Found directly by immutable `(provider = 'google', provider_subject = sub)` -> signs in via shared FlashCart `createSessionTx` / `finalizeSessionCookieAndCache` (`auth.sessions` + `auth.refresh_tokens` + `HttpOnly refreshToken` cookie).
2. **Unrecognized `sub` + Unused Email**: Creates a new active `customer` account inside a serializable/atomic transaction (`role = 'customer'` unconditionally), sets `password_hash = NULL`, inserts `users.oauth_identities`, and logs `oauth_google_signup` in `users.security_events`.
3. **Unrecognized `sub` + Existing Local Email (`ACCOUNT_LINK_REQUIRED`)**: **Blocked silently during login** to prevent pre-hijacking / account takeover if someone creates or compromises an unlinked account email. The existing owner must authenticate locally with their password first and click **"Connect Google Account"** on `/account` (`POST /api/auth/google/link/start`), which explicitly binds `expected_user_id` to the transaction and requires matching verified email.

---

## 4. Frontend Session Handoff (`Step 76`)

- Clicking **"Continue with Google"** on [LoginPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/LoginPage.jsx) navigates to `/api/auth/google?redirect=<safeRelativePath>`.
- After backend callback redirects to `/auth/google/callback?status=success&redirect=...` (with **no access token or secrets in the URL**), [GoogleCallbackPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/GoogleCallbackPage.jsx) uses a `StrictMode`-safe `startedRef` lock to invoke `completeOAuthLogin()`, minting an in-memory JWT via the `HttpOnly` `refreshToken` cookie and navigating to the sanitized destination.
- [ProfilePage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/customer/ProfilePage.jsx) displays `has_password` and `linked_providers` returned by `GET /api/auth/me` and lets authenticated users trigger `"Connect Google Account"`.
