import bcrypt from "bcrypt";
import pool from "../configs/postgres.js";
import { redisClient } from "../configs/redis.js";
import { enqueuePasswordResetEmail } from "../queues/email.queue.js";
import { AppError } from "../utils/app-error.js";
import {
    invalidateSessionCache,
    revokeAllUserSessionsTx,
} from "../controllers/users/logout.controller.js";
import {
    PASSWORD_RESET_PURPOSE,
    consumeResetGrant,
    getResetOtpKey,
    requestPasswordResetOtp,
    verifyAndConsumeResetOtp,
} from "./password-reset-otp.service.js";

const BCRYPT_SALT_ROUNDS = 12;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const GENERIC_FORGOT_PASSWORD_MESSAGE =
    "If an eligible active account exists for this email, a verification code has been sent.";

export function validateNewPasswordInput(newPassword, confirmPassword) {
    if (typeof newPassword !== "string" || typeof confirmPassword !== "string") {
        throw new AppError(
            "New password and confirmation password are required.",
            400,
            "VALIDATION_ERROR"
        );
    }
    if (newPassword !== confirmPassword) {
        throw new AppError(
            "Password and confirmation password do not match.",
            400,
            "PASSWORD_MISMATCH"
        );
    }
    if (newPassword.length < 8) {
        throw new AppError(
            "Password must be at least 8 characters long.",
            400,
            "VALIDATION_ERROR"
        );
    }
    if (Buffer.byteLength(newPassword, "utf8") > 72) {
        throw new AppError(
            "Password is too long.",
            400,
            "VALIDATION_ERROR"
        );
    }
}

async function recordSecurityEvent(queryable, { userId = null, eventType, metadata = {} }) {
    try {
        await queryable.query(
            `INSERT INTO users.security_events (user_id, event_type, metadata)
             VALUES ($1, $2, $3::jsonb)`,
            [userId, eventType, JSON.stringify(metadata)]
        );
    } catch (err) {
        console.error("[SecurityEvent] Audit log write warning:", err?.message || err);
    }
}

export class PasswordResetService {
    /**
     * Request a purpose-bound password-reset OTP.
     * Always returns the same generic public message regardless of email existence or account type.
     */
    static async requestPasswordReset({
        email,
        dbPool = pool,
        redis = redisClient,
        enqueueEmailFn = enqueuePasswordResetEmail,
    }) {
        if (typeof email !== "string" || !email.trim() || email.trim().length > 254 || !EMAIL_REGEX.test(email.trim())) {
            throw new AppError("Valid email address is required.", 400, "VALIDATION_ERROR");
        }

        const normalizedEmail = email.trim().toLowerCase();

        const userResult = await dbPool.query(
            `SELECT id, email, account_status, password_hash
             FROM users.users
             WHERE LOWER(email) = $1
             LIMIT 1`,
            [normalizedEmail]
        );

        const user = userResult.rows[0] || null;

        // Only active local-password accounts are eligible. Non-existent, pending, suspended,
        // or passwordless (e.g. OAuth-only) accounts preserve the exact same public response.
        if (!user || user.account_status !== "active" || !user.password_hash) {
            return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
        }

        let challenge;
        try {
            challenge = await requestPasswordResetOtp({
                userId: user.id,
                email: normalizedEmail,
                redis,
            });
        } catch (redisErr) {
            console.error("[PasswordReset] Redis challenge creation failed:", redisErr?.message || redisErr);
            throw new AppError(
                "Password reset service is temporarily unavailable.",
                503,
                "PASSWORD_RESET_UNAVAILABLE"
            );
        }

        if (!challenge.allowed) {
            return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
        }

        try {
            await enqueueEmailFn({
                userId: user.id,
                challengeId: challenge.challengeId,
                deliveryId: challenge.deliveryId,
            });
        } catch (queueErr) {
            console.error("[PasswordReset] Email enqueue failed:", queueErr?.message || queueErr);
            // Roll back the undelivered OTP challenge if queue submission failed on initial creation
            if (challenge.status === "CREATED") {
                await redis.del(getResetOtpKey(user.id)).catch(() => {});
            }
            throw new AppError(
                "Password reset email delivery is temporarily unavailable. Please try again.",
                503,
                "EMAIL_DELIVERY_UNAVAILABLE"
            );
        }

        await recordSecurityEvent(dbPool, {
            userId: user.id,
            eventType: "password_reset_requested",
            metadata: {
                challenge_id: challenge.challengeId,
                purpose: PASSWORD_RESET_PURPOSE,
            },
        });

        return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
    }

