import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { validateEnv } from "../../src/configs/env.js";
import {
  GoogleOAuthService,
  resolveSafeRedirectTarget,
} from "../../src/services/google-oauth.service.js";
import pool from "../../src/configs/postgres.js";
import { closeRedisConnection } from "../../src/configs/redis.js";

test("Step 75 Unit — Google OIDC Config, Redirect Allowlist, PKCE/Nonce & Token Claims", async (t) => {
  t.after(async () => {
    await closeRedisConnection().catch(() => {});
    await pool.end().catch(() => {});
  });
  const baseProdEnv = {
    NODE_ENV: "production",
    PORT: "8080",
    REDIS_URL: "redis://redis:6379",
    POSTGRES_URL: "postgresql://user:pw@postgres:5432/flashcart",
    JWT_SECRET: "prod_super_secure_jwt_secret_123456",
    OTP_PEPPER: "prod_super_secure_pepper_abcdef_123456",
    OTP_ENCRYPTION_KEY: "prod_super_secure_aes_key_base64_123456",
    ADMIN_KEY: "prod_super_secure_admin_key_123456",
    PAYMENT_WEBHOOK_SECRET: "prod_whsec_live_secret_123456",
    SMTP_HOST: "smtp.sendgrid.net",
    SMTP_PORT: "587",
    SMTP_USER: "apikey",
    SMTP_PASSWORD: "sg_live_password",
    MAIL_FROM: "noreply@flashcart.com",
  };

  const validGoogleConfig = {
    NODE_ENV: "test",
    GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "GOCSPX-test-secret-only",
    GOOGLE_CALLBACK_URL: "http://localhost:3001/api/auth/google/callback",
    GOOGLE_ALLOWED_REDIRECT_URL: "http://localhost:5173,https://shop.flashcart.com",
  };

  await t.test("env validation allows empty Google creds or complete valid OAuth config, rejects partial config", () => {
    const clean = validateEnv(baseProdEnv);
    assert.strictEqual(clean.GOOGLE_CLIENT_ID, "");

    assert.throws(
      () =>
        validateEnv({
          ...baseProdEnv,
          GOOGLE_CLIENT_ID: "only-client-id",
        }),
      /must all be set together/
    );

    assert.throws(
      () =>
        validateEnv({
          ...baseProdEnv,
          GOOGLE_CLIENT_ID: "id",
          GOOGLE_CLIENT_SECRET: "sec",
          GOOGLE_CALLBACK_URL: "javascript:alert(1)",
        }),
      /http or https protocol/
    );

    const configured = validateEnv({
      ...baseProdEnv,
      ...validGoogleConfig,
      NODE_ENV: "production",
    });
    assert.strictEqual(configured.GOOGLE_CLIENT_ID, validGoogleConfig.GOOGLE_CLIENT_ID);
  });

  await t.test("resolveSafeRedirectTarget enforces strict allowlist and rejects open redirects", () => {
    const safeRel = resolveSafeRedirectTarget("/account?tab=security", validGoogleConfig);
    assert.deepStrictEqual(safeRel, {
      origin: "http://localhost:5173",
      path: "/account?tab=security",
    });

    const safeAbs = resolveSafeRedirectTarget("https://shop.flashcart.com/checkout", validGoogleConfig);
    assert.deepStrictEqual(safeAbs, {
      origin: "https://shop.flashcart.com",
      path: "/checkout",
    });

    assert.throws(() => resolveSafeRedirectTarget("//evil.com/phish", validGoogleConfig), /Invalid redirect/);
    assert.throws(() => resolveSafeRedirectTarget("/\\evil.com", validGoogleConfig), /Invalid redirect/);
    assert.throws(() => resolveSafeRedirectTarget("https://evil.com/steal", validGoogleConfig), /not in allowlist/);
    assert.throws(
      () => resolveSafeRedirectTarget("http://localhost:5173@evil.com/steal", validGoogleConfig),
      /not in allowlist|Invalid/
    );
    assert.throws(() => resolveSafeRedirectTarget("javascript:alert(1)", validGoogleConfig), /not in allowlist/);
  });

  await t.test("initiateAuthorization requires configured Google creds, sets S256 PKCE, nonce, state, and fails closed if Redis down", async () => {
    await assert.rejects(
      () =>
        GoogleOAuthService.initiateAuthorization({
          envConfig: { NODE_ENV: "test", GOOGLE_ALLOWED_REDIRECT_URL: "http://localhost:5173" },
        }),
      (err) => err.statusCode === 503 && err.code === "GOOGLE_OAUTH_NOT_CONFIGURED"
    );

    await assert.rejects(
      () =>
        GoogleOAuthService.initiateAuthorization({
          envConfig: validGoogleConfig,
          redis: {
            async set() {
              throw new Error("Redis connection refused");
            },
          },
        }),
      (err) => err.statusCode === 503 && err.code === "OAUTH_STATE_STORE_UNAVAILABLE"
    );

    const storedEntries = new Map();
    const fakeRedis = {
      async set(k, v) {
        storedEntries.set(k, JSON.parse(v));
        return "OK";
      },
    };
    const capturedAuthOpts = [];
    const fakeOAuthClient = {
      generateAuthUrl(opts) {
        capturedAuthOpts.push(opts);
        return `https://accounts.google.com/o/oauth2/v2/auth?state=${opts.state}`;
      },
    };

    const res = await GoogleOAuthService.initiateAuthorization({
      mode: "login",
      redirectTo: "/products",
      envConfig: validGoogleConfig,
      redis: fakeRedis,
      oauthClient: fakeOAuthClient,
    });

    assert.ok(res.authorizeUrl.startsWith("https://accounts.google.com/o/oauth2/v2/auth"));
    assert.ok(res.txBindingToken.length >= 24);
    assert.strictEqual(capturedAuthOpts.length, 1);

    const opts = capturedAuthOpts[0];
    assert.deepStrictEqual(opts.scope, ["openid", "email", "profile"]);
    assert.strictEqual(opts.code_challenge_method, "S256");

    const stored = [...storedEntries.values()][0];
    const expectedChallenge = crypto
      .createHash("sha256")
      .update(stored.code_verifier)
      .digest("base64url");
    assert.strictEqual(opts.code_challenge, expectedChallenge);
    assert.strictEqual(opts.nonce, stored.nonce);
  });

  await t.test("handleCallback rejects invalid signature, wrong audience, wrong issuer, expired exp, bad nonce, and unverified email", async () => {
    async function runWithMockPayload({ verifyThrows = false, payloadOverrides = {} }) {
      const nonce = "expected-nonce-123456";
      const cookie = "tx-cookie-123456789012345678";
      const stateRecord = {
        purpose: "login",
        expected_user_id: null,
        nonce,
        code_verifier: "verifier-1234567890",
        redirect_origin: "http://localhost:5173",
        redirect_path: "/",
        binding_hash: crypto.createHash("sha256").update(cookie).digest("hex"),
      };
      const fakeRedis = {
        async eval() {
          return [1, JSON.stringify(stateRecord)];
        },
      };
      const fakeOAuth = {
        async getToken() {
          return { tokens: { id_token: "mock.jwt.token" } };
        },
        async verifyIdToken() {
          if (verifyThrows) {
            throw new Error("Invalid token signature");
          }
          return {
            getPayload: () => ({
              iss: "https://accounts.google.com",
              aud: validGoogleConfig.GOOGLE_CLIENT_ID,
              exp: Math.floor(Date.now() / 1000) + 300,
              nonce,
              sub: "google-sub-123",
              email: "user@gmail.com",
              email_verified: true,
              name: "Google User",
              ...payloadOverrides,
            }),
          };
        },
      };

      return GoogleOAuthService.handleCallback({
        code: "auth-code-abc",
        state: "state-abc",
        bindingCookie: cookie,
        envConfig: validGoogleConfig,
        redis: fakeRedis,
        oauthClient: fakeOAuth,
        dbPool: {
          connect() {
            throw new Error("DB must not be touched on rejected OIDC token");
          },
        },
      });
    }

    const sigFail = await runWithMockPayload({ verifyThrows: true });
    assert.strictEqual(sigFail.outcome, "error");
    assert.strictEqual(sigFail.code, "OAUTH_INVALID_TOKEN");

    const badAud = await runWithMockPayload({ payloadOverrides: { aud: "wrong-client-id" } });
    assert.strictEqual(badAud.code, "OAUTH_INVALID_TOKEN");

    const badIss = await runWithMockPayload({ payloadOverrides: { iss: "https://evil.example.com" } });
    assert.strictEqual(badIss.code, "OAUTH_INVALID_TOKEN");

    const expired = await runWithMockPayload({
      payloadOverrides: { exp: Math.floor(Date.now() / 1000) - 60 },
    });
    assert.strictEqual(expired.code, "OAUTH_INVALID_TOKEN");

    const badNonce = await runWithMockPayload({ payloadOverrides: { nonce: "attacker-nonce" } });
    assert.strictEqual(badNonce.code, "OAUTH_INVALID_NONCE");

    const unverifiedEmail = await runWithMockPayload({ payloadOverrides: { email_verified: false } });
    assert.strictEqual(unverifiedEmail.code, "OAUTH_EMAIL_NOT_VERIFIED");
  });
});
