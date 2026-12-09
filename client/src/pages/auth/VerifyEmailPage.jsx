import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AuthLayout } from "../../components/layout/AuthLayout.jsx";
import { AlertBanner, Button, Input } from "../../components/ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { validateEmail, validateOtp } from "../../utils/validation.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

export function VerifyEmailPage() {
  const { verifyEmail, resendOtp } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const initialEmail = location.state?.email || searchParams.get("email") || "";
  const [email, setEmail] = useState(initialEmail);
  const [otp, setOtp] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [banner, setBanner] = useState(
    location.state?.notice ? { tone: "info", text: location.state.notice } : null
  );
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (cooldownSeconds <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldownSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setBanner(null);

    const emailErr = validateEmail(email);
    const otpErr = validateOtp(otp);
    if (emailErr || otpErr) {
      setFieldErrors({ email: emailErr, otp: otpErr });
      return;
    }

    setSubmitting(true);
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const res = await verifyEmail({ email: normalizedEmail, otp: otp.trim() });
      navigate("/login", {
        replace: true,
        state: {
          email: normalizedEmail,
          verifiedMessage: res?.message || "Email verified successfully. You can now sign in.",
        },
      });
    } catch (err) {
      const apiErr = normalizeApiError(err);
      if (apiErr.retryAfterSeconds) {
        setCooldownSeconds(apiErr.retryAfterSeconds);
      }
      setBanner({ tone: "danger", text: getActionableErrorMessage(apiErr) });
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    const emailErr = validateEmail(email);
    if (emailErr) {
      setFieldErrors((prev) => ({ ...prev, email: emailErr }));
      return;
    }

    setBanner(null);
    setResending(true);
    try {
      const res = await resendOtp({ email: email.trim().toLowerCase() });
      setCooldownSeconds(30);
      setBanner({
        tone: "success",
        text: res?.message || "If your account requires verification, a code has been sent.",
      });
    } catch (err) {
      const apiErr = normalizeApiError(err);
      if (apiErr.retryAfterSeconds) {
        setCooldownSeconds(apiErr.retryAfterSeconds);
      }
      setBanner({ tone: "danger", text: getActionableErrorMessage(apiErr) });
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthLayout
      title="Verify your email"
      subtitle="Enter the 6-digit verification code delivered to your inbox."
      footer={
        <>
          Ready to sign in?{" "}
          <Link to="/login" className="font-medium text-[#171717] underline underline-offset-4">
            Back to sign in
          </Link>
        </>
      }
    >
      {banner && (
        <AlertBanner tone={banner.tone} className="mb-5">
          {banner.text}
        </AlertBanner>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <Input
          label="Email address"
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: null }));
          }}
          error={fieldErrors.email}
          required
        />

        <Input
          label="Verification code"
          name="otp"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="6-digit code"
          className="tabular-nums tracking-[0.2em]"
          value={otp}
          onChange={(e) => {
            const digitsOnly = e.target.value.replace(/\D/g, "").slice(0, 6);
            setOtp(digitsOnly);
            if (fieldErrors.otp) setFieldErrors((p) => ({ ...p, otp: null }));
          }}
          error={fieldErrors.otp}
          required
        />

        <Button type="submit" variant="primary" className="w-full" loading={submitting}>
          Verify email
        </Button>

        <div className="flex items-center justify-between border-t border-[#E5E5E3] pt-4 text-[13px]">
          <span className="text-[#525252]">Did not receive a code?</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={resending}
            disabled={cooldownSeconds > 0}
            onClick={handleResend}
          >
            {cooldownSeconds > 0 ? `Resend in ${cooldownSeconds}s` : "Resend code"}
          </Button>
        </div>
      </form>
    </AuthLayout>
  );
}
