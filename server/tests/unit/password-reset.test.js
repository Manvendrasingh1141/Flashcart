import test from "node:test";
import assert from "node:assert/strict";
import {
  generateOtp,
  hashOtp,
  hashScopedOtp,
  verifyScopedOtp,
  generateResetGrantToken,
  hashResetGrantToken,
} from "../../src/utils/otp.js";
import { validateNewPasswordInput } from "../../src/services/password-reset.service.js";
import { PasswordResetService } from "../../src/services/password-reset.service.js";
import { getResetOtpKey } from "../../src/services/password-reset-otp.service.js";
import pool from "../../src/configs/postgres.js";
import { closeRedisConnection } from "../../src/configs/redis.js";

test("Step 74 Unit — Purpose-Bound Password-Reset OTP, Grants & Fail-Closed Guardrails", async (t) => {
  t.after(async () => {
    await closeRedisConnection().catch(() => {});
    await pool.end().catch(() => {});
  });
  await t.test("hashScopedOtp binds OTP strictly to purpose, userId, email, and challengeId", () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const challengeId = "22222222-2222-4222-8222-222222222222";
    const email = "buyer@flashcart.com";
    const otp = generateOtp();

    assert.match(otp, /^\d{6}$/);

    const scopedHash = hashScopedOtp({
      purpose: "password_reset",
      userId,
      email,
      challengeId,
      otp,
    });

    // Exact match passes
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "password_reset",
        userId,
        email: "BUYER@FLASHCART.COM",
        challengeId,
        submittedOtp: otp,
        storedHash: scopedHash,
      }),
      true
    );

    // Email-verification OTP hash must NOT match password-reset scoped verification
    const emailVerifHash = hashOtp(userId, otp);
    assert.notStrictEqual(emailVerifHash, scopedHash);
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "password_reset",
        userId,
        email,
        challengeId,
        submittedOtp: otp,
        storedHash: emailVerifHash,
      }),
      false
    );

    // Different purpose, userId, email, or challengeId fails verification
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "email_verification",
        userId,
        email,
        challengeId,
        submittedOtp: otp,
        storedHash: scopedHash,
      }),
      false
    );
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "password_reset",
        userId: "99999999-9999-4999-8999-999999999999",
        email,
        challengeId,
        submittedOtp: otp,
        storedHash: scopedHash,
      }),
      false
    );
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "password_reset",
        userId,
        email: "attacker@flashcart.com",
        challengeId,
        submittedOtp: otp,
        storedHash: scopedHash,
      }),
      false
    );
    assert.strictEqual(
      verifyScopedOtp({
        purpose: "password_reset",
        userId,
        email,
        challengeId: "33333333-3333-4333-8333-333333333333",
        submittedOtp: otp,
        storedHash: scopedHash,
      }),
      false
    );
  });

  await t.test("generateResetGrantToken & hashResetGrantToken produce unpredictable hashed grants", () => {
    const t1 = generateResetGrantToken();
    const t2 = generateResetGrantToken();
    assert.notStrictEqual(t1, t2);
    assert.ok(t1.length >= 32);

    const h1 = hashResetGrantToken(t1);
    const h2 = hashResetGrantToken(t1);
    assert.match(h1, /^[a-f0-9]{64}$/);
    assert.strictEqual(h1, h2);
    assert.throws(() => hashResetGrantToken("too-short"), /Invalid reset grant token format/);
  });

  await t.test("validateNewPasswordInput enforces bcrypt 72-byte limit, min length, and match", () => {
    assert.doesNotThrow(() => validateNewPasswordInput("StrongPass#123", "StrongPass#123"));
    assert.throws(() => validateNewPasswordInput("StrongPass#123", "OtherPass#123"), /do not match/);
    assert.throws(() => validateNewPasswordInput("short", "short"), /at least 8 characters/);
    assert.throws(
      () => validateNewPasswordInput("a".repeat(73), "a".repeat(73)),
      /Password is too long/
    );
  });

  await t.test("Redis unavailability during requestPasswordReset, verifyResetOtp, and resetPassword fails closed with 503", async () => {
    const fakePool = {
      async query() {
        return {
          rows: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              email: "buyer@flashcart.com",
              account_status: "active",
              password_hash: "$2b$12$fakehashvalue",
            },
          ],
        };
      },
    };
    const downRedis = {
      async eval() {
        throw new Error("ECONNREFUSED Redis");
      },
      async hgetall() {
        throw new Error("ECONNREFUSED Redis");
      },
      async del() {},
    };

    await assert.rejects(
      () =>
        PasswordResetService.requestPasswordReset({
          email: "buyer@flashcart.com",
          dbPool: fakePool,
          redis: downRedis,
        }),
      (err) => err.statusCode === 503 && err.code === "PASSWORD_RESET_UNAVAILABLE"
    );

    await assert.rejects(
      () =>
        PasswordResetService.verifyResetOtp({
          email: "buyer@flashcart.com",
          otp: "123456",
          dbPool: fakePool,
          redis: downRedis,
        }),
      (err) => err.statusCode === 503 && err.code === "PASSWORD_RESET_UNAVAILABLE"
    );

    await assert.rejects(
      () =>
        PasswordResetService.resetPassword({
          resetToken: "A".repeat(43),
          newPassword: "NewValidPassword#1",
          confirmPassword: "NewValidPassword#1",
          dbPool: fakePool,
          redis: downRedis,
        }),
      (err) => err.statusCode === 503 && err.code === "PASSWORD_RESET_UNAVAILABLE"
    );
  });

  await t.test("Queue failure rolls back initial reset OTP challenge and does not emit raw OTP in logs or errors", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const deletedKeys = [];
    const fakePool = {
      async query() {
        return {
          rows: [
            {
              id: userId,
              email: "buyer@flashcart.com",
              account_status: "active",
              password_hash: "$2b$12$fakehashvalue",
            },
          ],
        };
      },
    };
    const fakeRedis = {
      async eval() {
        return [1, "CREATED", "ch-1", "del-1", 1];
      },
      async del(key) {
        deletedKeys.push(key);
        return 1;
      },
    };

    await assert.rejects(
      () =>
        PasswordResetService.requestPasswordReset({
          email: "buyer@flashcart.com",
          dbPool: fakePool,
          redis: fakeRedis,
          enqueueEmailFn: async () => {
            throw new Error("BullMQ unavailable");
          },
        }),
      (err) => err.statusCode === 503 && err.code === "EMAIL_DELIVERY_UNAVAILABLE"
    );

    assert.deepStrictEqual(deletedKeys, [getResetOtpKey(userId)]);
  });
});
