
import { Queue } from "bullmq";

import {
    createBullMQProducerConnection
} from "../configs/redis.js";

// ==========================================
// QUEUE CONFIGURATION
// ==========================================

const QUEUE_NAME = "email-verification";

let producerConnection = null;
let queueInstance = null;

/**
 * Lazily initialize the email verification BullMQ queue so importing app/routes
 * does not open unused Redis sockets when queue operations are never invoked.
 */
export function getEmailQueue() {
    if (!queueInstance) {
        producerConnection = createBullMQProducerConnection();
        queueInstance = new Queue(
            QUEUE_NAME,
            {
                connection: producerConnection,
                defaultJobOptions: {
                    attempts: 5,
                    backoff: {
                        type: "exponential",
                        delay: 1000
                    },
                    removeOnComplete: {
                        age: 24 * 60 * 60,
                        count: 10000
                    },
                    removeOnFail: {
                        age: 7 * 24 * 60 * 60,
                        count: 5000
                    }
                }
            }
        );

        queueInstance.on("error", (error) => {
            console.error("Email queue error:", error);
        });
    }

    return queueInstance;
}

export const emailQueue = new Proxy(
    {},
    {
        get(_target, prop) {
            const q = getEmailQueue();
            const val = q[prop];
            return typeof val === "function" ? val.bind(q) : val;
        }
    }
);

// ==========================================
// ADD VERIFICATION EMAIL JOB
// ==========================================

export const enqueueVerificationEmail = async ({
    userId,
    challengeId,
    deliveryId
}) => {

    if (!userId || !challengeId || !deliveryId) {
        throw new Error(
            "userId, challengeId and deliveryId are required"
        );
    }

    const job = await getEmailQueue().add(
        "send-verification-email",

        {
            userId,
            challengeId,
            deliveryId
        },

        {
            // The same logical delivery must not
            // create multiple active queue jobs.
            deduplication: {
                id: `otp-email-${deliveryId}`
            }
        }
    );

    return {
        jobId: job.id,
        deliveryId
    };
};

// ==========================================
// ADD PASSWORD RESET EMAIL JOB
// ==========================================

export const enqueuePasswordResetEmail = async ({
    userId,
    challengeId,
    deliveryId
}) => {
    if (!userId || !challengeId || !deliveryId) {
        throw new Error("userId, challengeId and deliveryId are required");
    }

    const job = await getEmailQueue().add(
        "send-password-reset-email",
        {
            userId,
            challengeId,
            deliveryId
        },
        {
            deduplication: {
                id: `pwd-reset-email-${deliveryId}`
            }
        }
    );

    return {
        jobId: job.id,
        deliveryId
    };
};

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

export const closeEmailQueue = async () => {
    if (queueInstance) {
        await queueInstance.close();
        queueInstance = null;
    }

    if (producerConnection && producerConnection.status !== "end") {
        await producerConnection.quit();
    }
    producerConnection = null;
};