    /**
     * Verify a password-reset OTP and issue an opaque single-use reset grant.
     */
    static async verifyResetOtp({
        email,
        otp,
        dbPool = pool,
        redis = redisClient,
    }) {
        if (
            typeof email !== "string" ||
            !email.trim() ||
            email.trim().length > 254 ||
            !EMAIL_REGEX.test(email.trim()) ||
            typeof otp !== "string" ||
            !/^\d{6}$/.test(otp)
        ) {
            throw new AppError("Valid email and six-digit verification code are required.", 400, "VALIDATION_ERROR");
        }

        const normalizedEmail = email.trim().toLowerCase();

        const userResult = await dbPool.query(
            `SELECT id, email, account_status, password_hash
             FROM users.users
             WHERE LOWER(email) = $1
             LIMIT 1`,
            [normalizedEmail]
        );

        const user = userResult.rows[0] || null;
        if (!user || user.account_status !== "active" || !user.password_hash) {
            throw new AppError("Invalid or expired verification code.", 400, "INVALID_OR_EXPIRED_OTP");
        }

        let verifyResult;
        try {
            verifyResult = await verifyAndConsumeResetOtp({
                userId: user.id,
                email: normalizedEmail,
                submittedOtp: otp,
                redis,
            });
        } catch (redisErr) {
            console.error("[PasswordReset] Redis OTP verify failed:", redisErr?.message || redisErr);
            throw new AppError(
                "Password reset verification service is temporarily unavailable.",
                503,
                "PASSWORD_RESET_UNAVAILABLE"
            );
        }

        if (!verifyResult.success) {
            if (["LOCKED", "MAX_ATTEMPTS"].includes(verifyResult.reason)) {
                throw new AppError(
                    "Maximum verification attempts reached. Request a new verification code.",
                    429,
                    "OTP_ATTEMPTS_EXCEEDED"
                );
            }
            throw new AppError("Invalid or expired verification code.", 400, "INVALID_OR_EXPIRED_OTP");
        }

        await recordSecurityEvent(dbPool, {
            userId: user.id,
            eventType: "password_reset_otp_verified",
            metadata: { challenge_id: verifyResult.challengeId },
        });

        return {
            message: "Verification code confirmed.",
            resetToken: verifyResult.resetToken,
            expiresInSeconds: verifyResult.expiresInSeconds,
        };
    }

    /**
     * Atomically consume the single-use reset grant, replace password_hash & password_changed_at,
     * revoke all active PostgreSQL sessions/refresh tokens, and purge Redis session caches post-commit.
     */
    static async resetPassword({
        resetToken,
        newPassword,
        confirmPassword,
        dbPool = pool,
        redis = redisClient,
        invalidateCacheFn = invalidateSessionCache,
    }) {
        validateNewPasswordInput(newPassword, confirmPassword);

        if (typeof resetToken !== "string" || resetToken.trim().length < 32) {
            throw new AppError("Invalid or expired password reset session.", 400, "INVALID_RESET_GRANT");
        }

        let consumed;
        try {
            consumed = await consumeResetGrant({ resetToken: resetToken.trim(), redis });
        } catch (redisErr) {
            console.error("[PasswordReset] Redis grant consumption failed:", redisErr?.message || redisErr);
            throw new AppError(
                "Password reset service is temporarily unavailable.",
                503,
                "PASSWORD_RESET_UNAVAILABLE"
            );
        }

        if (!consumed.valid) {
            throw new AppError(
                "Password reset token is invalid, expired, or has already been used.",
                400,
                "INVALID_RESET_GRANT"
            );
        }

        const { grant } = consumed;
        const client = await dbPool.connect();
        let transactionOpen = false;
        let revokedSessionIds = [];

        try {
            await client.query("BEGIN");
            transactionOpen = true;

            const userRes = await client.query(
                `SELECT id, password_hash, account_status
                 FROM users.users
                 WHERE id = $1
                 FOR UPDATE`,
                [grant.user_id]
            );

            if (!userRes.rows.length) {
                throw new AppError("Account not eligible for password reset.", 400, "INVALID_RESET_GRANT");
            }

            const user = userRes.rows[0];
            if (user.account_status !== "active" || !user.password_hash) {
                throw new AppError("Account not eligible for password reset.", 403, "ACCOUNT_NOT_ELIGIBLE");
            }

            const samePassword = await bcrypt.compare(newPassword, user.password_hash);
            if (samePassword) {
                throw new AppError(
                    "New password must be different from your current password.",
                    400,
                    "PASSWORD_UNCHANGED"
                );
            }

            const newHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);

            await client.query(
                `UPDATE users.users
                 SET password_hash = $1,
                     password_changed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2`,
                [newHash, user.id]
            );

            revokedSessionIds = await revokeAllUserSessionsTx(client, {
                userId: user.id,
                revokeReason: "password_reset",
            });

            await recordSecurityEvent(client, {
                userId: user.id,
                eventType: "password_reset_completed",
                metadata: {
                    challenge_id: grant.challenge_id,
                    revoked_sessions_count: revokedSessionIds.length,
                },
            });

            await client.query("COMMIT");
            transactionOpen = false;
        } catch (err) {
            if (transactionOpen) {
                await client.query("ROLLBACK").catch(() => {});
            }
            if (err instanceof AppError) {
                throw err;
            }
            console.error("[PasswordReset] Transaction failed:", err?.message || err);
            throw new AppError(
                "Unable to complete password reset right now.",
                503,
                "PASSWORD_RESET_UNAVAILABLE"
            );
        } finally {
            client.release();
        }

        // Best-effort post-commit Redis purge. PostgreSQL sessions & refresh_tokens are already revoked
        // authoritatively; if Redis DEL fails, cached access tokens expire cleanly within AUTH_CACHE_TTL (30s).
        await invalidateCacheFn(grant.user_id, revokedSessionIds, { clearUserCache: true });

        return {
            message: "Password reset successful. Please sign in with your new password.",
            revokedSessions: revokedSessionIds.length,
        };
    }
}
