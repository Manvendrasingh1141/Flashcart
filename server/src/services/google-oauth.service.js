import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import config from "../configs/env.js";
import pool from "../configs/postgres.js";
import { redisClient } from "../configs/redis.js";
import { CONSUME_OAUTH_STATE_SCRIPT } from "../redis-scripts/oauth.script.js";
import {
    createSessionTx,
    finalizeSessionCookieAndCache,
} from "../controllers/users/auth.controller.js";
import { AppError } from "../utils/app-error.js";

const OAUTH_STATE_TTL_SECONDS = 600;
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const GOOGLE_SCOPES = ["openid", "email", "profile"];
export const OAUTH_TX_COOKIE_NAME = "fc_oauth_tx";

const sha256Hex = (value) =>
    crypto.createHash("sha256").update(String(value || "")).digest("hex");

const timingSafeEqualStrings = (a, b) => {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

export const getOAuthStateRedisKey = (state) =>
    `auth:oauth:google:state:${sha256Hex(state)}`;

export function isGoogleOAuthConfigured(envConfig = config) {
    return Boolean(
        envConfig?.GOOGLE_CLIENT_ID &&
            envConfig?.GOOGLE_CLIENT_SECRET &&
            envConfig?.GOOGLE_CALLBACK_URL
    );
}

/**
 * Build an explicit allowlist of trusted frontend origins from GOOGLE_ALLOWED_REDIRECT_URL.
 */
export function getAllowedRedirectOrigins(envConfig = config) {
    const raw = String(envConfig?.GOOGLE_ALLOWED_REDIRECT_URL || "");
    const origins = [];
    for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        try {
            const parsed = new URL(trimmed);
            if (["http:", "https:"].includes(parsed.protocol)) {
                origins.push(parsed.origin);
            }
        } catch {
            // Skip malformed entry cleanly
        }
    }
    if (origins.length === 0 && envConfig?.NODE_ENV !== "production") {
        origins.push("http://localhost:5173");
    }
    return [...new Set(origins)];
}

/**
 * Validate redirect paths/URLs strictly against explicit allowed origins to prevent open redirects.
 */
export function resolveSafeRedirectTarget(rawTarget, envConfig = config, defaultPath = "/") {
    const allowedOrigins = getAllowedRedirectOrigins(envConfig);
    const defaultOrigin = allowedOrigins[0] || "";

    if (!defaultOrigin) {
        throw new AppError(
            "No allowed Google OAuth redirect origin is configured.",
            500,
            "OAUTH_REDIRECT_MISCONFIGURED"
        );
    }

    if (typeof rawTarget !== "string" || !rawTarget.trim()) {
        return { origin: defaultOrigin, path: defaultPath };
    }

    const trimmed = rawTarget.trim();
    if (/[\r\n]/.test(trimmed)) {
        throw new AppError("Invalid redirect destination.", 400, "INVALID_REDIRECT");
    }

    // Disallow protocol-relative or backslash tricks such as //evil.com or /\evil.com
    if (trimmed.startsWith("/")) {
        if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
            throw new AppError("Invalid redirect destination.", 400, "INVALID_REDIRECT");
        }
        return { origin: defaultOrigin, path: trimmed };
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new AppError("Invalid redirect destination.", 400, "INVALID_REDIRECT");
    }

    if (parsed.username || parsed.password || !allowedOrigins.includes(parsed.origin)) {
        throw new AppError("Redirect destination is not in allowlist.", 400, "INVALID_REDIRECT");
    }

    return {
        origin: parsed.origin,
        path: `${parsed.pathname}${parsed.search}${parsed.hash}` || defaultPath,
    };
}

