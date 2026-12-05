import pool from "../configs/postgres.js";
import redisClient from "../configs/redis.js";
import { authMiddleware } from "./access.middleware.js";

const getAdminKey = () =>
  process.env.ADMIN_KEY || (process.env.NODE_ENV === "production" ? null : "test-admin-secret");

const hasValidAdminKey = (req) => {
  const adminKey = req.headers["x-admin-key"];
  const expectedAdminKey = getAdminKey();
  return Boolean(expectedAdminKey && adminKey && adminKey === expectedAdminKey);
};

/**
 * Authenticate either via machine x-admin-key header or standard Bearer JWT.
 */
export const adminAuthMiddleware = (req, res, next) => {
  if (hasValidAdminKey(req)) {
    req.user = {
      email: "ops@flashcart.internal",
      role: "admin",
      is_admin: true,
      auth_type: "admin_key",
    };
    return next();
  }
  return authMiddleware(req, res, next);
};

/**
 * Enforce administrative authorization against authoritative database state (or machine admin key).
 * Never relies on email domain matching or stale Redis user-role caches.
 */
export const authorizeAdmin = async (req, res, next) => {
  if (req.user?.auth_type === "admin_key" && hasValidAdminKey(req)) {
    return next();
  }

  const userId = req.user?.user_id;
  if (!userId) {
    return res.status(403).json({
      message: "Forbidden: Admin privileges required.",
    });
  }

  try {
    const result = await pool.query(
      `SELECT role, account_status
       FROM users.users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );

    if (!result.rows.length) {
      return res.status(403).json({
        message: "Forbidden: Admin privileges required.",
      });
    }

    const dbUser = result.rows[0];
    if (req.user.role && req.user.role !== dbUser.role) {
      // Heal stale Redis user cache immediately if drift is observed
      await redisClient.del(`auth:user:${userId}`).catch(() => {});
    }

    req.user.role = dbUser.role;
    req.user.is_admin = dbUser.role === "admin";

    if (dbUser.account_status !== "active" || dbUser.role !== "admin") {
      return res.status(403).json({
        message: "Forbidden: Admin privileges required.",
      });
    }

    return next();
  } catch (error) {
    console.error("Admin authorization check failed:", error);
    return res.status(503).json({
      message: "Authorization service temporarily unavailable.",
    });
  }
};
