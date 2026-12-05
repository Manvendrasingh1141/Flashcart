import crypto from "crypto";
import { redisClient } from "../configs/redis.js";
import { AppError } from "../utils/app-error.js";

const IN_FLIGHT_LOCK_TTL_MS = 30000; // 30 seconds
const RESOLVED_RESPONSE_TTL_SEC = 86400; // 24 hours

/**
 * Idempotency Middleware for high-concurrency mutation endpoints.
 * Guarantees at-most-once execution per (userId, scope?, idempotencyKey),
 * with optional durable PostgreSQL fallback when Redis cache is evicted or expired.
 */
export const requireIdempotency = (options = {}) => {
  const {
    headerName = "idempotency-key",
    scope = null,
    fingerprintFn = null,
    durableLookupFn = null,
    cacheClientErrors = true,
  } = options;

  return async (req, res, next) => {
    const rawKey = req.headers[headerName];

    if (!rawKey || typeof rawKey !== "string" || rawKey.trim().length < 8) {
      return next(
        new AppError(
          `Header '${headerName}' is required and must be at least 8 characters long`,
          400,
          "IDEMPOTENCY_KEY_REQUIRED"
        )
      );
    }

    const idempotencyKey = rawKey.trim();
    const userId = req.user?.user_id || req.user?.id || "anonymous";

    // Hash canonical request fingerprint (or body by default) to detect payload mismatch on replay
    const fingerprintPayload =
      typeof fingerprintFn === "function" ? fingerprintFn(req) : req.body || {};
    const bodyHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(fingerprintPayload))
      .digest("hex");

    const redisKey = scope
      ? `flashcart:idempotency:${scope}:${userId}:${idempotencyKey}`
      : `flashcart:idempotency:${userId}:${idempotencyKey}`;

    req.idempotency = {
      key: idempotencyKey,
      hash: bodyHash,
      redisKey,
      scope,
    };

    try {
      // 1. Check if response is already resolved or in-flight in Redis
      const existing = await redisClient.get(redisKey);

      if (existing) {
        let parsed;
        try {
          parsed = JSON.parse(existing);
        } catch {
          parsed = null;
        }

        if (parsed?.status === "RESOLVED") {
          // Payload tampering check
          if (parsed.bodyHash && parsed.bodyHash !== bodyHash) {
            return next(
              new AppError(
                "Idempotency key was previously used with a different request payload",
                422,
                "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
              )
            );
          }

          // Return cached response directly
          res.setHeader("X-Cache-Idempotency", "HIT");
          return res.status(parsed.statusCode).json(parsed.body);
        }

        if (parsed?.status === "IN_FLIGHT") {
          // Check durable ledger in case transaction already committed while Redis cache update lagged
          if (typeof durableLookupFn === "function") {
            const durable = await durableLookupFn(req, { userId, idempotencyKey, bodyHash });
            if (durable?.payloadMismatch) {
              return next(
                new AppError(
                  "Idempotency key was previously used with a different request payload",
                  422,
                  "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
                )
              );
            }
            if (durable?.body) {
              const resolvedPayload = JSON.stringify({
                status: "RESOLVED",
                statusCode: durable.statusCode || 201,
                bodyHash,
                body: durable.body,
                timestamp: Date.now(),
              });
              redisClient
                .set(redisKey, resolvedPayload, "EX", RESOLVED_RESPONSE_TTL_SEC)
                .catch(() => {});
              res.setHeader("X-Cache-Idempotency", "HIT");
              return res.status(durable.statusCode || 201).json(durable.body);
            }
          }

          return next(
            new AppError(
              "A request with this idempotency key is currently being processed. Please retry shortly.",
              409,
              "CONCURRENT_IDEMPOTENT_REQUEST"
            )
          );
        }
      }

      // 1b. If Redis missed completely (e.g. cold restart/eviction), consult durable PG fallback
      if (!existing && typeof durableLookupFn === "function") {
        const durable = await durableLookupFn(req, { userId, idempotencyKey, bodyHash });
        if (durable?.payloadMismatch) {
          return next(
            new AppError(
              "Idempotency key was previously used with a different request payload",
              422,
              "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
            )
          );
        }
        if (durable?.body) {
          const resolvedPayload = JSON.stringify({
            status: "RESOLVED",
            statusCode: durable.statusCode || 201,
            bodyHash,
            body: durable.body,
            timestamp: Date.now(),
          });
          redisClient
            .set(redisKey, resolvedPayload, "EX", RESOLVED_RESPONSE_TTL_SEC)
            .catch(() => {});
          res.setHeader("X-Cache-Idempotency", "HIT");
          return res.status(durable.statusCode || 201).json(durable.body);
        }
      }

      // 2. Acquire in-flight lock atomically
      const inFlightPayload = JSON.stringify({
        status: "IN_FLIGHT",
        bodyHash,
        timestamp: Date.now(),
      });

      const acquired = await redisClient.set(
        redisKey,
        inFlightPayload,
        "PX",
        IN_FLIGHT_LOCK_TTL_MS,
        "NX"
      );

      if (!acquired) {
        if (typeof durableLookupFn === "function") {
          const durable = await durableLookupFn(req, { userId, idempotencyKey, bodyHash });
          if (durable?.payloadMismatch) {
            return next(
              new AppError(
                "Idempotency key was previously used with a different request payload",
                422,
                "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
              )
            );
          }
          if (durable?.body) {
            res.setHeader("X-Cache-Idempotency", "HIT");
            return res.status(durable.statusCode || 201).json(durable.body);
          }
        }

        return next(
          new AppError(
            "A request with this idempotency key is currently being processed. Please retry shortly.",
            409,
            "CONCURRENT_IDEMPOTENT_REQUEST"
          )
        );
      }

      // 3. Intercept res.json to capture response on completion
      const originalJson = res.json.bind(res);

      res.json = (body) => {
        const isSuccess = res.statusCode >= 200 && res.statusCode < 300;
        const isCacheableClientError =
          cacheClientErrors && res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429;

        if (isSuccess || isCacheableClientError) {
          const resolvedPayload = JSON.stringify({
            status: "RESOLVED",
            statusCode: res.statusCode,
            bodyHash,
            body,
            timestamp: Date.now(),
          });

          redisClient
            .set(redisKey, resolvedPayload, "EX", RESOLVED_RESPONSE_TTL_SEC)
            .catch((err) => {
              console.error("[Idempotency] Failed to cache resolved response:", err);
            });
        } else {
          // Transient failures (5xx, 429) or uncacheable 4xx -> delete lock so client retries cleanly
          redisClient.del(redisKey).catch(() => {});
        }

        if (!res.getHeader("X-Cache-Idempotency")) {
          res.setHeader("X-Cache-Idempotency", "MISS");
        }
        return originalJson(body);
      };

      // Handle downstream premature connection abort cleanly
      res.on("close", () => {
        if (!res.writableEnded) {
          redisClient.del(redisKey).catch(() => {});
        }
      });

      next();
    } catch (err) {
      next(err);
    }
  };
};
