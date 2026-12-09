import {
    GoogleOAuthService,
    OAUTH_TX_COOKIE_NAME,
    resolveSafeRedirectTarget,
} from "../../services/google-oauth.service.js";
import { AppError } from "../../utils/app-error.js";

const oauthTxCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth/google",
};

export class GoogleOAuthController {
    /**
     * GET /api/auth/google
     * Redirects browser to Google authorization endpoint with state, nonce, and PKCE S256.
     */
    static async startGoogleLogin(req, res) {
        try {
            const redirectTo = typeof req.query?.redirect === "string" ? req.query.redirect : "/";
            const { authorizeUrl, txBindingToken } =
                await GoogleOAuthService.initiateAuthorization({
                    mode: "login",
                    redirectTo,
                });

            res.cookie(OAUTH_TX_COOKIE_NAME, txBindingToken, {
                ...oauthTxCookieOptions,
                maxAge: 10 * 60 * 1000,
            });
            return res.redirect(302, authorizeUrl);
        } catch (err) {
            const code =
                err instanceof AppError ? err.code : "OAUTH_INITIATION_FAILED";
            try {
                const { origin } = resolveSafeRedirectTarget("/", undefined, "/");
                return res.redirect(
                    302,
                    GoogleOAuthService.buildErrorRedirectUrl({ origin, mode: "login", code })
                );
            } catch {
                const status = err instanceof AppError ? err.statusCode : 503;
                return res.status(status).json({
                    success: false,
                    error: { code, message: err?.message || "Google Sign-In unavailable." },
                });
            }
        }
    }

    /**
     * POST /api/auth/google/link/start
     * Authenticated endpoint so an active FlashCart user explicitly initiates linking a Google sub.
     */
    static async startGoogleLink(req, res) {
        try {
            const userId = req.user?.user_id;
            const redirectTo =
                typeof req.body?.redirect === "string" ? req.body.redirect : "/account";

            const { authorizeUrl, txBindingToken } =
                await GoogleOAuthService.initiateAuthorization({
                    mode: "link",
                    userId,
                    redirectTo,
                });

            res.cookie(OAUTH_TX_COOKIE_NAME, txBindingToken, {
                ...oauthTxCookieOptions,
                maxAge: 10 * 60 * 1000,
            });
            return res.status(200).json({ authorizeUrl });
        } catch (err) {
            const status = err instanceof AppError ? err.statusCode : 503;
            const code = err instanceof AppError ? err.code : "OAUTH_LINK_INIT_FAILED";
            const message = err?.message || "Unable to initiate Google account linking.";
            return res.status(status).json({
                success: false,
                error: { code, message },
                message,
            });
        }
    }

    /**
     * GET /api/auth/google/callback
     * Validates OAuth state/cookie/PKCE/OIDC token and establishes standard session or safe error redirect.
     */
    static async handleGoogleCallback(req, res) {
        const bindingCookie = req.cookies?.[OAUTH_TX_COOKIE_NAME];
        res.clearCookie(OAUTH_TX_COOKIE_NAME, oauthTxCookieOptions);

        try {
            const result = await GoogleOAuthService.handleCallback({
                code: req.query?.code,
                state: req.query?.state,
                providerError: req.query?.error,
                bindingCookie,
                req,
                res,
            });
            return res.redirect(302, result.redirectUrl);
        } catch (err) {
            const code =
                err instanceof AppError ? err.code : "OAUTH_CALLBACK_FAILED";
            const { origin } = resolveSafeRedirectTarget("/", undefined, "/");
            return res.redirect(
                302,
                GoogleOAuthService.buildErrorRedirectUrl({ origin, mode: "login", code })
            );
        }
    }
}
