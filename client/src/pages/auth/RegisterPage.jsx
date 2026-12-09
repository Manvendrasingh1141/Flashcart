import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AuthLayout } from "../../components/layout/AuthLayout.jsx";
import { AlertBanner, Button, Input } from "../../components/ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { validateRegisterForm } from "../../utils/validation.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

export function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [form, setForm] = useState({ full_name: "", email: "", password: "" });
  const [fieldErrors, setFieldErrors] = useState({});
  const [serverError, setServerError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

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

    const errors = validateRegisterForm(form);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    setSubmitting(true);
    try {
      const normalizedEmail = form.email.trim().toLowerCase();
      const result = await register({
        full_name: form.full_name.trim(),
        email: normalizedEmail,
        password: form.password,
      });

      navigate(`/verify-email?email=${encodeURIComponent(normalizedEmail)}`, {
        state: {
          email: normalizedEmail,
          notice:
            result?.message ||
            "Registration successful. Enter the 6-digit verification code sent to your email.",
        },
      });
    } catch (err) {
      const apiErr = normalizeApiError(err);
      setServerError(apiErr);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="Create an account"
      subtitle="Join FlashCart to reserve timed drops and track orders."
      footer={
        <>
          Already have an account?{" "}
          <Link to="/login" className="font-medium text-[#171717] underline underline-offset-4">
            Sign in
          </Link>
        </>
      }
    >
      {serverError && (
        <AlertBanner
          tone="danger"
          title={serverError.status === 409 ? "Account already exists" : "Registration failed"}
          className="mb-5"
          action={
            serverError.status === 409 ? (
              <Link to="/login" className="text-[12px] font-medium underline">
                Sign in
              </Link>
            ) : null
          }
        >
          {getActionableErrorMessage(serverError)}
        </AlertBanner>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <Input
          label="Full name"
          name="full_name"
          autoComplete="name"
          placeholder="Aarav Mehta"
          value={form.full_name}
          onChange={handleChange("full_name")}
          error={fieldErrors.full_name}
          required
        />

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

        <Input
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          placeholder="At least 8 characters"
          hint="Maximum 72 UTF-8 bytes."
          value={form.password}
          onChange={handleChange("password")}
          error={fieldErrors.password}
          required
        />

        <Button type="submit" variant="primary" className="w-full" loading={submitting}>
          Create account
        </Button>
      </form>
    </AuthLayout>
  );
}
