import express from "express";
import authController from "../controllers/users/auth.controller.js";
import { authMiddleware } from "../middlewares/access.middleware.js";
import { authorizeAdmin } from "../middlewares/admin-auth.middleware.js";
import { refreshMiddleware } from "../middlewares/refresh.middleware.js";
import { logoutController, logoutAllController } from "../controllers/users/logout.controller.js";
import registerController from "../controllers/users/register.controller.js";
import { verifyEmailController } from "../controllers/users/verify-email.controller.js";
import resendOtpController from "../controllers/users/resend-otp.controller.js";
import { PasswordResetController } from "../controllers/users/password-reset.controller.js";
import { GoogleOAuthController } from "../controllers/users/google-oauth.controller.js";
import {
    authIpRateLimiter,
    loginIdentityRateLimiter,
    otpSendRateLimiter,
    otpVerifyRateLimiter,
    passwordResetSubmitRateLimiter
} from "../middlewares/rate-limit.middleware.js";

const authRouter = express.Router();

// Apply IP-level shielding across all auth requests
authRouter.use(authIpRateLimiter);

// Target-identity protected endpoints
authRouter.post("/register", registerController.registerUser);
authRouter.post("/login", loginIdentityRateLimiter, authController.loginUser);
authRouter.get("/me", authMiddleware, authController.getCurrentUser);
authRouter.get("/get-all-users", authMiddleware, authorizeAdmin, authController.getAllUsers);
authRouter.post("/refresh-token", refreshMiddleware, authController.refreshTokenController);
authRouter.post("/logout", authMiddleware, logoutController);
authRouter.post("/logout-all", authMiddleware, logoutAllController);
authRouter.post("/verify-email", otpVerifyRateLimiter, verifyEmailController);
authRouter.post("/resend-otp", otpSendRateLimiter, resendOtpController);

// Email OTP password reset routes (Step 74)
authRouter.post("/password/forgot", otpSendRateLimiter, PasswordResetController.forgotPassword);
authRouter.post("/password/verify-otp", otpVerifyRateLimiter, PasswordResetController.verifyResetOtp);
authRouter.post("/password/reset", passwordResetSubmitRateLimiter, PasswordResetController.resetPassword);

// Google OpenID Connect routes (Step 75)
authRouter.get("/google", GoogleOAuthController.startGoogleLogin);
authRouter.get("/google/callback", GoogleOAuthController.handleGoogleCallback);
authRouter.post("/google/link/start", authMiddleware, GoogleOAuthController.startGoogleLink);

export default authRouter;