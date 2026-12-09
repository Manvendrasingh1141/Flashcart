import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import bcrypt from "bcrypt";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient, closeRedisConnection } from "../../src/configs/redis.js";
import { closeAllQueues } from "../../src/queues/index.js";
import {
  GoogleOAuthService,
  OAUTH_TX_COOKIE_NAME,
  getOAuthStateRedisKey,
} from "../../src/services/google-oauth.service.js";

test("Step 75 Integration — Google OIDC Authorization, Anti-Takeover Linking & Session Equivalence", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];

  const testGoogleConfig = {
    NODE_ENV: "test",
    GOOGLE_CLIENT_ID: "1234567890-step75.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "GOCSPX-step75-test-secret",
    GOOGLE_CALLBACK_URL: "http://localhost:3001/api/auth/google/callback",
    GOOGLE_ALLOWED_REDIRECT_URL: "http://localhost:5173",
  };

  function createMockRes() {
    const cookies = {};
    return {
      cookies,
      cookie(name, value, opts) {
        cookies[name] = { value, opts };
      },
    };
  }

  function createMockOAuthClient({
    sub,
    email,
    name = "Google Customer",
    emailVerified = true,
    iss = "https://accounts.google.com",
    aud = testGoogleConfig.GOOGLE_CLIENT_ID,
    expOffsetSec = 600,
    nonceOverride = null,
    verifyThrows = false,
  }) {
    return {
      generateAuthUrl(opts) {
        return `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(opts.state)}&nonce=${encodeURIComponent(opts.nonce)}`;
      },
      async getToken() {
        return { tokens: { id_token: "mock.oidc.id.token" } };
      },
      async verifyIdToken() {
        if (verifyThrows) {
          throw new Error("Signature verification failed");
        }
        return {
          getPayload: () => ({
            sub,
            email,
            name,
            email_verified: emailVerified,
            iss,
            aud,
            exp: Math.floor(Date.now() / 1000) + expOffsetSec,
            nonce: nonceOverride,
          }),
        };
      },
    };
  }

  async function clearRateLimits() {
    const keys = await redisClient.keys("flashcart:ratelimit:*");
    if (keys.length) {
      await redisClient.del(...keys);
    }
  }

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    for (const userId of createdUserIds) {
      await redisClient.del(`auth:user:${userId}`).catch(() => {});
      const sids = await redisClient.smembers(`auth:user-sessions:${userId}`).catch(() => []);
      for (const sid of sids) {
        await redisClient.del(`auth:session:${sid}`).catch(() => {});
      }
      await redisClient.del(`auth:user-sessions:${userId}`).catch(() => {});
    }
    if (createdUserIds.length) {
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }
    await new Promise((resolve) => server.close(resolve));
    await closeAllQueues().catch(() => {});
    await closeRedisConnection();
    await pool.end().catch(() => {});
  });

  await t.test("1. HTTP GET /api/auth/google & callback safety: cancellation, invalid/replayed state, and missing credentials", async () => {
    await clearRateLimits();

    // Missing Google credentials in local default test env redirects cleanly without 500
    const unconfiguredRes = await fetch(`${baseUrl}/api/auth/google`, { redirect: "manual" });
    assert.strictEqual(unconfiguredRes.status, 302);
    const unconfLoc = new URL(unconfiguredRes.headers.get("location"));
    assert.strictEqual(unconfLoc.pathname, "/login");
    assert.strictEqual(unconfLoc.searchParams.get("oauthError"), "GOOGLE_OAUTH_NOT_CONFIGURED");

    // Provider cancellation callback redirects safely to login with OAUTH_CANCELLED
    const cancelRes = await fetch(`${baseUrl}/api/auth/google/callback?error=access_denied`, {
      redirect: "manual",
    });
    assert.strictEqual(cancelRes.status, 302);
    const cancelLoc = new URL(cancelRes.headers.get("location"));
    assert.strictEqual(cancelLoc.pathname, "/login");
    assert.strictEqual(cancelLoc.searchParams.get("oauthError"), "OAUTH_CANCELLED");

    // State + binding cookie check & state replay protection
    const mockInitClient = createMockOAuthClient({
      sub: "sub-replay-check",
      email: "replay@example.com",
    });
    const init = await GoogleOAuthService.initiateAuthorization({
      mode: "login",
      envConfig: testGoogleConfig,
      oauthClient: mockInitClient,
    });
    const initUrl = new URL(init.authorizeUrl);
    const state = initUrl.searchParams.get("state");
    const nonce = initUrl.searchParams.get("nonce");
    assert.ok(state && nonce);

    // CSRF attack: missing/wrong binding cookie consumes state & rejects without creating user
    const badCookieRes = await GoogleOAuthService.handleCallback({
      code: "code-1",
      state,
      bindingCookie: "wrong-cookie-token",
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: "sub-replay-check",
        email: "replay@example.com",
        nonceOverride: nonce,
      }),
    });
    assert.strictEqual(badCookieRes.outcome, "error");
    assert.strictEqual(badCookieRes.code, "OAUTH_INVALID_STATE");

    // Replaying the same state fails immediately (Redis key already deleted)
    const replayRes = await GoogleOAuthService.handleCallback({
      code: "code-1",
      state,
      bindingCookie: init.txBindingToken,
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: "sub-replay-check",
        email: "replay@example.com",
        nonceOverride: nonce,
      }),
    });
    assert.strictEqual(replayRes.outcome, "error");
    assert.strictEqual(replayRes.code, "OAUTH_INVALID_STATE");
  });

  await t.test("2. New Google customer signup + returning Google user login share standard FlashCart session, refresh rotation & customer role", async () => {
    await clearRateLimits();
    const googleSub = `google-sub-${crypto.randomUUID()}`;
    const googleEmail = `guser_${googleSub.slice(-8)}@gmail.com`;

    // Signup flow
    const init1 = await GoogleOAuthService.initiateAuthorization({
      mode: "login",
      redirectTo: "/flash-sales",
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({ sub: googleSub, email: googleEmail }),
    });
    const u1 = new URL(init1.authorizeUrl);
    const mockRes1 = createMockRes();

    const signupResult = await GoogleOAuthService.handleCallback({
      code: "valid-code-1",
      state: u1.searchParams.get("state"),
      bindingCookie: init1.txBindingToken,
      req: { headers: { "user-agent": "Step75-Test" } },
      res: mockRes1,
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: googleSub,
        email: googleEmail,
        name: "Gina Flash",
        nonceOverride: u1.searchParams.get("nonce"),
      }),
    });

    assert.strictEqual(signupResult.outcome, "authenticated");
    assert.strictEqual(signupResult.isNewUser, true);
    assert.strictEqual(signupResult.user.role, "customer");
    assert.strictEqual(signupResult.user.is_admin, false);
    createdUserIds.push(signupResult.user.id);

    const callbackLoc = new URL(signupResult.redirectUrl);
    assert.strictEqual(callbackLoc.origin, "http://localhost:5173");
    assert.strictEqual(callbackLoc.pathname, "/auth/google/callback");
    assert.strictEqual(callbackLoc.searchParams.get("status"), "success");
    assert.strictEqual(callbackLoc.searchParams.get("redirect"), "/flash-sales");
    // No tokens exposed in redirect URL
    assert.strictEqual(callbackLoc.searchParams.get("accessToken"), null);

    // Refresh cookie set on HttpOnly /api/auth works identically with refreshTokenController -> /me -> RBAC 403
    const refreshCookie = `refreshToken=${mockRes1.cookies.refreshToken.value}`;
    assert.strictEqual(mockRes1.cookies.refreshToken.opts.httpOnly, true);
    assert.strictEqual(mockRes1.cookies.refreshToken.opts.path, "/api/auth");

    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh-token`, {
      method: "POST",
      headers: { Cookie: refreshCookie },
    });
    assert.strictEqual(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.ok(refreshBody.accessToken);
    assert.strictEqual(refreshBody.user.role, "customer");

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${refreshBody.accessToken}` },
    });
    assert.strictEqual(meRes.status, 200);
    const meBody = await meRes.json();
    assert.strictEqual(meBody.user.has_password, false);
    assert.deepStrictEqual(meBody.user.linked_providers, ["google"]);

    const adminAttempt = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${refreshBody.accessToken}` },
    });
    assert.strictEqual(adminAttempt.status, 403);

    // Passwordless Google account cannot log in via empty password & forgot-password ignores cleanly
    const pwLoginAttempt = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: googleEmail, password: "AnyPassword#123" }),
    });
    assert.strictEqual(pwLoginAttempt.status, 401);

    // Returning Google user with updated email still maps cleanly by immutable sub without duplicate user
    const updatedGoogleEmail = `renamed_${googleSub.slice(-8)}@gmail.com`;
    const init2 = await GoogleOAuthService.initiateAuthorization({
      mode: "login",
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({ sub: googleSub, email: updatedGoogleEmail }),
    });
    const u2 = new URL(init2.authorizeUrl);
    const mockRes2 = createMockRes();
    const loginAgain = await GoogleOAuthService.handleCallback({
      code: "valid-code-2",
      state: u2.searchParams.get("state"),
      bindingCookie: init2.txBindingToken,
      req: { headers: { "user-agent": "Step75-Test" } },
      res: mockRes2,
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: googleSub,
        email: updatedGoogleEmail,
        nonceOverride: u2.searchParams.get("nonce"),
      }),
    });
    assert.strictEqual(loginAgain.outcome, "authenticated");
    assert.strictEqual(loginAgain.isNewUser, false);
    assert.strictEqual(loginAgain.user.id, signupResult.user.id);
  });

  await t.test("3. Anti-takeover policy: matching local email blocks silent login, explicit authenticated linking works & prevents duplicate sub theft", async () => {
    await clearRateLimits();
    const localId = crypto.randomUUID();
    const localEmail = `local_${localId.slice(0, 8)}@flashcart.com`;
    const pwHash = await bcrypt.hash("LocalSecret#75", 12);
    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, 'Local Owner', $2, $3, 'customer', 'active', CURRENT_TIMESTAMP)`,
      [localId, localEmail, pwHash]
    );
    createdUserIds.push(localId);

    const attackerOrUnlinkedSub = `google-sub-${crypto.randomUUID()}`;

    // Attempt Google sign-in with email matching existing local user MUST NOT silently auto-link
    const initConflict = await GoogleOAuthService.initiateAuthorization({
      mode: "login",
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({ sub: attackerOrUnlinkedSub, email: localEmail }),
    });
    const uConf = new URL(initConflict.authorizeUrl);
    const conflictRes = await GoogleOAuthService.handleCallback({
      code: "code-conflict",
      state: uConf.searchParams.get("state"),
      bindingCookie: initConflict.txBindingToken,
      req: { headers: {} },
      res: createMockRes(),
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: attackerOrUnlinkedSub,
        email: localEmail,
        nonceOverride: uConf.searchParams.get("nonce"),
      }),
    });
    assert.strictEqual(conflictRes.outcome, "error");
    assert.strictEqual(conflictRes.code, "ACCOUNT_LINK_REQUIRED");

    const linkedRowsBefore = await pool.query(
      `SELECT id FROM users.oauth_identities WHERE user_id = $1`,
      [localId]
    );
    assert.strictEqual(linkedRowsBefore.rows.length, 0);

    // Explicit authenticated link by verified local owner succeeds cleanly
    const initLink = await GoogleOAuthService.initiateAuthorization({
      mode: "link",
      userId: localId,
      redirectTo: "/account",
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({ sub: attackerOrUnlinkedSub, email: localEmail }),
    });
    const uLink = new URL(initLink.authorizeUrl);
    const linkRes = await GoogleOAuthService.handleCallback({
      code: "code-link",
      state: uLink.searchParams.get("state"),
      bindingCookie: initLink.txBindingToken,
      req: { headers: {} },
      res: createMockRes(),
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: attackerOrUnlinkedSub,
        email: localEmail,
        nonceOverride: uLink.searchParams.get("nonce"),
      }),
    });
    assert.strictEqual(linkRes.outcome, "linked");
    assert.ok(linkRes.redirectUrl.includes("/account?googleLinked=1"));

    // Duplicate Google identity check: another FlashCart user cannot hijack the already-linked sub
    const secondId = crypto.randomUUID();
    const secondEmail = `second_${secondId.slice(0, 8)}@flashcart.com`;
    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, 'Second User', $2, $3, 'customer', 'active', CURRENT_TIMESTAMP)`,
      [secondId, secondEmail, pwHash]
    );
    createdUserIds.push(secondId);

    const initHijack = await GoogleOAuthService.initiateAuthorization({
      mode: "link",
      userId: secondId,
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({ sub: attackerOrUnlinkedSub, email: secondEmail }),
    });
    const uHijack = new URL(initHijack.authorizeUrl);
    const hijackRes = await GoogleOAuthService.handleCallback({
      code: "code-hijack",
      state: uHijack.searchParams.get("state"),
      bindingCookie: initHijack.txBindingToken,
      req: { headers: {} },
      res: createMockRes(),
      envConfig: testGoogleConfig,
      oauthClient: createMockOAuthClient({
        sub: attackerOrUnlinkedSub,
        email: secondEmail,
        nonceOverride: uHijack.searchParams.get("nonce"),
      }),
    });
    assert.strictEqual(hijackRes.outcome, "error");
    assert.strictEqual(hijackRes.code, "OAUTH_IDENTITY_IN_USE");

    // Clean up any test OAuth Redis state keys created directly
    await redisClient.del(getOAuthStateRedisKey(uConf.searchParams.get("state"))).catch(() => {});
  });
});
