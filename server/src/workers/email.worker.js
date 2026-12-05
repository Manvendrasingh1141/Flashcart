
import { Worker } from "bullmq";

import pool from "../configs/postgres.js";

import {
    createBullMQWorkerConnection
} from "../configs/redis.js";

import mailer from "../services/mailer.js";

import {
    claimEmailDelivery,
    getOtpForDelivery,
    markEmailSent,
    releaseEmailDelivery
} from "../services/otp.service.js";
import {
    claimResetDelivery,
    getResetOtpForDelivery,
    markResetEmailSent,
    releaseResetDelivery
} from "../services/password-reset-otp.service.js";

// ==========================================
// CONFIGURATION
// ==========================================

const QUEUE_NAME = "email-verification";

// Must be longer than the expected email-send duration.
// See the lease explanation below.
const WORKER_LOCK_DURATION = 90_000;

// ==========================================
// PROCESSOR FUNCTION
// ==========================================

export async function processEmailVerificationJob(job) {
    const {
        userId,
        challengeId,
        deliveryId
    } = job.data;

    if (!userId || !challengeId || !deliveryId) {
        throw new Error("Invalid email job payload");
    }

    let lockToken = null;
    let emailAccepted = false;

    try {

            // ==================================
            // STEP 1: CLAIM DELIVERY
            // ==================================

            const claim = await claimEmailDelivery({
                userId,
                challengeId,
                deliveryId
            });

            if (!claim.claimed) {

                // These are terminal conditions:
                // this job should not send anything.
                if (
                    [
                        "STALE_CHALLENGE",
                        "EXPIRED",
                        "CHALLENGE_NOT_PENDING",
                        "ALREADY_SENT"
                    ].includes(claim.reason)
                ) {
                    return {
                        skipped: true,
                        reason: claim.reason
                    };
                }

                // Another worker currently owns this delivery.
                // Let BullMQ retry this job.
                if (claim.reason === "BUSY") {
                    throw new Error(
                        "Delivery is currently being processed"
                    );
                }

                throw new Error(
                    `Unable to claim delivery: ${claim.reason}`
                );
            }

            lockToken = claim.lockToken;

            // ==================================
            // STEP 2: CHECK USER ACCOUNT
            // ==================================

            const userResult = await pool.query(
                `SELECT
                    id,
                    email,
                    full_name,
                    account_status
                 FROM users.users
                 WHERE id = $1`,
                [userId]
            );

            if (!userResult.rows.length) {
                await releaseEmailDelivery({
                    deliveryId,
                    lockToken
                });

                return {
                    skipped: true,
                    reason: "USER_NOT_FOUND"
                };
            }

            const user = userResult.rows[0];

            // Don't send an activation email if the account
            // has already been activated or suspended.
            if (user.account_status !== "pending_verification") {
                await releaseEmailDelivery({
                    deliveryId,
                    lockToken
                });

                return {
                    skipped: true,
                    reason: "ACCOUNT_NOT_PENDING"
                };
            }

            // ==================================
            // STEP 3: RETRIEVE OTP
            // ==================================

            let otp;

            try {
                otp = await getOtpForDelivery({
                    userId,
                    challengeId
                });

            } catch (error) {

                // An old challenge may have been replaced,
                // expired or moved into verification.
                if (
                    error.message.includes("no longer active") ||
                    error.message.includes("expired") ||
                    error.message.includes("not pending") ||
                    error.message.includes("not found")
                ) {
                    await releaseEmailDelivery({
                        deliveryId,
                        lockToken
                    });

                    return {
                        skipped: true,
                        reason: "CHALLENGE_NO_LONGER_VALID"
                    };
                }

                throw error;
            }

            // ==================================
            // STEP 4: SEND VERIFICATION EMAIL
            // ==================================

            const emailResult =
                await mailer.sendVerificationEmail({
                    to: user.email,
                    fullName: user.full_name,
                    otp
                });

            // SMTP/provider accepted the email.
            emailAccepted = true;

            // Clear the plaintext OTP from our local reference.
            // This is only best-effort memory hygiene.
            otp = null;

            // ==================================
            // STEP 5: MARK DELIVERY AS SENT
            // ==================================

            const markedSent = await markEmailSent({
                deliveryId,
                lockToken
            });

            if (!markedSent) {

                // The provider has already accepted the email.
                // Don't blindly retry and send another copy.
                console.warn(
                    `Email ${deliveryId} accepted, but delivery state could not be confirmed`
                );
            }

            console.log(
                `Verification email processed for user ${userId}`
            );

            return {
                sent: true,
                stateRecorded: markedSent,
                messageId: emailResult.messageId
            };

        } catch (error) {

            // ==================================
            // STEP 6: RELEASE CLAIM ON FAILURE
            // ==================================

            // If the email provider has NOT accepted the
            // email, allow another BullMQ attempt.
            if (lockToken && !emailAccepted) {

                try {
                    await releaseEmailDelivery({
                        deliveryId,
                        lockToken
                    });
                } catch (releaseError) {
                    console.error(
                        "Failed to release email delivery:",
                        releaseError
                    );
                }
            }

            if (emailAccepted) {
                // Sending succeeded, but a later operation failed.
                // Retrying can create a duplicate email.
                // Delivery state reconciliation is needed instead.
                console.error(
                    `Email accepted but processing state failed for ${deliveryId}`
                );

                return {
                    sent: true,
                    stateRecorded: false
                };
            }

        console.error(
            `Email delivery failed for ${deliveryId}:`,
            error
        );

        // BullMQ will retry according to queue settings.
        throw error;
    }
}

