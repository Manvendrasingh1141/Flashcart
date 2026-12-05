import pool from "../../configs/postgres.js";
import bcrypt from "bcrypt";
import crypto from "node:crypto";
import { token } from "../../utils/token.js";
import redisClient from "../../configs/redis.js";
import jwt from "jsonwebtoken";
import config from "../../configs/env.js";

const ACCESS_TOKEN_TTL = "10m";
const IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_CACHE_TTL = 30;

// Keep these cookie settings identical to your login controller.
const refreshCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth"
};


const clearRefreshCookie = (res) => {
    res.clearCookie("refreshToken", refreshCookieOptions);
};

/**
 * Create durable auth.sessions + auth.refresh_tokens rows inside caller's open PostgreSQL TX.
 */
export const createSessionTx = async (client, { user, req }) => {
    const refreshToken = crypto.randomBytes(64).toString("hex");
    const refreshTokenHash = crypto
        .createHash("sha256")
        .update(refreshToken)
        .digest("hex");

    const now = new Date();
    const idleExpiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const absoluteExpiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const sessionResult = await client.query(
        `INSERT INTO auth.sessions (
            user_id,
            device_name,
            user_agent,
            status,
            created_at,
            last_used_at,
            idle_expires_at,
            absolute_expires_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
            user.id,
            "Unknown device",
            req?.headers?.["user-agent"] || "Unknown",
            "active",
            now,
            now,
            idleExpiresAt,
            absoluteExpiresAt
        ]
    );

    const session = sessionResult.rows[0];

    await client.query(
        `INSERT INTO auth.refresh_tokens (
            session_id,
            token_hash,
            status,
            issued_at,
            expires_at
        )
        VALUES ($1, $2, $3, $4, $5)`,
        [
            session.id,
            refreshTokenHash,
            "active",
            now,
            absoluteExpiresAt
        ]
    );

    await client.query(
        `UPDATE users.users
         SET last_login_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [user.id]
    );

    return { session, refreshToken, now };
};

/**
 * Seed Redis session cache, sign short-lived access JWT, and issue HttpOnly refresh cookie
 * using identical session posture across password login and Google OIDC sign-in.
 */
export const finalizeSessionCookieAndCache = async ({
    res,
    user,
    session,
    refreshToken,
    redis = redisClient
}) => {
    try {
        const sessionKey = `auth:session:${session.id}`;
        const userSessionsKey = `auth:user-sessions:${user.id}`;

        await redis.set(sessionKey, JSON.stringify(session), "EX", 3600);
        await redis.sadd(userSessionsKey, session.id);
        await redis.expire(userSessionsKey, 30 * 24 * 60 * 60);
    } catch (redisError) {
        console.error("Redis cache update failed:", redisError);
    }

    const payload = {
        user_id: user.id,
        session_id: session.id,
        email: user.email,
        full_name: user.full_name
    };

    const accessToken = await token(payload, {
        expiresIn: ACCESS_TOKEN_TTL
    });

    res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/api/auth",
        maxAge: 30 * 24 * 60 * 60 * 1000
    });

    const role = user.role || "customer";
    const publicUser = {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role,
        is_admin: role === "admin"
    };

    return { publicUser, accessToken };
};


