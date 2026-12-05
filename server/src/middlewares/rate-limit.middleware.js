import crypto from "node:crypto";
import redis from "../configs/redis.js";
import { DISTRIBUTED_TOKEN_BUCKET_LUA } from "../redis-scripts/distributed-rate-limit.script.js";

/**
 * Hash sensitive rate limit identifier (e.g. email or IP) using SHA-256
 * Prevents PII leakage in Redis keys, logs, and monitoring tools.
 */
export const hashIdentifier = (rawIdentifier) => {
    return crypto
        .createHash("sha256")
        .update(String(rawIdentifier))
        .digest("hex")
        .slice(0, 32); // 32 hex chars = 128 bits of collision resistance
};

/**
 * Distributed Token Bucket Rate Limiting Middleware Factory
 * 
 * Supports:
 * - Redis TIME authoritative clock (zero multi-instance clock drift)
 * - SHA-256 privacy hashing for client identifiers
 * - Configurable fail-open / fail-closed policies
 * - Full RFC-compliant HTTP rate limit headers
 * 
 * @param {Object} options
 * @param {string} options.prefix - Rate limit category (e.g. 'public', 'auth', 'checkout')
 * @param {number} options.capacity - Maximum token capacity / burst limit (e.g. 10)
 * @param {number} options.refillTokensPerSecond - Tokens added per second (e.g. 2)
 * @param {number} [options.cost=1] - Token cost per request
 * @param {string} [options.failMode='open'] - 'open' (allow on Redis error) or 'closed' (block with 503)
 * @param {Function} [options.keyGenerator] - Custom identifier extractor (req) => string
 */
export const createRateLimiter = ({
    prefix,
    capacity,
    refillTokensPerSecond,
    cost = 1,
    failMode = "open",
    keyGenerator
}) => {
    const refillRatePerMs = refillTokensPerSecond / 1000;
    const ttlSeconds = Math.ceil(capacity / refillTokensPerSecond) + 60;

    return async (req, res, next) => {
        let rawIdentifier;
        if (typeof keyGenerator === "function") {
            rawIdentifier = keyGenerator(req);
        } else {
            rawIdentifier = req.user?.user_id || req.ip || req.socket?.remoteAddress || "anonymous";
        }

        const hashedId = hashIdentifier(rawIdentifier);
        const redisKey = `flashcart:ratelimit:${prefix}:${hashedId}`;

        try {
            const result = await redis.eval(
                DISTRIBUTED_TOKEN_BUCKET_LUA,
                1,
                redisKey,
                capacity,
                refillRatePerMs,
                cost,
                ttlSeconds
            );

            const [allowed, remaining, retryAfter, resetSeconds] = result;

            res.setHeader("X-RateLimit-Limit", capacity);
            res.setHeader("X-RateLimit-Remaining", Math.max(0, remaining));
            res.setHeader("X-RateLimit-Reset", resetSeconds);

            if (allowed === 1) {
                return next();
            }

            res.setHeader("Retry-After", retryAfter);

            return res.status(429).json({
                success: false,
                error: {
                    code: "RATE_LIMIT_EXCEEDED",
                    message: "Too many requests. Please slow down.",
                    retryAfterSeconds: retryAfter
                }
            });

        } catch (error) {
            console.error(`Rate limiter [${prefix}] error:`, error.message);

            if (failMode === "closed") {
                return res.status(503).json({
                    success: false,
                    error: {
                        code: "RATE_LIMIT_SERVICE_UNAVAILABLE",
                        message: "Rate limiting service temporarily unavailable. Please retry shortly."
                    }
                });
            }

            // Default fail-open: allow request so customer traffic is not dropped
            return next();
        }
    };
};

// Pre-configured rate limit tiers for FlashCart
export const publicRateLimiter = createRateLimiter({
    prefix: "public",
    capacity: 30,
    refillTokensPerSecond: 10,
    cost: 1,
    failMode: "open"
});

// Admin endpoints limiter (isolated prefix from public & auth routes)
export const adminRateLimiter = createRateLimiter({
    prefix: "admin",
    capacity: 50,
    refillTokensPerSecond: 10,
    cost: 1,
    failMode: "open"
});

