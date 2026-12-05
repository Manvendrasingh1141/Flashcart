
import pool from "../../configs/postgres.js";
import redisClient from "../../configs/redis.js";

// These options must match the cookie options used during login.
const refreshCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth"
};

export const clearRefreshCookie = (res) => {
    res.clearCookie("refreshToken", refreshCookieOptions);
};

// Redis cache invalidation happens only AFTER PostgreSQL commits.
export const invalidateSessionCache = async (userId, sessionIds, { clearUserCache = false } = {}) => {
    if (!sessionIds.length && !clearUserCache) return;

    try {
        const pipeline = redisClient.pipeline();

        for (const sessionId of sessionIds) {
            pipeline.del(`auth:session:${sessionId}`);
        }

        if (sessionIds.length) {
            pipeline.srem(
                `auth:user-sessions:${userId}`,
                ...sessionIds
            );
        }

        if (clearUserCache && userId) {
            pipeline.del(`auth:user:${userId}`);
        }

        const results = await pipeline.exec();

        // ioredis returns individual command errors in the result array.
        const failures = (results || []).filter(([error]) => error);

        if (failures.length) {
            console.error("Some Redis invalidation commands failed");
        }

    } catch (error) {
        // PostgreSQL has already committed.
        // Do not pretend the database rollback occurred.
        console.error("Redis cache invalidation failed:", error);
    }
};

/**
 * Revoke all active PostgreSQL sessions and refresh tokens for a user inside an open TX.
 */
export const revokeAllUserSessionsTx = async (client, { userId, revokeReason = "logout_all" }) => {
    const userResult = await client.query(
        `SELECT id
         FROM users.users
         WHERE id = $1
         FOR UPDATE`,
        [userId]
    );

    if (!userResult.rows.length) {
        return [];
    }

    const sessionResult = await client.query(
        `SELECT id
         FROM auth.sessions
         WHERE user_id = $1
           AND status = 'active'
         ORDER BY id
         FOR UPDATE`,
        [userId]
    );

    const sessionIds = sessionResult.rows.map((row) => row.id);

    if (sessionIds.length > 0) {
        await client.query(
            `UPDATE auth.sessions
             SET status = 'revoked',
                 revoked_at = CURRENT_TIMESTAMP,
                 revoke_reason = $3
             WHERE user_id = $1
               AND id = ANY($2::uuid[])
               AND status = 'active'`,
            [userId, sessionIds, revokeReason]
        );

        await client.query(
            `UPDATE auth.refresh_tokens
             SET status = 'revoked'
             WHERE session_id = ANY($1::uuid[])
               AND status = 'active'`,
            [sessionIds]
        );
    }

    return sessionIds;
};


export const logoutController = async (req, res) => {
    const userId = req.user?.user_id;
    const sessionId = req.user?.session_id;

    if (!userId || !sessionId) {
        return res.status(401).json({
            message: "Unauthorized"
        });
    }

    const client = await pool.connect();
    let transactionOpen = false;

    try {
        // STEP 1: Start transaction
        await client.query("BEGIN");
        transactionOpen = true;

        // STEP 2: Lock only the current user's session
        const sessionResult = await client.query(
            `SELECT id
             FROM auth.sessions
             WHERE id = $1
               AND user_id = $2
             FOR UPDATE`,
            [sessionId, userId]
        );

        // STEP 3: Revoke the session if it exists
        if (sessionResult.rows.length > 0) {

            await client.query(
                `UPDATE auth.sessions
                 SET status = 'revoked',
                     revoked_at = CURRENT_TIMESTAMP,
                     revoke_reason = 'user_logout'
                 WHERE id = $1
                   AND user_id = $2
                   AND status <> 'revoked'`,
                [sessionId, userId]
            );

            // STEP 4: Revoke the active refresh token
            // belonging to this session.
            await client.query(
                `UPDATE auth.refresh_tokens
                 SET status = 'revoked'
                 WHERE session_id = $1
                   AND status = 'active'`,
                [sessionId]
            );
        }

        // STEP 5: Commit
        await client.query("COMMIT");
        transactionOpen = false;

    } catch (error) {

        if (transactionOpen) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Logout error:", error);

        return res.status(503).json({
            message: "Logout service temporarily unavailable"
        });

    } finally {
        client.release();
    }

    // STEP 6: Invalidate Redis after PostgreSQL commit
    await invalidateSessionCache(userId, [sessionId]);

    // STEP 7: Clear refresh cookie in current browser
    clearRefreshCookie(res);

    return res.status(200).json({
        message: "Logged out successfully"
    });
};


export const logoutAllController = async (req, res) => {
    const userId = req.user?.user_id;

    if (!userId) {
        return res.status(401).json({
            message: "Unauthorized"
        });
    }

    const client = await pool.connect();

    let transactionOpen = false;
    let sessionIds = [];

    try {
        // STEP 1: Start transaction
        await client.query("BEGIN");
        transactionOpen = true;

        // STEP 2: Lock user & revoke all active sessions cleanly
        sessionIds = await revokeAllUserSessionsTx(client, { userId, revokeReason: "logout_all" });

        // STEP 6: Commit everything together
        await client.query("COMMIT");
        transactionOpen = false;

    } catch (error) {

        if (transactionOpen) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Logout all error:", error);

        return res.status(503).json({
            message: "Logout service temporarily unavailable"
        });

    } finally {
        client.release();
    }

    // STEP 7: Invalidate all affected Redis session entries
    await invalidateSessionCache(userId, sessionIds);

    // Remove only the current browser's refresh cookie.
    // Other devices' cookies cannot be directly cleared here.
    clearRefreshCookie(res);

    return res.status(200).json({
        message: "Logged out from all devices",
        revokedSessions: sessionIds.length
    });
};
