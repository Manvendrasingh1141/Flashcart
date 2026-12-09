import crypto from "node:crypto";
import { redisClient } from "../configs/redis.js";
import {
    generateOtp,
    hashScopedOtp,
    verifyScopedOtp,
    encryptOtp,
    decryptOtp,
    generateResetGrantToken,
    hashResetGrantToken,
} from "../utils/otp.js";
import {
    CLAIM_DELIVERY_SCRIPT,
    MARK_DELIVERY_SENT_SCRIPT,
    RELEASE_DELIVERY_SCRIPT,
} from "../redis-scripts/otp.script.js";
import {
    REQUEST_RESET_OTP_SCRIPT,
    VERIFY_RESET_OTP_AND_ISSUE_GRANT_SCRIPT,
    CONSUME_RESET_GRANT_SCRIPT,
} from "../redis-scripts/password-reset.script.js";

export const PASSWORD_RESET_PURPOSE = "password_reset";
export const PASSWORD_RESET_OTP_TTL_MS = 10 * 60 * 1000;
export const PASSWORD_RESET_MAX_ATTEMPTS = 5;
export const PASSWORD_RESET_RESEND_COOLDOWN_MS = 60 * 1000;
export const PASSWORD_RESET_MAX_DELIVERIES = 5;
export const PASSWORD_RESET_GRANT_TTL_MS = 10 * 60 * 1000;

const DELIVERY_LEASE_MS = 60 * 1000;
const DELIVERY_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

export const getResetOtpKey = (userId) => `auth:pwd-reset:user:${userId}`;
export const getResetDeliveryKey = (deliveryId) => `auth:pwd-reset-delivery:${deliveryId}`;
export const getResetGrantKey = (grantHash) => `auth:pwd-reset-grant:${grantHash}`;

/**
 * Create or authorize resend of a purpose-bound password-reset OTP challenge in Redis.
 * Never exposes or logs plaintext OTP values.
 */
export async function requestPasswordResetOtp({ userId, email, redis = redisClient, nowMs = Date.now() }) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const challengeId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const otp = generateOtp();

    const otpHash = hashScopedOtp({
        purpose: PASSWORD_RESET_PURPOSE,
        userId,
        email: normalizedEmail,
        challengeId,
        otp,
    });
    const encryptedOtp = encryptOtp(otp);

    const result = await redis.eval(
        REQUEST_RESET_OTP_SCRIPT,
        1,
        getResetOtpKey(userId),
        challengeId,
        normalizedEmail,
        PASSWORD_RESET_PURPOSE,
        otpHash,
        encryptedOtp.ciphertext,
        encryptedOtp.iv,
        encryptedOtp.authTag,
        String(nowMs),
        String(PASSWORD_RESET_OTP_TTL_MS),
        String(PASSWORD_RESET_MAX_ATTEMPTS),
        String(PASSWORD_RESET_RESEND_COOLDOWN_MS),
        String(PASSWORD_RESET_MAX_DELIVERIES),
        deliveryId
    );

    const [allowed, status, returnedChallengeId, returnedDeliveryId, sendCount] = result;
    if (Number(allowed) !== 1) {
        return {
            allowed: false,
            reason: status,
            retryAfterMs: status === "COOLDOWN" ? Number(returnedChallengeId) : undefined,
        };
    }

    return {
        allowed: true,
        status,
        challengeId: returnedChallengeId,
        deliveryId: returnedDeliveryId,
        sendCount: Number(sendCount),
    };
}

/**
 * Verify a submitted password-reset OTP and atomically consume the challenge while issuing
 * a single-use, high-entropy reset grant bound to the user, email, and challengeId.
 */