// General IP protection for auth endpoints (prevents bulk scanner flooding)
export const authIpRateLimiter = createRateLimiter({
    prefix: "auth_ip",
    capacity: 20,
    refillTokensPerSecond: 0.33, // 20 requests per minute
    cost: 1,
    failMode: "open",
    keyGenerator: (req) => req.ip || req.socket?.remoteAddress || "anonymous"
});

// Targeted protection against credential stuffing on /login (keyed by target email)
export const loginIdentityRateLimiter = createRateLimiter({
    prefix: "login_target",
    capacity: 5,
    refillTokensPerSecond: 0.05, // 5 attempts per 100 seconds
    cost: 1,
    failMode: "closed", // Fail-closed to protect user passwords against brute force during outages
    keyGenerator: (req) => {
        const email = req.body?.email ? String(req.body.email).toLowerCase().trim() : "unknown";
        return `email:${email}`;
    }
});

// Rate limit sending OTPs (protects third-party mailer quotas and toll fraud)
export const otpSendRateLimiter = createRateLimiter({
    prefix: "otp_send",
    capacity: 3,
    refillTokensPerSecond: 0.01, // 3 sends per 300 seconds (5 minutes)
    cost: 1,
    failMode: "closed",
    keyGenerator: (req) => {
        const email = req.body?.email ? String(req.body.email).toLowerCase().trim() : (req.user?.email || "unknown");
        return `email:${email}`;
    }
});

// Rate limit verifying OTPs (protects 6-digit PIN space from brute force)
export const otpVerifyRateLimiter = createRateLimiter({
    prefix: "otp_verify",
    capacity: 5,
    refillTokensPerSecond: 0.03, // 5 attempts per 160 seconds
    cost: 1,
    failMode: "closed",
    keyGenerator: (req) => {
        const email = req.body?.email ? String(req.body.email).toLowerCase().trim() : "unknown";
        return `email:${email}`;
    }
});

export const authRateLimiter = authIpRateLimiter;

// Strict fail-closed limiter for final password reset submission
export const passwordResetSubmitRateLimiter = createRateLimiter({
    prefix: "pwd_reset_submit",
    capacity: 5,
    refillTokensPerSecond: 0.05, // 5 requests per 100 seconds per IP
    cost: 1,
    failMode: "closed",
    keyGenerator: (req) => req.ip || req.socket?.remoteAddress || "anonymous"
});

// ==========================================
// FLASH SALE PURCHASE VELOCITY LIMITERS
// ==========================================

/**
 * Per-User Purchase Velocity Limiter
 * Restricts single-user rapid clicking/bot loops to 2 purchase attempts every 2 seconds.
 * NOTE: Distinct from purchase limits (max 1 unit per sale) and idempotency.
 */
export const userPurchaseRateLimiter = createRateLimiter({
    prefix: "sale_user_purchase",
    capacity: 2,
    refillTokensPerSecond: 0.5, // 1 token every 2 seconds
    cost: 1,
    failMode: "closed", // Fail-closed: Never allow un-metered checkout during Redis outage
    keyGenerator: (req) => {
        const userId = req.user?.user_id || req.ip || "anon_checkout";
        const saleId = req.params?.saleId || req.body?.flash_sale_id || "default_sale";
        return `sale:${saleId}:user:${userId}`;
    }
});

/**
 * Global Flash Sale Ingress Gate
 * Limits total concurrent purchase requests against a flash sale to protect downstream reservation Redis locks.
 */
export const saleGlobalRateLimiter = createRateLimiter({
    prefix: "sale_global_ingress",
    capacity: 500,
    refillTokensPerSecond: 200, // 200 requests/sec sustained
    cost: 1,
    failMode: "closed",
    keyGenerator: (req) => {
        return `sale:${req.params?.saleId || req.body?.flash_sale_id || "global"}`;
    }
});

/**
 * Composable Flash Sale Purchase Rate Limiter Chain
 */
export const flashSalePurchaseRateLimiter = [
    saleGlobalRateLimiter,
    userPurchaseRateLimiter
];
