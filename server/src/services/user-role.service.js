import pool from "../configs/postgres.js";
import redisClient from "../configs/redis.js";
import { AppError } from "../utils/app-error.js";

export const VALID_USER_ROLES = new Set(["customer", "admin"]);

/**
 * Purge cached auth user and session snapshots across Redis so role updates
 * take immediate effect across all backend instances without leaving stale admin privileges.
 */
export async function invalidateUserRoleCaches(userId, redis = redisClient) {
  if (!userId) return;
  try {
    const userKey = `auth:user:${userId}`;
    const userSessionsKey = `auth:user-sessions:${userId}`;
    const sessionIds = await redis.smembers(userSessionsKey);

    const pipeline = redis.pipeline();
    pipeline.del(userKey);
    for (const sid of sessionIds || []) {
      pipeline.del(`auth:session:${sid}`);
    }
    await pipeline.exec();
  } catch (err) {
    // PostgreSQL remains source of truth; authorizeAdmin also checks DB directly.
    console.error("[UserRoleService] Redis cache invalidation warning:", err.message);
  }
}

export class UserRoleService {
  /**
   * Promote or demote an existing account in PostgreSQL with an audit log entry
   * and immediate Redis auth cache invalidation.
   */
  static async setUserRole({
    email = null,
    userId = null,
    role,
    actor = "cli-operator",
    reason = null,
    requireActiveForAdmin = true,
    dbPool = pool,
    redis = redisClient,
  }) {
    const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
    if (!VALID_USER_ROLES.has(normalizedRole)) {
      throw new AppError(
        `Invalid role '${role}'. Allowed values: customer, admin.`,
        400,
        "INVALID_ROLE"
      );
    }

    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : null;
    const targetId = typeof userId === "string" ? userId.trim() : null;
    if (!normalizedEmail && !targetId) {
      throw new AppError(
        "Either email or userId is required to identify the target user.",
        400,
        "TARGET_IDENTIFIER_REQUIRED"
      );
    }

    const normalizedActor =
      typeof actor === "string" && actor.trim() ? actor.trim().slice(0, 120) : "cli-operator";
    const normalizedReason =
      typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : null;

    const client = await dbPool.connect();
    let resultPayload;

    try {
      await client.query("BEGIN");

      const lookupSql = targetId
        ? `SELECT id, full_name, email, role, account_status, email_verified_at
           FROM users.users
           WHERE id = $1
           FOR UPDATE`
        : `SELECT id, full_name, email, role, account_status, email_verified_at
           FROM users.users
           WHERE LOWER(email) = $1
           FOR UPDATE`;

      const lookupRes = await client.query(lookupSql, [targetId || normalizedEmail]);
      if (!lookupRes.rows.length) {
        throw new AppError("Target user not found.", 404, "USER_NOT_FOUND");
      }

      const targetUser = lookupRes.rows[0];

      if (
        normalizedRole === "admin" &&
        requireActiveForAdmin &&
        (targetUser.account_status !== "active" || !targetUser.email_verified_at)
      ) {
        throw new AppError(
          "Cannot promote an unverified or inactive user to admin. Verify and activate the account first.",
          409,
          "USER_NOT_VERIFIED"
        );
      }

      const previousRole = targetUser.role;
      let changed = false;

      if (previousRole !== normalizedRole) {
        await client.query(
          `UPDATE users.users
           SET role = $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [normalizedRole, targetUser.id]
        );

        await client.query(
          `INSERT INTO users.role_audit_logs (
             target_user_id, previous_role, new_role, actor, reason
           ) VALUES ($1, $2, $3, $4, $5)`,
          [targetUser.id, previousRole, normalizedRole, normalizedActor, normalizedReason]
        );
        changed = true;
      }

      await client.query("COMMIT");

      resultPayload = {
        user_id: targetUser.id,
        email: targetUser.email,
        full_name: targetUser.full_name,
        previous_role: previousRole,
        role: normalizedRole,
        changed,
        actor: normalizedActor,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    await invalidateUserRoleCaches(resultPayload.user_id, redis);
    return resultPayload;
  }
}
