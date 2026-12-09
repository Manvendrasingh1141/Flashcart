import { PasswordResetService } from "../../services/password-reset.service.js";
import { clearRefreshCookie } from "./logout.controller.js";
import { AppError } from "../../utils/app-error.js";

function handlePasswordResetError(res, err) {
    if (err instanceof AppError) {
        return res.status(err.statusCode).json({
            success: false,
            error: {
                code: err.code,
                message: err.message,
            },
            message: err.message,
        });
    }

    console.error("[PasswordResetController] Unexpected error:", err?.message || err);
    return res.status(503).json({
        success: false,
        error: {
            code: "PASSWORD_RESET_UNAVAILABLE",
            message: "Password reset service temporarily unavailable.",
        },
        message: "Password reset service temporarily unavailable.",
    });
}

export class PasswordResetController {
    static async forgotPassword(req, res) {
        try {
            const { email } = req.body ?? {};
            const result = await PasswordResetService.requestPasswordReset({ email });
            return res.status(200).json(result);
        } catch (err) {
            return handlePasswordResetError(res, err);
        }
    }

    static async verifyResetOtp(req, res) {
        try {
            const { email, otp } = req.body ?? {};
            const result = await PasswordResetService.verifyResetOtp({ email, otp });
            return res.status(200).json(result);
        } catch (err) {
            return handlePasswordResetError(res, err);
        }
    }

    static async resetPassword(req, res) {
        try {
            const { resetToken, newPassword, confirmPassword } = req.body ?? {};
            const result = await PasswordResetService.resetPassword({
                resetToken,
                newPassword,
                confirmPassword,
            });
            clearRefreshCookie(res);
            return res.status(200).json(result);
        } catch (err) {
            return handlePasswordResetError(res, err);
        }
    }
}
