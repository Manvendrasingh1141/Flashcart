# FlashCart Authentication Guide (`07`) — Email OTP Password Reset

> **Steps 74 & 76 Implementation Reference** — Purpose-bound 6-digit email OTP verification, single-use reset grants, atomic session revocation, and the light-editorial `/forgot-password` recovery journey.

---

## 1. Security Model & Non-Reuse Principles

FlashCart intentionally separates **Email Verification OTPs** from **Password Reset OTPs** at both the cryptographic and Redis storage layers:

1. **Purpose-Scoped Cryptographic Binding** ([otp.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/utils/otp.js)):
   - Email verification hashes `email-verification:v1:${userId}:${otp}` under `OTP_PEPPER` (`hashOtp`).
   - Password reset binds HMAC-SHA256 strictly to `{ purpose: "password_reset", userId, email, challengeId, otp }` (`hashScopedOtp`).
   - Even if an active verification OTP exists for a user, submitting it to `/api/auth/password/verify-otp` fails validation cleanly.
2. **Encrypted Transit for Async Delivery**:
   - Plaintext 6-digit OTPs (`generateOtp()`) are never stored in plain text inside Redis or logs.
   - [password-reset-otp.service.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/password-reset-otp.service.js) encrypts the OTP using AES-256-GCM (`encryptOtp`, unique 12-byte IV + authTag under `OTP_ENCRYPTION_KEY`) in `auth:pwd-reset:user:<userId>` alongside `auth:pwd-reset-delivery:<deliveryId>`, allowing the BullMQ [email.worker.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/workers/email.worker.js) consumer (`send-password-reset-email`) to decrypt, send HTML/text email, and purge the delivery envelope.

---

## 2. Three-Stage Backend Lifecycle (`POST /api/auth/password/*`)

All routes under [user.route.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/routes/user.route.js) are shielded by `authIpRateLimiter` plus dedicated identity/submission rate limiters:

### Stage 1 — `POST /api/auth/password/forgot` (`otpSendRateLimiter`)
- Handled by [PasswordResetController.forgotPassword](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/controllers/users/password-reset.controller.js) -> [PasswordResetService.requestPasswordReset](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/services/password-reset.service.js).
- **Account Enumeration Protection**: Unregistered, `pending_verification`, `suspended`, disabled, or passwordless OAuth-only emails return the identical generic `200` message (`GENERIC_FORGOT_PASSWORD_MESSAGE`) without triggering email delivery.
- **Challenge Policy (`REQUEST_RESET_OTP_SCRIPT`)** in [password-reset.script.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/redis-scripts/password-reset.script.js):
  - OTP TTL: **10 minutes** (`PASSWORD_RESET_OTP_TTL_MS = 600_000`)
  - Max attempts per challenge: **5** (`PASSWORD_RESET_MAX_ATTEMPTS = 5`)
  - Resend cooldown: **60 seconds** (`PASSWORD_RESET_RESEND_COOLDOWN_MS = 60_000`)
  - Max deliveries per challenge: **5** (`PASSWORD_RESET_MAX_DELIVERIES = 5`)
  - Fail-closed queue rollback: if initial BullMQ enqueue fails, `auth:pwd-reset:user:<userId>` is deleted and `503 EMAIL_DELIVERY_UNAVAILABLE` is raised.

### Stage 2 — `POST /api/auth/password/verify-otp` (`otpVerifyRateLimiter`)
- Atomically verifies the 6-digit OTP via `VERIFY_RESET_OTP_AND_ISSUE_GRANT_SCRIPT` in Redis:
  - Enforces expiration, attempt limits (locking on exhaustion with HTTP `429 OTP_ATTEMPTS_EXCEEDED`), and one-time consumption of the OTP challenge.
  - Issues an opaque cryptographically random single-use `resetToken` stored SHA-256 hashed (`auth:pwd-reset-grant:<grantHash>`) with a **10-minute** TTL (`PASSWORD_RESET_GRANT_TTL_MS`).
  - Records `password_reset_otp_verified` in `users.security_events` ([003_security_events.sql](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/schema/users/003_security_events.sql)).

### Stage 3 — `POST /api/auth/password/reset` (`passwordResetSubmitRateLimiter`)
- Enforces password length/confirmation matching and bcrypt's `72` UTF-8 byte boundary (`validateNewPasswordInput`).
- Atomically consumes the grant once via `CONSUME_RESET_GRANT_SCRIPT` (`400 INVALID_RESET_GRANT` on replay or expiry).
- Runs a single PostgreSQL `FOR UPDATE` transaction:
  - Rejects reusing the existing password (`bcrypt.compare` -> `400 PASSWORD_UNCHANGED`).
  - Hashes the new password with bcrypt (`BCRYPT_SALT_ROUNDS = 12`).
  - Updates `password_hash` and `password_changed_at = CURRENT_TIMESTAMP`.
  - Calls `revokeAllUserSessionsTx` to revoke all active `auth.sessions` (`revoke_reason = 'password_reset'`) and `auth.refresh_tokens`.
  - Appends `password_reset_completed` to `users.security_events`.
- Post-commit clears Redis `auth:session:*` & `auth:user:*` caches (`invalidateSessionCache`), clears any `refreshToken` cookie on the caller (`clearRefreshCookie`), and enforces `decoded.iat >= password_changed_at` inside [access.middleware.js](file:///Users/manvendrasingh/Desktop/FlashCart/server/src/middlewares/access.middleware.js) as a defense-in-depth safeguard.

---

## 3. Frontend UX & Token Hygiene (`Step 76`)

- [ForgotPasswordPage.jsx](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/pages/auth/ForgotPasswordPage.jsx) guides the customer cleanly across `email` -> `otp` (`60s` cooldown timer + `"Use another email"` escape hatch) -> `password` -> `success`.
- `resetToken` stays strictly in transient React component state (never persisted in `localStorage`, `sessionStorage`, or URL parameters) and is cleared immediately after submit.
- [client.js](file:///Users/manvendrasingh/Desktop/FlashCart/client/src/api/client.js) adds `"/api/auth/password/"` to `AUTH_NO_REFRESH_PATHS` so `401` errors on OTP endpoints never enter the single-flight refresh retry path.