/**
 * Process password-reset OTP email jobs without storing or logging plaintext OTPs.
 */
export async function processPasswordResetEmailJob(job) {
    const { userId, challengeId, deliveryId } = job.data || {};
    if (!userId || !challengeId || !deliveryId) {
        throw new Error("Invalid password reset email job payload");
    }

    let lockToken = null;
    let emailAccepted = false;

    try {
        const claim = await claimResetDelivery({ userId, challengeId, deliveryId });
        if (!claim.claimed) {
            if (["STALE_CHALLENGE", "EXPIRED", "CHALLENGE_NOT_PENDING", "ALREADY_SENT"].includes(claim.reason)) {
                return { skipped: true, reason: claim.reason };
            }
            if (claim.reason === "BUSY") {
                throw new Error("Password reset email delivery is currently being processed");
            }
            throw new Error(`Unable to claim password reset delivery: ${claim.reason}`);
        }

        lockToken = claim.lockToken;

        const userResult = await pool.query(
            `SELECT id, email, full_name, account_status, password_hash
             FROM users.users
             WHERE id = $1`,
            [userId]
        );

        if (!userResult.rows.length) {
            await releaseResetDelivery({ deliveryId, lockToken });
            return { skipped: true, reason: "USER_NOT_FOUND" };
        }

        const user = userResult.rows[0];
        if (user.account_status !== "active" || !user.password_hash) {
            await releaseResetDelivery({ deliveryId, lockToken });
            return { skipped: true, reason: "ACCOUNT_NOT_ELIGIBLE" };
        }

        let otp;
        try {
            otp = await getResetOtpForDelivery({ userId, challengeId });
        } catch (error) {
            if (
                error.message.includes("no longer active") ||
                error.message.includes("expired") ||
                error.message.includes("not pending") ||
                error.message.includes("not found")
            ) {
                await releaseResetDelivery({ deliveryId, lockToken });
                return { skipped: true, reason: "CHALLENGE_NO_LONGER_VALID" };
            }
            throw error;
        }

        const emailResult = await mailer.sendPasswordResetEmail({
            to: user.email,
            fullName: user.full_name,
            otp
        });

        emailAccepted = true;
        otp = null;

        const markedSent = await markResetEmailSent({ deliveryId, lockToken });
        return { sent: true, stateRecorded: markedSent, messageId: emailResult.messageId };
    } catch (error) {
        if (lockToken && !emailAccepted) {
            await releaseResetDelivery({ deliveryId, lockToken }).catch(() => {});
        }
        if (emailAccepted) {
            return { sent: true, stateRecorded: false };
        }
        throw error;
    }
}

/**
 * Factory to create and start the BullMQ Email Verification Worker without opening Redis at import time.
 */
export function createEmailWorker({ concurrency = 5 } = {}) {
    const workerConnection = createBullMQWorkerConnection();

    const worker = new Worker(
        QUEUE_NAME,
        async (job) => {
            if (job.name === "send-password-reset-email") {
                return processPasswordResetEmailJob(job);
            }
            return processEmailVerificationJob(job);
        },
        {
            connection: workerConnection,
            concurrency,
            lockDuration: WORKER_LOCK_DURATION,
            stalledInterval: 30_000,
            maxStalledCount: 1,
        }
    );

    worker.on("completed", (job, result) => {
        console.log(
            `Email job ${job.id} completed:`,
            result?.skipped ? "skipped" : "processed"
        );
    });

    worker.on("failed", (job, error) => {
        console.error(
            `Email job ${job?.id} failed:`,
            error?.message || error
        );
    });

    worker.on("stalled", (jobId) => {
        console.warn(`Email job ${jobId} became stalled`);
    });

    worker.on("error", (error) => {
        console.error("Email worker error:", error?.message || error);
    });

    const originalClose = worker.close.bind(worker);
    worker.close = async (force = false) => {
        await originalClose(force);
        if (workerConnection.status !== "end") {
            await workerConnection.quit().catch(() => {});
        }
    };
    worker.redisConnection = workerConnection;

    return worker;
}