const loginUser = async (req, res) => {
    const client = await pool.connect();

    try {
        const { email, password } = req.body ?? {};

        if (!email || !password) {
            return res.status(400).json({
                message: "Email and password are required"
            });
        }

        // 1. Find user
        const result = await client.query(
            `SELECT id, full_name, email, password_hash, account_status, role
             FROM users.users
             WHERE LOWER(email) = LOWER($1)`,
            [email.trim()]
        );

        if (!result.rows.length) {
            return res.status(401).json({
                message: "Invalid credentials"
            });
        }

        if (result.rows.length > 1) {
            console.error(
                `Duplicate user rows detected during login for ${email.trim().toLowerCase()}`
            );

            return res.status(500).json({
                message: "Account state conflict. Please contact support."
            });
        }

        const existingUser = result.rows[0];

        // 2. Check account status
        if (existingUser.account_status === "suspended") {
            return res.status(403).json({
                message: "Account is suspended. Please contact support."
            });
        }

        if (existingUser.account_status !== "active") {
            return res.status(403).json({
                message: "Please activate your account before logging in."
            });
        }

        // 3. Reject accounts without a local password credential before invoking bcrypt
        if (!existingUser.password_hash) {
            return res.status(401).json({
                message: "Invalid credentials"
            });
        }

        // 4. Verify password
        const isMatch = await bcrypt.compare(
            password,
            existingUser.password_hash
        );

        if (!isMatch) {
            return res.status(401).json({
                message: "Invalid credentials"
            });
        }

        // 5-6. Create session and refresh-token record atomically inside PostgreSQL TX
        await client.query("BEGIN");

        const { session, refreshToken, now: _sessionNow } = await createSessionTx(client, {
            user: existingUser,
            req
        });

        await client.query("COMMIT");

        // 7-10. Populate Redis session cache, sign JWT, set HttpOnly refresh cookie
        const { publicUser, accessToken } = await finalizeSessionCookieAndCache({
            res,
            user: existingUser,
            session,
            refreshToken
        });

        return res.status(200).json({
            message: "Login successful",
            user: publicUser,
            accessToken
        });

    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});

        console.error("Login error:", error);

        return res.status(500).json({
            message: "Server error"
        });

    } finally {
        client.release();
    }
};



