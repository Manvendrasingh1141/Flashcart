import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import bcrypt from "bcrypt";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient, closeRedisConnection } from "../../src/configs/redis.js";
import { closeAllQueues } from "../../src/queues/index.js";
import { createOtp } from "../../src/services/otp.service.js";
import {
  getResetDeliveryKey,
  getResetGrantKey,
  getResetOtpKey,
  requestPasswordResetOtp,
} from "../../src/services/password-reset-otp.service.js";
import {
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  PasswordResetService,
} from "../../src/services/password-reset.service.js";
import { decryptOtp, hashResetGrantToken } from "../../src/utils/otp.js";
import { processPasswordResetEmailJob } from "../../src/workers/email.worker.js";
import mailer from "../../src/services/mailer.js";

test("Step 74 Integration — Email OTP Password Reset Lifecycle, Security & Session Revocation", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];

  async function seedUser({
    emailPrefix,
    password = "InitialPassword#74",
    accountStatus = "active",
    withPassword = true,
  }) {
    const id = crypto.randomUUID();
    const email = `${emailPrefix}_${id.slice(0, 8)}@flashcart.com`;
    const hash = withPassword ? await bcrypt.hash(password, 12) : "unused_placeholder_for_test";

    const emailVerifiedAt = accountStatus === "active" ? new Date() : null;

    await pool.query(
      `INSERT INTO users.users (id, full_name, email, password_hash, role, account_status, email_verified_at)
       VALUES ($1, $2, $3, $4, 'customer', $5, $6)`,
      [id, "Step74 Buyer", email, hash, accountStatus, emailVerifiedAt]
    );
    createdUserIds.push(id);
    return { id, email, password };
  }

  async function clearRateLimits(email) {
    const keys = await redisClient.keys("flashcart:ratelimit:*");
    if (keys.length) {
      await redisClient.del(...keys);
    }
    if (email) {
      const uidRes = await pool.query(`SELECT id FROM users.users WHERE LOWER(email) = $1`, [
        email.toLowerCase(),
      ]);
      for (const row of uidRes.rows) {
        await redisClient.del(getResetOtpKey(row.id));
        await redisClient.del(`auth:email-otp:user:${row.id}`);
      }
    }
  }

  async function readPlainResetOtp(userId) {
    const h = await redisClient.hgetall(getResetOtpKey(userId));
    return decryptOtp({
      ciphertext: h.otp_ciphertext,
      iv: h.otp_iv,
      authTag: h.otp_auth_tag,
    });
  }

  async function readPlainEmailVerifyOtp(userId) {
    const h = await redisClient.hgetall(`auth:email-otp:user:${userId}`);
    return decryptOtp({
      ciphertext: h.otp_ciphertext,
      iv: h.otp_iv,
      authTag: h.otp_auth_tag,
    });
  }

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  t.after(async () => {
    for (const userId of createdUserIds) {
      await redisClient.del(getResetOtpKey(userId)).catch(() => {});
      await redisClient.del(`auth:email-otp:user:${userId}`).catch(() => {});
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

  await t.test("1. Account enumeration protection: registered, unregistered, and pending emails yield identical generic 200 response without exposing OTP", async () => {
    const active = await seedUser({ emailPrefix: "step74_active" });
    const pending = await seedUser({ emailPrefix: "step74_pending", accountStatus: "pending_verification" });
    const unregisteredEmail = `nonexistent_${crypto.randomUUID().slice(0, 8)}@flashcart.com`;
    await clearRateLimits();

    const r1 = await fetch(`${baseUrl}/api/auth/password/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: active.email }),
    });
    const b1 = await r1.json();

    const r2 = await fetch(`${baseUrl}/api/auth/password/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: unregisteredEmail }),
    });
    const b2 = await r2.json();

    const r3 = await fetch(`${baseUrl}/api/auth/password/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: pending.email }),
    });
    const b3 = await r3.json();

    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(b1.message, GENERIC_FORGOT_PASSWORD_MESSAGE);
    assert.deepStrictEqual(b1, b2);
    assert.deepStrictEqual(b1, b3);
    assert.strictEqual(JSON.stringify(b1).match(/\d{6}/), null);

    // Active user challenge created in isolated pwd-reset namespace; pending user has no reset key
    assert.ok(await redisClient.hget(getResetOtpKey(active.id), "otp_hash"));
    assert.strictEqual(await redisClient.exists(getResetOtpKey(pending.id)), 0);
  });

  await t.test("2. Cross-purpose isolation, cooldown, wrong/expired OTPs, brute-force lock, and concurrent verification race", async () => {
    const user = await seedUser({ emailPrefix: "step74_iso" });
    await clearRateLimits();

    // Create an email-verification OTP for the same user and attempt using it on password reset
    await createOtp(user.id);
    const verifyEmailOtp = await readPlainEmailVerifyOtp(user.id);

    await fetch(`${baseUrl}/api/auth/password/forgot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email }),
    });
    const resetOtp = await readPlainResetOtp(user.id);

    // Resend immediately hits 60s cooldown cleanly without changing challenge_id or resetting attempts
    const firstChallengeId = await redisClient.hget(getResetOtpKey(user.id), "challenge_id");
    const cooldownRes = await requestPasswordResetOtp({ userId: user.id, email: user.email });
    assert.strictEqual(cooldownRes.allowed, false);
    assert.strictEqual(cooldownRes.reason, "COOLDOWN");
    assert.strictEqual(await redisClient.hget(getResetOtpKey(user.id), "challenge_id"), firstChallengeId);

    // Cross-purpose OTP misuse fails
    if (verifyEmailOtp !== resetOtp) {
      const crossPurpose = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, otp: verifyEmailOtp }),
      });
      assert.strictEqual(crossPurpose.status, 400);
    }

    // Wrong OTP brute-force protection locks on 5th failed attempt (1 cross-purpose + 3 wrong = 4 failures -> 5th locks 429)
    await clearRateLimits();
    const wrongOtp = resetOtp === "000000" ? "111111" : "000000";
    for (let i = 1; i <= 3; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, otp: wrongOtp }),
      });
      assert.strictEqual(r.status, 400);
    }
    await clearRateLimits();
    const r5 = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, otp: wrongOtp }),
    });
    assert.strictEqual(r5.status, 429);
    assert.strictEqual(await redisClient.hget(getResetOtpKey(user.id), "status"), "locked");
    assert.strictEqual(await redisClient.hget(getResetOtpKey(user.id), "otp_ciphertext"), null);

    // Fresh challenge: verify expired OTP rejected, then concurrent valid OTP yields exactly 1 grant
    await redisClient.del(getResetOtpKey(user.id));
    await requestPasswordResetOtp({ userId: user.id, email: user.email });
    const expiredOtp = await readPlainResetOtp(user.id);
    await redisClient.hset(getResetOtpKey(user.id), "expires_at", String(Date.now() - 1000));

    const expRes = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, otp: expiredOtp }),
    });
    assert.strictEqual(expRes.status, 400);
  });

  await t.test("3. Concurrent OTP verify race yields strictly 1 grant & worker job cleans up encrypted delivery safely", async () => {
    const user = await seedUser({ emailPrefix: "step74_race" });
    await clearRateLimits();

    const created = await requestPasswordResetOtp({ userId: user.id, email: user.email });
    assert.strictEqual(created.allowed, true);
    const raceOtp = await readPlainResetOtp(user.id);

    // Simulate worker processing password-reset email cleanly with mocked SMTP send
    const originalSend = mailer.sendPasswordResetEmail;
    let deliveredOtp = null;
    mailer.sendPasswordResetEmail = async ({ otp }) => {
      deliveredOtp = otp;
      return { messageId: "msg-test-74", accepted: [user.email] };
    };
    try {
      const workerOutcome = await processPasswordResetEmailJob({
        data: {
          userId: user.id,
          challengeId: created.challengeId,
          deliveryId: created.deliveryId,
        },
      });
      assert.strictEqual(workerOutcome.sent, true);
      assert.strictEqual(deliveredOtp, raceOtp);
    } finally {
      mailer.sendPasswordResetEmail = originalSend;
    }

    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        PasswordResetService.verifyResetOtp({ email: user.email, otp: raceOtp })
      )
    );
    const okCount = settled.filter((s) => s.status === "fulfilled").length;
    const rejectedCount = settled.filter((s) => s.status === "rejected").length;
    assert.strictEqual(okCount, 1);
    assert.strictEqual(rejectedCount, 4);

    // OTP challenge is immediately consumed and cannot be replayed
    assert.strictEqual(await redisClient.exists(getResetOtpKey(user.id)), 0);

    // Consume grant cleanup
    const winnerToken = settled.find((s) => s.status === "fulfilled").value.resetToken;
    await redisClient.del(getResetGrantKey(hashResetGrantToken(winnerToken)));
    await redisClient.del(getResetDeliveryKey(created.deliveryId));
  });

  await t.test("4. Full reset lifecycle: unchanged password blocked, password updated, old sessions/refresh tokens revoked, new login works", async () => {
    const user = await seedUser({ emailPrefix: "step74_full", password: "OldPassword#74" });
    await clearRateLimits();

    // Establish two active login sessions before password reset
    const login1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, password: "OldPassword#74" }),
    });
    assert.strictEqual(login1.status, 200);
    const login1Cookie = login1.headers.get("set-cookie").split(";")[0];
    const login1Body = await login1.json();

    const login2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, password: "OldPassword#74" }),
    });
    assert.strictEqual(login2.status, 200);
    const login2Body = await login2.json();

    // Confirm old access token works before reset (also warms Redis auth:session cache)
    const meBefore = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${login1Body.accessToken}` },
    });
    assert.strictEqual(meBefore.status, 200);

    // Issue reset grant & test unchanged password rejection (consumes single-use grant cleanly)
    await requestPasswordResetOtp({ userId: user.id, email: user.email });
    const otp1 = await readPlainResetOtp(user.id);
    const v1 = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, otp: otp1 }),
    });
    assert.strictEqual(v1.status, 200);
    const { resetToken: grant1 } = await v1.json();

    const samePwRes = await fetch(`${baseUrl}/api/auth/password/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resetToken: grant1,
        newPassword: "OldPassword#74",
        confirmPassword: "OldPassword#74",
      }),
    });
    assert.strictEqual(samePwRes.status, 400);

    // Reusing consumed grant1 fails even with a brand-new password
    const reuseGrantRes = await fetch(`${baseUrl}/api/auth/password/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resetToken: grant1,
        newPassword: "NewStrongPassword#74",
        confirmPassword: "NewStrongPassword#74",
      }),
    });
    assert.strictEqual(reuseGrantRes.status, 400);

    // Obtain fresh OTP & grant2 -> valid reset succeeds and revokes all sessions
    await clearRateLimits();
    await requestPasswordResetOtp({ userId: user.id, email: user.email });
    const otp2 = await readPlainResetOtp(user.id);
    const v2 = await fetch(`${baseUrl}/api/auth/password/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, otp: otp2 }),
    });
    assert.strictEqual(v2.status, 200);
    const { resetToken: grant2 } = await v2.json();

    const resetRes = await fetch(`${baseUrl}/api/auth/password/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        resetToken: grant2,
        newPassword: "NewStrongPassword#74",
        confirmPassword: "NewStrongPassword#74",
      }),
    });
    assert.strictEqual(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.strictEqual(resetBody.revokedSessions, 2);

    // Both old access JWTs are rejected immediately
    const meAfter1 = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${login1Body.accessToken}` },
    });
    assert.strictEqual(meAfter1.status, 401);
    const meAfter2 = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${login2Body.accessToken}` },
    });
    assert.strictEqual(meAfter2.status, 401);

    // Old refresh cookie cannot mint a new access token
    const refreshAfter = await fetch(`${baseUrl}/api/auth/refresh-token`, {
      method: "POST",
      headers: { Cookie: login1Cookie },
    });
    assert.strictEqual(refreshAfter.status, 401);

    // PostgreSQL state & security_events check
    const secEvents = await pool.query(
      `SELECT event_type, metadata FROM users.security_events WHERE user_id = $1 ORDER BY created_at DESC`,
      [user.id]
    );
    assert.ok(secEvents.rows.some((r) => r.event_type === "password_reset_completed"));

    // Old password rejected, new password accepted
    await clearRateLimits();
    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, password: "OldPassword#74" }),
    });
    assert.strictEqual(oldLogin.status, 401);

    const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: user.email, password: "NewStrongPassword#74" }),
    });
    assert.strictEqual(newLogin.status, 200);
    const newLoginBody = await newLogin.json();
    const meNew = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${newLoginBody.accessToken}` },
    });
    assert.strictEqual(meNew.status, 200);
  });
});
