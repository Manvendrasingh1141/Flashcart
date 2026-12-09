import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { authApi, checkoutApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import { useAuth } from "../../state/auth.context.jsx";
import { AlertBanner, Badge, Button, Card, CardBody, CardHeader } from "../../components/ui/index.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, getOAuthErrorMessage, normalizeApiError } from "../../utils/errors.js";

/**
 * Customer Account Profile & Session Controls.
 */
export function ProfilePage() {
  const { user, isAdmin, logout, logoutAll, refreshProfile } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [busyAction, setBusyAction] = useState(null);
  const [confirmLogoutAll, setConfirmLogoutAll] = useState(false);
  const [feedback, setFeedback] = useState(null);

  useEffect(() => {
    const googleLinked = searchParams.get("googleLinked");
    const oauthError = searchParams.get("oauthError") || searchParams.get("error");
    if (!googleLinked && !oauthError) return;

    if (googleLinked === "1") {
      setFeedback({
        tone: "success",
        text: "Google account connected. You can now sign in with Google or your password.",
      });
      refreshProfile().catch(() => {});
    } else if (oauthError) {
      setFeedback({
        tone: "danger",
        text: getOAuthErrorMessage(oauthError),
      });
    }

    setSearchParams({}, { replace: true });
  }, [refreshProfile, searchParams, setSearchParams]);

  const recentOrdersQuery = useQuery({
    queryKey: ["orders", "recent"],
    queryFn: ({ signal }) => checkoutApi.listMyOrders({ page: 1, limit: 3 }, { signal }),
  });

  const handleRefreshProfile = async () => {
    setFeedback(null);
    setBusyAction("refresh");
    try {
      await refreshProfile();
      setFeedback({ tone: "success", text: "Profile synced with backend session." });
    } catch (err) {
      setFeedback({ tone: "danger", text: getActionableErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleLogoutAll = async () => {
    setFeedback(null);
    setBusyAction("logoutAll");
    try {
      await logoutAll();
    } catch (err) {
      setFeedback({ tone: "danger", text: getActionableErrorMessage(err) });
      setBusyAction(null);
    }
  };

  const handleLogout = async () => {
    setBusyAction("logout");
    await logout();
  };

  const handleLinkGoogle = async () => {
    setFeedback(null);
    setBusyAction("linkGoogle");
    try {
      const response = await authApi.startGoogleLink({ redirectTo: "/account" });
      if (!response?.authorizeUrl) {
        setFeedback({ tone: "danger", text: "Unable to start Google account linking." });
        setBusyAction(null);
        return;
      }
      window.location.assign(response.authorizeUrl);
    } catch (err) {
      const normalized = normalizeApiError(err);
      setFeedback({ tone: "danger", text: getActionableErrorMessage(normalized) });
      setBusyAction(null);
    }
  };

  const linkedProviders = Array.isArray(user?.linked_providers) ? user.linked_providers : [];
  const hasGoogleLinked = linkedProviders.includes("google");
  const hasPassword = user?.has_password !== false;

  const recentOrders = recentOrdersQuery.data?.orders || [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Customer Profile
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">{user?.full_name}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={user?.account_status === "active" ? "success" : "neutral"}>
            {user?.account_status || "active"}
          </Badge>
          {isAdmin && <Badge tone="accent">Admin</Badge>}
        </div>
      </div>

      {feedback && <AlertBanner tone={feedback.tone}>{feedback.text}</AlertBanner>}

      <Card>
        <CardHeader className="flex items-center justify-between">
          <h2 className="text-[15px] font-medium text-[#171717]">Account Details</h2>
          <Button
            variant="secondary"
            size="sm"
            loading={busyAction === "refresh"}
            onClick={handleRefreshProfile}
          >
            Sync profile
          </Button>
        </CardHeader>
        <CardBody className="grid gap-4 text-[14px] sm:grid-cols-2">
          <div>
            <p className="text-[12px] text-[#737373]">Email</p>
            <p className="mt-0.5 font-medium text-[#171717]">{user?.email}</p>
          </div>
          <div>
            <p className="text-[12px] text-[#737373]">Email Verified</p>
            <p className="mt-0.5 text-[#171717]">{formatDateTime(user?.email_verified_at)}</p>
          </div>
          <div>
            <p className="text-[12px] text-[#737373]">Last Login</p>
            <p className="mt-0.5 text-[#171717]">{formatDateTime(user?.last_login_at)}</p>
          </div>
          <div>
            <p className="text-[12px] text-[#737373]">Member Since</p>
            <p className="mt-0.5 text-[#171717]">{formatDateTime(user?.created_at)}</p>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="flex items-center justify-between">
          <h2 className="text-[15px] font-medium text-[#171717]">Sign-In Methods</h2>
          <Badge tone={hasGoogleLinked ? "success" : "neutral"}>
            {hasGoogleLinked ? "Google Connected" : "Email & Password"}
          </Badge>
        </CardHeader>
        <CardBody className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1 text-[13px]">
            <p className="font-medium text-[#171717]">
              Password sign-in: {hasPassword ? "Enabled" : "Not configured"}
            </p>
            <p className="text-[#525252]">
              {hasGoogleLinked
                ? "Google Sign-In is linked to this FlashCart account."
                : "Connect a verified Google account with matching email to sign in faster."}
            </p>
          </div>

          {!hasGoogleLinked && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={busyAction === "linkGoogle"}
              onClick={handleLinkGoogle}
            >
              Connect Google Account
            </Button>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="flex items-center justify-between">
          <h2 className="text-[15px] font-medium text-[#171717]">Recent Orders</h2>
          <Link
            to="/account/orders"
            className="text-[13px] font-medium text-[#171717] underline underline-offset-4"
          >
            View all orders
          </Link>
        </CardHeader>
        <CardBody>
          {recentOrdersQuery.isLoading ? (
            <p className="text-[13px] text-[#737373]">Loading recent orders...</p>
          ) : recentOrders.length === 0 ? (
            <p className="text-[13px] text-[#525252]">No orders recorded under this account yet.</p>
          ) : (
            <div className="divide-y divide-[#E5E5E3]">
              {recentOrders.map((ord) => (
                <div
                  key={ord.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="flex items-center gap-2.5">
                    <OrderStatusBadge status={ord.status} />
                    <Link
                      to={`/account/orders/${ord.id}`}
                      className="font-mono text-[12px] text-[#171717] hover:underline"
                    >
                      #{ord.id.slice(0, 8)}
                    </Link>
                    <span className="text-[12px] text-[#737373]">
                      {formatDateTime(ord.created_at)}
                    </span>
                  </div>
                  <span className="tabular-nums text-[14px] font-semibold text-[#171717]">
                    {formatCurrency(ord.total_amount, ord.currency)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <h2 className="text-[15px] font-medium text-[#171717]">Session Controls</h2>
        </CardHeader>
        <CardBody className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <p className="text-[13px] text-[#525252]">
            Revoke your current browser session or terminate all active device sessions.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" loading={busyAction === "logout"} onClick={handleLogout}>
              Sign out
            </Button>
            {!confirmLogoutAll ? (
              <Button variant="destructive" onClick={() => setConfirmLogoutAll(true)}>
                Sign out all devices
              </Button>
            ) : (
              <div className="flex items-center gap-2 rounded-[6px] border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5">
                <span className="text-[12px] font-medium text-[#B91C1C]">Confirm revoke all?</span>
                <Button
                  variant="destructive"
                  size="sm"
                  loading={busyAction === "logoutAll"}
                  onClick={handleLogoutAll}
                >
                  Revoke all
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setConfirmLogoutAll(false)}
                >
                  Cancel
                </Button>
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {isAdmin && (
        <div className="pt-1 text-[13px]">
          <Link to="/admin" className="font-medium text-[#C2410C] underline underline-offset-4">
            Open Admin Console
          </Link>
        </div>
      )}
    </div>
  );
}
