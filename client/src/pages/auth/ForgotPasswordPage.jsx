import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { authApi } from "../../api/index.js";
import { AuthLayout } from "../../components/layout/AuthLayout.jsx";
import { AlertBanner, Button, Input } from "../../components/ui/index.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";
import { validateEmail, validateOtp, validatePasswordResetForm } from "../../utils/validation.js";

const RESEND_COOLDOWN_SECONDS = 60;

export function ForgotPasswordPage() {
  const location = useLocation();
  const navigate = useNavigate();

  const [step, setStep] = useState("email");
  const [email, setEmail] = useState(() => location.state?.email || "");
  const [otp, setOtp] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [resetGrantExpiresIn, setResetGrantExpiresIn] = useState(null);
  const [passwords, setPasswords] = useState({ newPassword: "", confirmPassword: "" });

  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState(null);
  const [serverErrorCode, setServerErrorCode] = useState(null);
  const [infoNotice, setInfoNotice] = useState(null);

  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  const clearFeedback = () => {
    setFieldErrors({});
    setServerError(null);
    setServerErrorCode(null);
  };

  const handleRequestOtp = async (e) => {
    e.preventDefault();
    clearFeedback();

    const normalizedEmail = email.trim().toLowerCase();
    const emailError = validateEmail(normalizedEmail);
    if (emailError) {
      setFieldErrors({ email: emailError });
      return;
    }

    setEmail(normalizedEmail);
    setSubmitting(true);
    try {
      const response = await authApi.requestPasswordReset({ email: normalizedEmail });
      setInfoNotice(
        response?.message ||
          "If an eligible account matches that email, a 6-digit password reset code has been sent."
      );
      setOtp("");
      setResetToken("");
      setCooldownSeconds(RESEND_COOLDOWN_SECONDS);
      setStep("otp");
    } catch (err) {
      const normalized = normalizeApiError(err);
      setServerErrorCode(normalized.code);
      setServerError(getActionableErrorMessage(normalized));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (cooldownSeconds > 0 || resending) return;
    clearFeedback();
    setResending(true);
    try {
      const response = await authApi.requestPasswordReset({ email });
      setInfoNotice(
        response?.message ||
          "A fresh 6-digit password reset code has been dispatched if the account is eligible."
      );
      setCooldownSeconds(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      const normalized = normalizeApiError(err);
      setServerErrorCode(normalized.code);
      setServerError(getActionableErrorMessage(normalized));
    } finally {
      setResending(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    clearFeedback();

    const trimmedOtp = otp.trim();
    const otpError = validateOtp(trimmedOtp);
    if (otpError) {
      setFieldErrors({ otp: otpError });
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.verifyPasswordResetOtp({
        email,
        otp: trimmedOtp,
      });

      if (!response?.resetToken) {
        setServerError("Verification succeeded without a reset grant. Request a new code.");
        return;
      }

      setResetToken(response.resetToken);
      setResetGrantExpiresIn(response.expiresInSeconds || 600);
      setOtp("");
      setInfoNotice("Code verified. Choose a new password to complete recovery.");
      setStep("password");
    } catch (err) {
      const normalized = normalizeApiError(err);
      setServerErrorCode(normalized.code);
      setServerError(getActionableErrorMessage(normalized));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    clearFeedback();

    const errors = validatePasswordResetForm(passwords);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    if (!resetToken) {
      setServerErrorCode("INVALID_RESET_GRANT");
      setServerError(
        "Your verification grant is missing or expired. Request a new verification code."
      );
      return;
    }

    setSubmitting(true);
    try {
      const response = await authApi.resetPassword({
        resetToken,
        newPassword: passwords.newPassword,
        confirmPassword: passwords.confirmPassword,
      });
      setResetToken("");
      setPasswords({ newPassword: "", confirmPassword: "" });
      setInfoNotice(
        response?.message || "Your password has been updated and active sessions were signed out."
      );
      setStep("success");
    } catch (err) {
      const normalized = normalizeApiError(err);
      setServerErrorCode(normalized.code);
      setServerError(getActionableErrorMessage(normalized));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestartFlow = () => {
    clearFeedback();
    setInfoNotice(null);
    setOtp("");
    setResetToken("");
    setPasswords({ newPassword: "", confirmPassword: "" });
    setStep("email");
  };

  const stepConfig = {
    email: {
      title: "Reset your password",
      subtitle: "Enter your registered email address to receive a 6-digit verification code.",
    },
    otp: {
      title: "Enter verification code",
      subtitle: `Enter the 6-digit reset code sent to ${email}.`,
    },
    password: {
      title: "Choose a new password",
      subtitle: resetGrantExpiresIn
        ? `Your reset grant stays valid for ${Math.max(1, Math.round(resetGrantExpiresIn / 60))} minutes.`
        : "Set a strong new password for your FlashCart account.",
    },
    success: {
      title: "Password updated",
      subtitle: "All previous sessions have been signed out for your security.",
    },
  }[step];

  return (
    <AuthLayout
      title={stepConfig.title}
      subtitle={stepConfig.subtitle}
      footer={
        <>
          Remembered your password?{" "}
          <Link to="/login" className="font-medium text-[#C2410C] hover:underline">
            Return to sign in
          </Link>
        </>
      }
    >
      {infoNotice && (
        <AlertBanner tone={step === "success" ? "success" : "info"} className="mb-4">
          {infoNotice}
        </AlertBanner>
      )}

      {serverError && (
        <AlertBanner tone="danger" className="mb-4">
          <div>{serverError}</div>
          {(serverErrorCode === "INVALID_RESET_GRANT" ||
            serverErrorCode === "OTP_ATTEMPTS_EXCEEDED") && (
            <button
              type="button"
              onClick={handleRestartFlow}
              className="mt-2 text-[12px] font-medium underline underline-offset-2"
            >
              Request a fresh verification code
            </button>
          )}
        </AlertBanner>
      )}

      {step === "email" && (
        <form onSubmit={handleRequestOtp} className="space-y-4" noValidate>
          <Input
            label="Registered Email Address"
            name="email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldErrors.email) setFieldErrors({});
              if (serverError) setServerError(null);
            }}
            error={fieldErrors.email}
            required
          />

          <Button type="submit" variant="primary" className="w-full" loading={submitting}>
            Send Verification Code
          </Button>
        </form>
      )}

      {step === "otp" && (
        <form onSubmit={handleVerifyOtp} className="space-y-4" noValidate>
          <Input
            label="6-Digit Verification Code"
            name="otp"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="000000"
            value={otp}
            onChange={(e) => {
              const cleaned = e.target.value.replace(/\D/g, "").slice(0, 6);
              setOtp(cleaned);
              if (fieldErrors.otp) setFieldErrors({});
              if (serverError) setServerError(null);
            }}
            error={fieldErrors.otp}
            className="text-center text-[18px] font-semibold tracking-[0.25em] tabular-nums"
            required
          />

          <Button type="submit" variant="primary" className="w-full" loading={submitting}>
            Verify Code
          </Button>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[13px]">
            <button
              type="button"
              onClick={handleResendOtp}
              disabled={cooldownSeconds > 0 || resending}
              className="font-medium text-[#C2410C] transition-colors hover:underline disabled:cursor-not-allowed disabled:text-[#737373] disabled:no-underline"
            >
              {resending
                ? "Sending..."
                : cooldownSeconds > 0
                  ? `Resend code in ${cooldownSeconds}s`
                  : "Resend code"}
            </button>

            <button
              type="button"
              onClick={handleRestartFlow}
              className="text-[#525252] transition-colors hover:text-[#171717] hover:underline"
            >
              Use another email
            </button>
          </div>
        </form>
      )}

      {step === "password" && (
        <form onSubmit={handleResetPassword} className="space-y-4" noValidate>
          <Input
            label="New Password"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            placeholder="At least 8 characters"
            value={passwords.newPassword}
            onChange={(e) => {
              setPasswords((prev) => ({ ...prev, newPassword: e.target.value }));
              if (fieldErrors.newPassword) {
                setFieldErrors((prev) => ({ ...prev, newPassword: null }));
              }
              if (serverError) setServerError(null);
            }}
            error={fieldErrors.newPassword}
            required
          />

          <Input
            label="Confirm New Password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            placeholder="Repeat your new password"
            value={passwords.confirmPassword}
            onChange={(e) => {
              setPasswords((prev) => ({ ...prev, confirmPassword: e.target.value }));
              if (fieldErrors.confirmPassword) {
                setFieldErrors((prev) => ({ ...prev, confirmPassword: null }));
              }
              if (serverError) setServerError(null);
            }}
            error={fieldErrors.confirmPassword}
            required
          />

          <Button type="submit" variant="primary" className="w-full" loading={submitting}>
            Reset Password
          </Button>
        </form>
      )}

      {step === "success" && (
        <div className="space-y-4">
          <Button
            type="button"
            variant="primary"
            className="w-full"
            onClick={() =>
              navigate("/login", {
                replace: true,
                state: {
                  email,
                  resetMessage: "Your password has been updated. Sign in with your new password.",
                },
              })
            }
          >
            Continue to Sign In
          </Button>
        </div>
      )}
    </AuthLayout>
  );
}
