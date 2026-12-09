import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AuthLayout } from "../../components/layout/AuthLayout.jsx";
import { AlertBanner, Button } from "../../components/ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { getActionableErrorMessage, getOAuthErrorMessage, normalizeApiError } from "../../utils/errors.js";
import { sanitizeAppRedirectPath } from "../../utils/validation.js";

export function GoogleCallbackPage() {
  const { completeOAuthLogin } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const startedRef = useRef(false);

  const [errorMessage, setErrorMessage] = useState(null);

  const status = searchParams.get("status");
  const oauthError = searchParams.get("oauthError") || searchParams.get("error");
  const safeRedirect = sanitizeAppRedirectPath(searchParams.get("redirect"), "/");

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    if (oauthError) {
      setErrorMessage(getOAuthErrorMessage(oauthError));
      return;
    }

    if (status !== "success") {
      setErrorMessage(
        "Google sign-in did not return a completed authorization status. Please sign in again."
      );
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        await completeOAuthLogin();
        if (!cancelled) {
          navigate(safeRedirect, { replace: true });
        }
      } catch (err) {
        if (!cancelled) {
          const normalized = normalizeApiError(err);
          setErrorMessage(
            getActionableErrorMessage(normalized) ||
              "Unable to complete Google sign-in session restoration."
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [completeOAuthLogin, navigate, oauthError, safeRedirect, status]);

  if (errorMessage) {
    return (
      <AuthLayout
        title="Google sign-in unavailable"
        subtitle="We could not complete your sign-in session."
      >
        <AlertBanner tone="danger" className="mb-5">
          {errorMessage}
        </AlertBanner>
        <div className="space-y-3">
          <Button
            type="button"
            variant="primary"
            className="w-full"
            onClick={() => navigate("/login", { replace: true })}
          >
            Return to Sign In
          </Button>
          <div className="text-center">
            <Link to="/" className="text-[13px] font-medium text-[#525252] hover:text-[#171717]">
              Continue browsing drops
            </Link>
          </div>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title="Signing you in"
      subtitle="Completing secure session verification with FlashCart..."
    >
      <div className="flex flex-col items-center justify-center py-6 text-center">
        <div
          className="h-7 w-7 animate-spin rounded-full border-2 border-[#E5E5E3] border-t-[#171717]"
          aria-hidden="true"
        />
        <p className="mt-4 text-[13px] text-[#525252]">Restoring your account session...</p>
      </div>
    </AuthLayout>
  );
}