const refreshTokenController = async (req, res) => {

    const oldTokenHash = req.refreshTokenHash;

    if (!oldTokenHash) {
        clearRefreshCookie(res);

        return res.status(401).json({
            message: "Refresh token missing"
        });
    }

    let client;
    let transactionOpen = false;

    let outcome = null;

    try {
        client = await pool.connect();

        // =========================================
        // STEP 1: BEGIN TRANSACTION
        // =========================================

        await client.query("BEGIN");
        transactionOpen = true;

        // =========================================
        // STEP 2: FIND THE REFRESH TOKEN
        // =========================================

        // This first query discovers the session ID.
        // We will lock the session before locking its token.

        const tokenLookup = await client.query(
            `SELECT id, session_id
             FROM auth.refresh_tokens
             WHERE token_hash = $1`,
            [oldTokenHash]
        );

        if (!tokenLookup.rows.length) {
            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(401).json({
                message: "Invalid refresh token"
            });
        }

        const tokenRecordId = tokenLookup.rows[0].id;
        const sessionId = tokenLookup.rows[0].session_id;

        // =========================================
        // STEP 3: LOCK THE SESSION
        // =========================================

        const sessionResult = await client.query(
            `SELECT
                s.id,
                s.user_id,
                s.status,
                s.last_used_at,
                s.idle_expires_at,
                s.absolute_expires_at,
                u.email,
                u.full_name,
                u.account_status,
                u.role

             FROM auth.sessions s

             JOIN users.users u
                ON u.id = s.user_id

             WHERE s.id = $1

             FOR UPDATE OF s`,
            [sessionId]
        );

        if (!sessionResult.rows.length) {
            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(401).json({
                message: "Session not found"
            });
        }

        const session = sessionResult.rows[0];

        // =========================================
        // STEP 4: LOCK THE REFRESH TOKEN
        // =========================================

        const tokenResult = await client.query(
            `SELECT id, session_id, status, expires_at
             FROM auth.refresh_tokens
             WHERE id = $1
               AND session_id = $2
               AND token_hash = $3

             FOR UPDATE`,
            [tokenRecordId, sessionId, oldTokenHash]
        );

        if (!tokenResult.rows.length) {
            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(401).json({
                message: "Invalid refresh token"
            });
        }

        const oldToken = tokenResult.rows[0];

        const now = new Date();

        // =========================================
        // STEP 5: CHECK SESSION STATUS
        // =========================================

        if (session.status !== "active") {
            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(401).json({
                message: "Session expired or revoked"
            });
        }

        // =========================================
        // STEP 6: DETECT REFRESH TOKEN REUSE
        // =========================================

        if (oldToken.status === "used") {

            // Someone is attempting to use an already
            // consumed refresh token.

            // Revoke this device's session.
            await client.query(
                `UPDATE auth.sessions
                 SET status = 'revoked',
                     revoked_at = CURRENT_TIMESTAMP,
                     revoke_reason = 'refresh_token_reuse'
                 WHERE id = $1
                   AND status = 'active'`,
                [sessionId]
            );

            // Revoke any remaining active refresh tokens
            // belonging to this session.
            await client.query(
                `UPDATE auth.refresh_tokens
                 SET status = 'revoked'
                 WHERE session_id = $1
                   AND status = 'active'`,
                [sessionId]
            );

            await client.query("COMMIT");
            transactionOpen = false;

            outcome = {
                type: "reuse",
                sessionId,
                userId: session.user_id
            };
        }

        // =========================================
        // STEP 7: CHECK TOKEN STATUS AND EXPIRATION
        // =========================================

        else if (oldToken.status !== "active") {

            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(401).json({
                message: "Refresh token is not active"
            });
        }

        else if (
            new Date(oldToken.expires_at) <= now ||
            new Date(session.idle_expires_at) <= now ||
            new Date(session.absolute_expires_at) <= now
        ) {

            // This session can no longer be refreshed.

            await client.query(
                `UPDATE auth.sessions
                 SET status = 'expired'
                 WHERE id = $1
                   AND status = 'active'`,
                [sessionId]
            );

            await client.query(
                `UPDATE auth.refresh_tokens
                 SET status = 'revoked'
                 WHERE session_id = $1
                   AND status = 'active'`,
                [sessionId]
            );

            await client.query("COMMIT");
            transactionOpen = false;

            outcome = {
                type: "expired",
                sessionId,
                userId: session.user_id
            };
        }

        // =========================================
        // STEP 8: CHECK ACCOUNT STATUS
        // =========================================

        else if (session.account_status !== "active") {

            await client.query("ROLLBACK");
            transactionOpen = false;

            clearRefreshCookie(res);

            return res.status(403).json({
                message: "Account is not active"
            });
        }

        // =========================================
        // STEP 9: PERFORM TOKEN ROTATION
        // =========================================

        else {

            // Generate a completely new refresh token.
            const newRefreshToken = crypto
                .randomBytes(64)
                .toString("hex");

            // Store only the hash in PostgreSQL.
            const newTokenHash = crypto
                .createHash("sha256")
                .update(newRefreshToken)
                .digest("hex");

            // Calculate the new idle expiration.
            // Never extend beyond absolute expiration.
            const absoluteExpiry = new Date(
                session.absolute_expires_at
            );

            const newIdleExpiry = new Date(
                Math.min(
                    now.getTime() + IDLE_TIMEOUT_MS,
                    absoluteExpiry.getTime()
                )
            );

            // 9A. Mark the old token as used.
            const consumedResult = await client.query(
                `UPDATE auth.refresh_tokens
                 SET status = 'used',
                     consumed_at = $2
                 WHERE id = $1
                   AND status = 'active'
                 RETURNING id`,
                [oldToken.id, now]
            );

            if (!consumedResult.rows.length) {
                throw new Error(
                    "Refresh token could not be consumed"
                );
            }

            // 9B. Insert the replacement refresh token.
            const newTokenResult = await client.query(
                `INSERT INTO auth.refresh_tokens (
                    session_id,
                    token_hash,
                    status,
                    issued_at,
                    expires_at
                 )
                 VALUES ($1, $2, 'active', $3, $4)
                 RETURNING id`,
                [
                    sessionId,
                    newTokenHash,
                    now,
                    absoluteExpiry
                ]
            );

            const newTokenId = newTokenResult.rows[0].id;

            // 9C. Link old token to its replacement.
            await client.query(
                `UPDATE auth.refresh_tokens
                 SET replaced_by_id = $2
                 WHERE id = $1`,
                [oldToken.id, newTokenId]
            );

            // 9D. Extend the session's idle expiration.
            const updatedSessionResult = await client.query(
                `UPDATE auth.sessions
                 SET last_used_at = $2,
                     idle_expires_at = $3
                 WHERE id = $1
                   AND status = 'active'
                 RETURNING
                    id,
                    user_id,
                    status,
                    last_used_at,
                    idle_expires_at,
                    absolute_expires_at`,
                [sessionId, now, newIdleExpiry]
            );

            if (!updatedSessionResult.rows.length) {
                throw new Error("Session update failed");
            }

            const updatedSession = updatedSessionResult.rows[0];

            // 9E. Generate a new access JWT.
            const accessToken = jwt.sign(
                {
                    user_id: session.user_id,
                    session_id: sessionId,
                    email: session.email,
                    full_name: session.full_name
                },
                config.JWT_SECRET,
                {
                    expiresIn: ACCESS_TOKEN_TTL,
                    algorithm: "HS256"
                }
            );

            // 9F. Commit all database changes together.
            await client.query("COMMIT");
            transactionOpen = false;

            outcome = {
                type: "success",
                session: updatedSession,
                userId: session.user_id,
                email: session.email,
                fullName: session.full_name,
                role: session.role || "customer",
                accessToken,
                newRefreshToken,
                absoluteExpiry
            };
        }

    } catch (error) {

        // Roll back only if the transaction is still open.
        if (transactionOpen && client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Refresh token error:", error);

        clearRefreshCookie(res);

        return res.status(503).json({
            message: "Authentication service temporarily unavailable"
        });

    } finally {

        if (client) {
            client.release();
        }
    }

    // =========================================
    // STEP 10: HANDLE REUSE / EXPIRATION
    // =========================================

    if (outcome.type === "reuse" || outcome.type === "expired") {

        // PostgreSQL has already committed the revocation.
        // Now invalidate Redis cache.
        try {
            await redisClient.del(
                `auth:session:${outcome.sessionId}`
            );

            await redisClient.srem(
                `auth:user-sessions:${outcome.userId}`,
                outcome.sessionId
            );

        } catch (redisError) {
            console.error("Redis invalidation failed:", redisError);
        }

        clearRefreshCookie(res);

        return res.status(401).json({
            message:
                outcome.type === "reuse"
                    ? "Refresh token reuse detected. Please sign in again."
                    : "Session expired. Please sign in again."
        });
    }

    // =========================================
    // STEP 11: UPDATE REDIS AFTER DB COMMIT
    // =========================================

    // PostgreSQL transaction has already committed.

    // Invalidate old cached session & user snapshot so refreshed role/status stays fresh
    try {
        await redisClient.del(
            `auth:session:${outcome.session.id}`,
            `auth:user:${outcome.userId}`
        );
    } catch (error) {
        console.error("Redis invalidation failed:", error);
    }

    // =========================================
    // STEP 12: SEND NEW REFRESH COOKIE
    // =========================================

    const remainingCookieLifetime =
        Math.max(0, outcome.absoluteExpiry.getTime() - Date.now());

    res.cookie(
        "refreshToken",
        outcome.newRefreshToken,
        {
            ...refreshCookieOptions,
            maxAge: remainingCookieLifetime
        }
    );

    // =========================================
    // STEP 13: SEND NEW ACCESS TOKEN
    // =========================================

    return res.status(200).json({
        message: "Token refreshed successfully",
        accessToken: outcome.accessToken,
        tokenType: "Bearer",
        expiresIn: 600,
        user: {
            id: outcome.userId,
            full_name: outcome.fullName,
            email: outcome.email,
            role: outcome.role,
            is_admin: outcome.role === "admin"
        }
    });
};


const getCurrentUser = async (req, res) => {
    try {
        const userId = req.user?.user_id;
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized" });
        }

        const result = await pool.query(
            `SELECT
                u.id,
                u.full_name,
                u.email,
                u.role,
                u.account_status,
                u.email_verified_at,
                u.created_at,
                u.last_login_at,
                (u.password_hash IS NOT NULL) AS has_password,
                COALESCE(
                    ARRAY_AGG(oi.provider) FILTER (WHERE oi.provider IS NOT NULL),
                    ARRAY[]::varchar[]
                ) AS linked_providers
             FROM users.users u
             LEFT JOIN users.oauth_identities oi ON oi.user_id = u.id
             WHERE u.id = $1
             GROUP BY u.id
             LIMIT 1`,
            [userId]
        );

        if (!result.rows.length) {
            return res.status(404).json({ message: "User not found" });
        }

        const user = result.rows[0];
        const role = user.role || "customer";
        return res.status(200).json({
            user: {
                ...user,
                role,
                is_admin: role === "admin"
            }
        });
    } catch (error) {
        console.error("Get current user error:", error);
        return res.status(500).json({ message: "Server error" });
    }
};


const getAllUsers = async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, full_name, email, role, account_status, created_at, last_login_at
             FROM users.users
             ORDER BY created_at DESC
             LIMIT 100`
        );
        res.status(200).json({ users: result.rows });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Server error" });
    }
};


const authController = {
  loginUser,
  getAllUsers,
  getCurrentUser,
  refreshTokenController
};


export default authController;