function createGoogleOAuthClient(envConfig = config) {
    return new OAuth2Client(
        envConfig.GOOGLE_CLIENT_ID,
        envConfig.GOOGLE_CLIENT_SECRET,
        envConfig.GOOGLE_CALLBACK_URL
    );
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

export class GoogleOAuthService {
    /**
     * Generate cryptographically random state, nonce, S256 PKCE verifier/challenge,
     * and browser-binding cookie token stored server-side in Redis before redirecting to Google.
     */
    static async initiateAuthorization({
        mode = "login",
        userId = null,
        redirectTo = "/",
        envConfig = config,
        redis = redisClient,
        oauthClient = null,
    } = {}) {
        if (!isGoogleOAuthConfigured(envConfig)) {
            throw new AppError(
                "Google Sign-In is not configured on this server.",
                503,
                "GOOGLE_OAUTH_NOT_CONFIGURED"
            );
        }

        if (!["login", "link"].includes(mode)) {
            throw new AppError("Invalid OAuth mode.", 400, "INVALID_OAUTH_MODE");
        }
        if (mode === "link" && !userId) {
            throw new AppError(
                "Authentication is required before linking a Google account.",
                401,
                "UNAUTHORIZED"
            );
        }

        const safeTarget = resolveSafeRedirectTarget(
            redirectTo,
            envConfig,
            mode === "link" ? "/account" : "/"
        );

        const state = crypto.randomBytes(32).toString("base64url");
        const nonce = crypto.randomBytes(32).toString("base64url");
        const codeVerifier = crypto.randomBytes(32).toString("base64url");
        const codeChallenge = crypto
            .createHash("sha256")
            .update(codeVerifier)
            .digest("base64url");
        const txBindingToken = crypto.randomBytes(24).toString("base64url");

        const txPayload = {
            purpose: mode,
            expected_user_id: userId ? String(userId) : null,
            nonce,
            code_verifier: codeVerifier,
            redirect_origin: safeTarget.origin,
            redirect_path: safeTarget.path,
            binding_hash: sha256Hex(txBindingToken),
            created_at: Date.now(),
        };

        try {
            await redis.set(
                getOAuthStateRedisKey(state),
                JSON.stringify(txPayload),
                "EX",
                OAUTH_STATE_TTL_SECONDS
            );
        } catch (redisErr) {
            console.error("[GoogleOAuth] Redis state persistence failed:", redisErr?.message || redisErr);
            throw new AppError(
                "Authentication service temporarily unavailable.",
                503,
                "OAUTH_STATE_STORE_UNAVAILABLE"
            );
        }

        const client = oauthClient || createGoogleOAuthClient(envConfig);
        const authorizeUrl = client.generateAuthUrl({
            access_type: "online",
            scope: GOOGLE_SCOPES,
            state,
            nonce,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
            prompt: "select_account",
        });

        return {
            authorizeUrl,
            txBindingToken,
            redirectOrigin: safeTarget.origin,
        };
    }

    /**
     * Validate state & browser binding cookie atomically, exchange authorization code on backend,
     * verify OIDC ID-token signature/issuer/audience/expiration/nonce/email_verified,
     * enforce safe linking rules, and establish standard FlashCart session.
     */
    static async handleCallback({
        code,
        state,
        providerError,
        bindingCookie,
        req,
        res,
        envConfig = config,
        dbPool = pool,
        redis = redisClient,
        oauthClient = null,
    }) {
        const defaultTarget = resolveSafeRedirectTarget("/", envConfig, "/");
        let consumedState = null;

        if (typeof state === "string" && state.trim()) {
            try {
                const rawResult = await redis.eval(
                    CONSUME_OAUTH_STATE_SCRIPT,
                    1,
                    getOAuthStateRedisKey(state.trim())
                );
                const [found, rawJson] = rawResult;
                if (Number(found) === 1 && rawJson) {
                    consumedState = JSON.parse(rawJson);
                }
            } catch (err) {
                console.error("[GoogleOAuth] State consumption error:", err?.message || err);
                throw new AppError(
                    "Authentication service temporarily unavailable.",
                    503,
                    "OAUTH_STATE_STORE_UNAVAILABLE"
                );
            }
        }

        const safeOrigin = consumedState?.redirect_origin || defaultTarget.origin;
        const mode = consumedState?.purpose === "link" ? "link" : "login";

        // 1. Handle user cancellation or upstream provider error cleanly
        if (providerError) {
            const errorCode =
                providerError === "access_denied" ? "OAUTH_CANCELLED" : "OAUTH_PROVIDER_ERROR";
            return {
                outcome: "error",
                mode,
                code: errorCode,
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: errorCode,
                }),
            };
        }

        if (!isGoogleOAuthConfigured(envConfig)) {
            return {
                outcome: "error",
                mode,
                code: "GOOGLE_OAUTH_NOT_CONFIGURED",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "GOOGLE_OAUTH_NOT_CONFIGURED",
                }),
            };
        }

        // 2. Verify single-use state + HttpOnly browser transaction cookie binding (anti-CSRF / replay)
        if (
            !consumedState ||
            typeof code !== "string" ||
            !code.trim() ||
            typeof bindingCookie !== "string" ||
            !bindingCookie.trim() ||
            !timingSafeEqualStrings(sha256Hex(bindingCookie.trim()), consumedState.binding_hash)
        ) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_STATE",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_STATE",
                }),
            };
        }

        // 3. Server-side authorization code exchange (with PKCE verifier + client secret)
        const client = oauthClient || createGoogleOAuthClient(envConfig);
        let idToken;
        try {
            const tokenResponse = await client.getToken({
                code: code.trim(),
                codeVerifier: consumedState.code_verifier,
                redirect_uri: envConfig.GOOGLE_CALLBACK_URL,
            });
            idToken = tokenResponse?.tokens?.id_token;
        } catch (exchangeErr) {
            console.error("[GoogleOAuth] Code exchange failed:", exchangeErr?.message || exchangeErr);
            return {
                outcome: "error",
                mode,
                code: "OAUTH_CODE_EXCHANGE_FAILED",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_CODE_EXCHANGE_FAILED",
                }),
            };
        }

        if (!idToken) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_TOKEN",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_TOKEN",
                }),
            };
        }

        // 4. Cryptographic ID-token verification (signature, iss, aud, exp) + explicit claim checks
        let payload;
        try {
            const ticket = await client.verifyIdToken({
                idToken,
                audience: envConfig.GOOGLE_CLIENT_ID,
            });
            payload = ticket?.getPayload();
        } catch (verifyErr) {
            console.error("[GoogleOAuth] ID token verification failed:", verifyErr?.message || verifyErr);
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_TOKEN",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_TOKEN",
                }),
            };
        }

        const nowSeconds = Math.floor(Date.now() / 1000);
        if (
            !payload ||
            !GOOGLE_ISSUERS.has(payload.iss) ||
            payload.aud !== envConfig.GOOGLE_CLIENT_ID ||
            !Number.isFinite(Number(payload.exp)) ||
            Number(payload.exp) <= nowSeconds
        ) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_TOKEN",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_TOKEN",
                }),
            };
        }

        if (!timingSafeEqualStrings(payload.nonce, consumedState.nonce)) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_NONCE",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_NONCE",
                }),
            };
        }

        const providerSubject = typeof payload.sub === "string" ? payload.sub.trim() : "";
        const normalizedEmail =
            typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
        if (!providerSubject || !normalizedEmail) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_INVALID_PROFILE",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_INVALID_PROFILE",
                }),
            };
        }

        if (payload.email_verified !== true) {
            return {
                outcome: "error",
                mode,
                code: "OAUTH_EMAIL_NOT_VERIFIED",
                redirectOrigin: safeOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: safeOrigin,
                    mode,
                    code: "OAUTH_EMAIL_NOT_VERIFIED",
                }),
            };
        }

        const displayName =
            typeof payload.name === "string" && payload.name.trim()
                ? payload.name.trim().slice(0, 120)
                : normalizedEmail.split("@")[0].slice(0, 120);

        // 5. Execute explicit account link OR Google sign-in / customer signup inside PostgreSQL TX
        if (mode === "link") {
            return this._handleExplicitLink({
                expectedUserId: consumedState.expected_user_id,
                providerSubject,
                normalizedEmail,
                redirectOrigin: safeOrigin,
                redirectPath: consumedState.redirect_path || "/account",
                dbPool,
            });
        }

        return this._handleLoginOrSignup({
            providerSubject,
            normalizedEmail,
            displayName,
            redirectOrigin: safeOrigin,
            redirectPath: consumedState.redirect_path || "/",
            req,
            res,
            dbPool,
            redis,
        });
    }

    static async _handleExplicitLink({
        expectedUserId,
        providerSubject,
        normalizedEmail,
        redirectOrigin,
        redirectPath,
        dbPool,
    }) {
        const dbClient = await dbPool.connect();
        let txOpen = false;
        try {
            await dbClient.query("BEGIN");
            txOpen = true;

            const userRes = await dbClient.query(
                `SELECT id, email, account_status
                 FROM users.users
                 WHERE id = $1
                 FOR UPDATE`,
                [expectedUserId]
            );
            if (!userRes.rows.length || userRes.rows[0].account_status !== "active") {
                await dbClient.query("ROLLBACK");
                txOpen = false;
                return {
                    outcome: "error",
                    mode: "link",
                    code: "ACCOUNT_NOT_ELIGIBLE",
                    redirectOrigin,
                    redirectUrl: this.buildErrorRedirectUrl({
                        origin: redirectOrigin,
                        mode: "link",
                        code: "ACCOUNT_NOT_ELIGIBLE",
                    }),
                };
            }

            const existingRes = await dbClient.query(
                `SELECT id, user_id, provider_subject
                 FROM users.oauth_identities
                 WHERE provider = 'google'
                   AND (provider_subject = $1 OR user_id = $2)
                 FOR UPDATE`,
                [providerSubject, expectedUserId]
            );

            for (const row of existingRes.rows) {
                if (row.provider_subject === providerSubject && row.user_id !== expectedUserId) {
                    await dbClient.query("ROLLBACK");
                    txOpen = false;
                    return {
                        outcome: "error",
                        mode: "link",
                        code: "OAUTH_IDENTITY_IN_USE",
                        redirectOrigin,
                        redirectUrl: this.buildErrorRedirectUrl({
                            origin: redirectOrigin,
                            mode: "link",
                            code: "OAUTH_IDENTITY_IN_USE",
                        }),
                    };
                }
                if (row.user_id === expectedUserId && row.provider_subject !== providerSubject) {
                    await dbClient.query("ROLLBACK");
                    txOpen = false;
                    return {
                        outcome: "error",
                        mode: "link",
                        code: "ACCOUNT_ALREADY_LINKED",
                        redirectOrigin,
                        redirectUrl: this.buildErrorRedirectUrl({
                            origin: redirectOrigin,
                            mode: "link",
                            code: "ACCOUNT_ALREADY_LINKED",
                        }),
                    };
                }
            }

            if (existingRes.rows.length === 0) {
                await dbClient.query(
                    `INSERT INTO users.oauth_identities (user_id, provider, provider_subject, provider_email)
                     VALUES ($1, 'google', $2, $3)`,
                    [expectedUserId, providerSubject, normalizedEmail]
                );
            } else {
                await dbClient.query(
                    `UPDATE users.oauth_identities
                     SET provider_email = $1,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $2`,
                    [normalizedEmail, existingRes.rows[0].id]
                );
            }

            await recordSecurityEvent(dbClient, {
                userId: expectedUserId,
                eventType: "google_account_linked",
                metadata: { provider: "google" },
            });

            await dbClient.query("COMMIT");
            txOpen = false;

            const safeDest = new URL(redirectPath.startsWith("/") ? redirectPath : "/account", redirectOrigin);
            safeDest.searchParams.set("googleLinked", "1");

            return {
                outcome: "linked",
                mode: "link",
                redirectOrigin,
                redirectUrl: safeDest.toString(),
            };
        } catch (err) {
            if (txOpen) await dbClient.query("ROLLBACK").catch(() => {});
            console.error("[GoogleOAuth] Account linking error:", err?.message || err);
            return {
                outcome: "error",
                mode: "link",
                code: "OAUTH_LINK_FAILED",
                redirectOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: redirectOrigin,
                    mode: "link",
                    code: "OAUTH_LINK_FAILED",
                }),
            };
        } finally {
            dbClient.release();
        }
    }

    static async _handleLoginOrSignup({
        providerSubject,
        normalizedEmail,
        displayName,
        redirectOrigin,
        redirectPath,
        req,
        res,
        dbPool,
        redis,
    }) {
        const dbClient = await dbPool.connect();
        let txOpen = false;
        let userRow = null;
        let sessionObj = null;
        let refreshToken = null;
        let isNewUser = false;

        try {
            await dbClient.query("BEGIN");
            txOpen = true;

            const identityRes = await dbClient.query(
                `SELECT oi.id AS oauth_id,
                        oi.provider_email,
                        u.id,
                        u.full_name,
                        u.email,
                        u.role,
                        u.account_status
                 FROM users.oauth_identities oi
                 JOIN users.users u ON u.id = oi.user_id
                 WHERE oi.provider = 'google'
                   AND oi.provider_subject = $1
                 FOR UPDATE OF oi, u`,
                [providerSubject]
            );

            if (identityRes.rows.length > 0) {
                userRow = identityRes.rows[0];
                if (userRow.account_status !== "active") {
                    await dbClient.query("ROLLBACK");
                    txOpen = false;
                    return {
                        outcome: "error",
                        mode: "login",
                        code: "ACCOUNT_SUSPENDED",
                        redirectOrigin,
                        redirectUrl: this.buildErrorRedirectUrl({
                            origin: redirectOrigin,
                            mode: "login",
                            code: "ACCOUNT_SUSPENDED",
                        }),
                    };
                }

                if (userRow.provider_email !== normalizedEmail) {
                    await dbClient.query(
                        `UPDATE users.oauth_identities
                         SET provider_email = $1,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE id = $2`,
                        [normalizedEmail, userRow.oauth_id]
                    );
                }

                const createdSession = await createSessionTx(dbClient, { user: userRow, req });
                sessionObj = createdSession.session;
                refreshToken = createdSession.refreshToken;

                await recordSecurityEvent(dbClient, {
                    userId: userRow.id,
                    eventType: "google_login",
                    metadata: { provider: "google" },
                });

                await dbClient.query("COMMIT");
                txOpen = false;
            } else {
                // No existing Google sub mapping: check if local account shares email (ANTI-TAKEOVER GUARD)
                const existingEmailRes = await dbClient.query(
                    `SELECT id, account_status
                     FROM users.users
                     WHERE LOWER(email) = $1
                     FOR UPDATE`,
                    [normalizedEmail]
                );

                if (existingEmailRes.rows.length > 0) {
                    await recordSecurityEvent(dbClient, {
                        userId: existingEmailRes.rows[0].id,
                        eventType: "google_login_conflict_blocked",
                        metadata: { provider: "google", reason: "email_exists_without_link" },
                    });
                    await dbClient.query("COMMIT");
                    txOpen = false;
                    return {
                        outcome: "error",
                        mode: "login",
                        code: "ACCOUNT_LINK_REQUIRED",
                        redirectOrigin,
                        redirectUrl: this.buildErrorRedirectUrl({
                            origin: redirectOrigin,
                            mode: "login",
                            code: "ACCOUNT_LINK_REQUIRED",
                        }),
                    };
                }

                // New Google customer account: strictly default customer role, password_hash = NULL
                const insertedUserRes = await dbClient.query(
                    `INSERT INTO users.users (
                        full_name,
                        email,
                        password_hash,
                        role,
                        account_status,
                        email_verified_at
                     )
                     VALUES ($1, $2, NULL, 'customer', 'active', CURRENT_TIMESTAMP)
                     RETURNING id, full_name, email, role, account_status`,
                    [displayName, normalizedEmail]
                );
                userRow = insertedUserRes.rows[0];
                isNewUser = true;

                await dbClient.query(
                    `INSERT INTO users.oauth_identities (user_id, provider, provider_subject, provider_email)
                     VALUES ($1, 'google', $2, $3)`,
                    [userRow.id, providerSubject, normalizedEmail]
                );

                const createdSession = await createSessionTx(dbClient, { user: userRow, req });
                sessionObj = createdSession.session;
                refreshToken = createdSession.refreshToken;

                await recordSecurityEvent(dbClient, {
                    userId: userRow.id,
                    eventType: "google_user_registered",
                    metadata: { provider: "google", role: "customer" },
                });

                await dbClient.query("COMMIT");
                txOpen = false;
            }
        } catch (err) {
            if (txOpen) await dbClient.query("ROLLBACK").catch(() => {});
            console.error("[GoogleOAuth] Identity resolution failed:", err?.message || err);
            return {
                outcome: "error",
                mode: "login",
                code: "OAUTH_SERVER_ERROR",
                redirectOrigin,
                redirectUrl: this.buildErrorRedirectUrl({
                    origin: redirectOrigin,
                    mode: "login",
                    code: "OAUTH_SERVER_ERROR",
                }),
            };
        } finally {
            dbClient.release();
        }

        const { publicUser } = await finalizeSessionCookieAndCache({
            res,
            user: userRow,
            session: sessionObj,
            refreshToken,
            redis,
        });

        const callbackDest = new URL("/auth/google/callback", redirectOrigin);
        callbackDest.searchParams.set("status", "success");
        if (redirectPath && redirectPath !== "/") {
            callbackDest.searchParams.set("redirect", redirectPath);
        }
        if (isNewUser) {
            callbackDest.searchParams.set("isNewUser", "1");
        }

        return {
            outcome: "authenticated",
            mode: "login",
            isNewUser,
            user: publicUser,
            redirectOrigin,
            redirectUrl: callbackDest.toString(),
        };
    }

    static buildErrorRedirectUrl({ origin, mode = "login", code = "OAUTH_PROVIDER_ERROR" }) {
        const dest = new URL(mode === "link" ? "/account" : "/login", origin);
        dest.searchParams.set("oauthError", code);
        return dest.toString();
    }
}
