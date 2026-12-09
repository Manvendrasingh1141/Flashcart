import { useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { authApi } from "../../api/index.js";
import { AuthLayout } from "../../components/layout/AuthLayout.jsx";
import { AlertBanner, Button, Input } from "../../components/ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { sanitizeAppRedirectPath, validateLoginForm } from "../../utils/validation.js";
import {
  getActionableErrorMessage,
  getOAuthErrorMessage,
  normalizeApiError,
} from "../../utils/errors.js";

function GoogleIcon() {
  return (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M21.6 12.23c0-.72-.06-1.41-.18-2.08H12v3.94h5.38a4.6 4.6 0 0 1-1.99 3.02v2.51h3.22c1.89-1.74 2.99-4.3 2.99-7.39z"
      />
      <path
        fill="#34A853"
        d="M12 22c2.7 0 4.96-.9 6.61-2.43l-3.22-2.51c-.89.6-2.03.96-3.39.96-2.61 0-4.82-1.76-5.61-4.13H3.06v2.59A9.99 9.99 0 0 0 12 22z"
      />
      <path
        fill="#FBBC05"
        d="M6.39 13.89A6 6 0 0 1 6.08 12c0-.66.11-1.3.31-1.89V7.52H3.06A10 10 0 0 0 2 12c0 1.61.39 3.14 1.06 4.48l3.33-2.59z"
      />
      <path
        fill="#EA4335"
        d="M12 5.98c1.47 0 2.79.51 3.83 1.5l2.87-2.87C16.95 2.99 14.7 2 12 2a9.99 9.99 0 0 0-8.94 5.52l3.33 2.59C7.18 7.74 9.39 5.98 12 5.98z"
      />
    </svg>
  );
}

export function LoginPage() {
  const { login, sessionNotice, dismissSessionNotice } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();

  const initialEmail = location.state?.email || "";
  const statusMessage = location.state?.verifiedMessage || location.state?.resetMessage || null;
  const oauthError = searchParams.get("oauthError") || searchParams.get("error");
  const fromPath = location.state?.from?.pathname
    ? `${location.state.from.pathname}${location.state.from.search || ""}`
    : null;

  const [form, setForm] = useState({ email: initialEmail, password: "" });
  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [redirectingGoogle, setRedirectingGoogle] = useState(false);

  const handleChange = (field) => (e) => {
    const value = e.target.value;
    setForm((prev) => ({ ...prev, [field]: value }));
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: null }));
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setServerError(null);
    dismissSessionNotice();

    const errors = validateLoginForm(form);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setSubmitting(true);
    try {
      const normalizedEmail = form.email.trim().toLowerCase();
      const data = await login({ email: normalizedEmail, password: form.password });
      const target = fromPath || (data?.user?.is_admin ? "/admin" : "/");
      navigate(target, { replace: true });
    } catch (err) {
      setServerError(normalizeApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const needsVerification =
    serverError?.status === 403 &&
    /activate your account/i.test(serverError?.message || "");

  const handleGoogleContinue = () => {
    setRedirectingGoogle(true);
    const safeRedirect = sanitizeAppRedirectPath(fromPath, "/");
    window.location.assign(authApi.getGoogleAuthUrl({ redirectTo: safeRedirect }));
  };

  return (
    <AuthLayout
      title="Sign in to FlashCart"
      subtitle="Access your orders, active drop reservations, and account."
      footer={
        <>
          New to FlashCart?{" "}
          <Link to="/register" className="font-medium text-[#171717] underline underline-offset-4">
            Create an account
          </Link>
        </>
      }
    >
      {statusMessage && !serverError && (
        <AlertBanner tone="success" className="mb-5">
          {statusMessage}
        </AlertBanner>
      )}

      {oauthError && !serverError && (
        <AlertBanner tone="danger" title="Google sign-in not completed" className="mb-5">
          {getOAuthErrorMessage(oauthError)}
        </AlertBanner>
      )}

      {sessionNotice && !serverError && (
        <AlertBanner tone="warning" className="mb-5">
          {sessionNotice}
        </AlertBanner>
      )}

      {serverError && (
        <AlertBanner
          tone="danger"
          title={needsVerification ? "Email verification required" : "Sign in failed"}
          className="mb-5"
          action={
            needsVerification ? (
              <Link
                to={`/verify-email?email=${encodeURIComponent(form.email.trim().toLowerCase())}`}
                className="text-[12px] font-medium underline"
              >
                Verify now
              </Link>
            ) : null
          }
        >
          {getActionableErrorMessage(serverError)}
        </AlertBanner>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <Input
          label="Email address"
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          value={form.email}
          onChange={handleChange("email")}
          error={fieldErrors.email}
          required
        />

        <div className="space-y-1.5">
          <Input
            label="Password"
            name="password"
            type="password"
            autoComplete="current-password"
            placeholder="Your password"
            value={form.password}
            onChange={handleChange("password")}
            error={fieldErrors.password}
            required
          />
          <div className="flex justify-end">
            <Link
              to="/forgot-password"
              state={{ email: form.email.trim().toLowerCase() }}
              className="text-[13px] font-medium text-[#C2410C] hover:text-[#9A3412] hover:underline"
            >
              Forgot password?
            </Link>
          </div>
        </div>

        <Button type="submit" variant="primary" className="w-full" loading={submitting}>
          Sign in
        </Button>
      </form>

      <div className="my-5 flex items-center gap-3">
        <div className="h-px flex-1 bg-[#E5E5E3]" />
        <span className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">or</span>
        <div className="h-px flex-1 bg-[#E5E5E3]" />
      </div>

      <Button
        type="button"
        variant="secondary"
        className="w-full justify-center gap-2"
        loading={redirectingGoogle}
        disabled={submitting}
        onClick={handleGoogleContinue}
      >
        <GoogleIcon />
        <span>Continue with Google</span>
      </Button>
    </AuthLayout>
  );
}