export async function verifyAndConsumeResetOtp({
    userId,
    email,
    submittedOtp,
    redis = redisClient,
    nowMs = Date.now(),
}) {
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const challengeKey = getResetOtpKey(userId);
    const challenge = await redis.hgetall(challengeKey);

    if (!challenge || Object.keys(challenge).length === 0) {
        return { success: false, reason: "MISSING" };
    }

    const challengeId = challenge.challenge_id;
    if (!challengeId || !challenge.otp_hash) {
        return { success: false, reason: "INVALID_STATUS" };
    }

    const rawGrantToken = generateResetGrantToken();
    const grantHash = hashResetGrantToken(rawGrantToken);
    const grantExpiresAt = nowMs + PASSWORD_RESET_GRANT_TTL_MS;

    const grantPayload = JSON.stringify({
        user_id: String(userId),
        email: normalizedEmail,
        challenge_id: challengeId,
        purpose: PASSWORD_RESET_PURPOSE,
        issued_at: nowMs,
        expires_at: grantExpiresAt,
    });

    const isMatch = verifyScopedOtp({
        purpose: PASSWORD_RESET_PURPOSE,
        userId,
        email: normalizedEmail,
        challengeId,
        submittedOtp,
        storedHash: challenge.otp_hash,
    });

    const luaResult = await redis.eval(
        VERIFY_RESET_OTP_AND_ISSUE_GRANT_SCRIPT,
        2,
        challengeKey,
        getResetGrantKey(grantHash),
        challengeId,
        normalizedEmail,
        PASSWORD_RESET_PURPOSE,
        String(nowMs),
        isMatch ? "1" : "0",
        grantPayload,
        String(PASSWORD_RESET_GRANT_TTL_MS)
    );

    const [verified, reason, extra] = luaResult;
    if (Number(verified) !== 1) {
        return {
            success: false,
            reason,
            attemptsRemaining: reason === "INVALID" ? Number(extra) : undefined,
        };
    }

    return {
        success: true,
        resetToken: rawGrantToken,
        expiresInSeconds: Math.floor(PASSWORD_RESET_GRANT_TTL_MS / 1000),
        challengeId,
    };
}

/**
 * Atomically consume a single-use password-reset grant token from Redis.
 */
export async function consumeResetGrant({ resetToken, redis = redisClient, nowMs = Date.now() }) {
    let grantHash;
    try {
        grantHash = hashResetGrantToken(resetToken);
    } catch {
        return { valid: false, reason: "INVALID_FORMAT" };
    }

    const result = await redis.eval(
        CONSUME_RESET_GRANT_SCRIPT,
        1,
        getResetGrantKey(grantHash)
    );

    const [ok, raw] = result;
    if (Number(ok) !== 1 || !raw) {
        return { valid: false, reason: "MISSING_OR_CONSUMED" };
    }

    try {
        const parsed = JSON.parse(raw);
        if (
            !parsed ||
            parsed.purpose !== PASSWORD_RESET_PURPOSE ||
            !parsed.user_id ||
            !parsed.email ||
            Number(parsed.expires_at) <= nowMs
        ) {
            return { valid: false, reason: "EXPIRED_OR_INVALID" };
        }
        return { valid: true, grant: parsed };
    } catch {
        return { valid: false, reason: "CORRUPT_GRANT" };
    }
}

export async function claimResetDelivery({ userId, challengeId, deliveryId, redis = redisClient }) {
    const lockToken = crypto.randomUUID();
    const result = await redis.eval(
        CLAIM_DELIVERY_SCRIPT,
        2,
        getResetOtpKey(userId),
        getResetDeliveryKey(deliveryId),
        challengeId,
        lockToken,
        String(Date.now()),
        String(DELIVERY_LEASE_MS),
        String(DELIVERY_RECORD_TTL_MS)
    );

    const [claimed, status] = result;
    if (Number(claimed) !== 1) {
        return { claimed: false, reason: status };
    }
    return { claimed: true, lockToken };
}

export async function getResetOtpForDelivery({ userId, challengeId, redis = redisClient }) {
    const challenge = await redis.hgetall(getResetOtpKey(userId));
    if (!challenge || Object.keys(challenge).length === 0) {
        throw new Error("OTP challenge not found");
    }
    if (challenge.challenge_id !== challengeId) {
        throw new Error("OTP challenge is no longer active");
    }
    if (challenge.status !== "pending") {
        throw new Error("OTP challenge is not pending");
    }
    if (Number(challenge.expires_at) <= Date.now()) {
        throw new Error("OTP challenge has expired");
    }
    if (!challenge.otp_ciphertext || !challenge.otp_iv || !challenge.otp_auth_tag) {
        throw new Error("Encrypted OTP is unavailable");
    }

    return decryptOtp({
        ciphertext: challenge.otp_ciphertext,
        iv: challenge.otp_iv,
        authTag: challenge.otp_auth_tag,
    });
}

export async function markResetEmailSent({ deliveryId, lockToken, redis = redisClient }) {
    const result = await redis.eval(
        MARK_DELIVERY_SENT_SCRIPT,
        1,
        getResetDeliveryKey(deliveryId),
        lockToken,
        String(Date.now()),
        String(DELIVERY_RECORD_TTL_MS)
    );
    return Number(result) === 1;
}

export async function releaseResetDelivery({ deliveryId, lockToken, redis = redisClient }) {
    const result = await redis.eval(
        RELEASE_DELIVERY_SCRIPT,
        1,
        getResetDeliveryKey(deliveryId),
        lockToken,
        String(DELIVERY_RECORD_TTL_MS)
    );
    return Number(result) === 1;
}
