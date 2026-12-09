import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Clock,
  CreditCard,
  Lock,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { checkoutApi, paymentsApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import { ReservationTimer } from "../../components/domain/ReservationTimer.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import { useAuth } from "../../state/auth.context.jsx";
import { saveCheckoutHold } from "../../utils/checkout.js";
import {
  derivePaymentScreenState,
  loadRazorpayCheckoutScript,
  shouldPollOrderStatus,
} from "../../utils/payment.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

export function PaymentPage() {
  const { orderId } = useParams();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const redirectHint = searchParams.get("redirect_status");
  const [awaitingServerConfirmation, setAwaitingServerConfirmation] = useState(
    Boolean(redirectHint)
  );
  const [verifyingPayment, setVerifyingPayment] = useState(false);
  const [paymentIntent, setPaymentIntent] = useState(null);
  const [initiatingIntent, setInitiatingIntent] = useState(false);
  const [submittingAction, setSubmittingAction] = useState(null);
  const [checkoutDismissedNote, setCheckoutDismissedNote] = useState(false);
  const [pendingVerifyPayload, setPendingVerifyPayload] = useState(null);
  const [actionError, setActionError] = useState(null);

  const intentLockRef = useRef(false);
  const actionLockRef = useRef(false);

  const orderQuery = useQuery({
    queryKey: ["checkout", "order", orderId],
    enabled: Boolean(orderId),
    queryFn: ({ signal }) => checkoutApi.getOrder(orderId, { signal }),
    refetchInterval: (query) =>
      shouldPollOrderStatus(query.state.data, awaitingServerConfirmation) ? 2000 : false,
  });

  const order = orderQuery.data || null;
  const screenState = derivePaymentScreenState({
    order,
    awaitingServerConfirmation,
    verifyingPayment,
  });

  // Clear local checkout hold once order leaves pending_payment
  useEffect(() => {
    if (order && order.status !== "pending_payment") {
      saveCheckoutHold(null);
      setAwaitingServerConfirmation(false);
      setVerifyingPayment(false);
    }
  }, [order]);

  const handleInitializeIntent = useCallback(async () => {
    if (!orderId || intentLockRef.current) return;
    intentLockRef.current = true;
    setInitiatingIntent(true);
    setActionError(null);

    try {
      const intent = await paymentsApi.createPaymentIntent(orderId);
      setPaymentIntent(intent);
    } catch (err) {
      const apiErr = normalizeApiError(err);
      setActionError(apiErr);
      if (apiErr.status === 409 || apiErr.status === 410) {
        orderQuery.refetch();
      }
    } finally {
      intentLockRef.current = false;
      setInitiatingIntent(false);
    }
  }, [orderId, orderQuery]);

  // Automatically create/retrieve idempotent payment intent when order is ready_to_pay
  useEffect(() => {
    if (
      screenState === "ready_to_pay" &&
      !paymentIntent &&
      !initiatingIntent &&
      !actionError
    ) {
      handleInitializeIntent();
    }
  }, [screenState, paymentIntent, initiatingIntent, actionError, handleInitializeIntent]);

  const submitBackendVerification = useCallback(
    async (verifyPayload) => {
      if (!order || !verifyPayload) return;
      setPendingVerifyPayload(verifyPayload);
      setVerifyingPayment(true);
      setAwaitingServerConfirmation(true);
      setActionError(null);

      try {
        const result = await paymentsApi.verifyRazorpayPayment(order.id, verifyPayload);
        if (result?.order) {
          queryClient.setQueryData(["checkout", "order", order.id], result.order);
        }
        setPendingVerifyPayload(null);
        await orderQuery.refetch();
        queryClient.invalidateQueries({ queryKey: ["orders"] });
        queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
      } catch (err) {
        setAwaitingServerConfirmation(false);
        setActionError(normalizeApiError(err));
        await orderQuery.refetch();
      } finally {
        setVerifyingPayment(false);
      }
    },
    [order, orderQuery, queryClient]
  );

  const handleOpenRazorpayCheckout = async () => {
    if (actionLockRef.current || !order || !paymentIntent) return;
    if (order.expires_at && Date.parse(order.expires_at) <= Date.now()) {
      await orderQuery.refetch();
      return;
    }

    actionLockRef.current = true;
    setSubmittingAction("razorpay_open");
    setCheckoutDismissedNote(false);
    setActionError(null);

    try {
      const RazorpaySDK = await loadRazorpayCheckoutScript();
      const options = {
        key: paymentIntent.key_id,
        amount: paymentIntent.amount_subunits,
        currency: paymentIntent.currency || "INR",
        name: "FlashCart",
        description: `Flash Drop Order #${order.id.slice(0, 8)}`,
        order_id: paymentIntent.provider_order_id,
        prefill: {
          name: user?.full_name || undefined,
          email: user?.email || undefined,
        },
        theme: {
          color: "#C2410C",
        },
        handler: async (response) => {
          await submitBackendVerification({
            razorpay_order_id: response.razorpay_order_id,
            razorpay_payment_id: response.razorpay_payment_id,
            razorpay_signature: response.razorpay_signature,
          });
        },
        modal: {
          ondismiss: () => {
            setSubmittingAction(null);
            actionLockRef.current = false;
            setCheckoutDismissedNote(true);
            orderQuery.refetch();
          },
        },
      };

      const rzp = new RazorpaySDK(options);
      rzp.on("payment.failed", (failureEvent) => {
        setSubmittingAction(null);
        actionLockRef.current = false;
        const errInfo = failureEvent?.error || {};
        setActionError({
          code: errInfo.code || "RAZORPAY_PAYMENT_FAILED",
          message:
            errInfo.description ||
            errInfo.reason ||
            "Payment failed inside Razorpay Test Checkout. You may retry before the reservation expires.",
          status: 402,
        });
        orderQuery.refetch();
      });

      rzp.open();
      setSubmittingAction(null);
      actionLockRef.current = false;
    } catch (err) {
      setSubmittingAction(null);
      actionLockRef.current = false;
      setActionError(normalizeApiError(err));
    }
  };

  const handleSandboxOutcome = async (outcome) => {
    if (actionLockRef.current || !order) return;
    actionLockRef.current = true;
    setSubmittingAction(outcome);
    setActionError(null);
    setAwaitingServerConfirmation(true);

    try {
      const result = await paymentsApi.completeSandboxPayment(order.id, { outcome });
      if (result?.order) {
        queryClient.setQueryData(["checkout", "order", order.id], result.order);
      }
      await orderQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
    } catch (err) {
      setAwaitingServerConfirmation(false);
      const apiErr = normalizeApiError(err);
      setActionError(apiErr);
      await orderQuery.refetch();
    } finally {
      actionLockRef.current = false;
      setSubmittingAction(null);
    }
  };

  const handleCancelOrder = async () => {
    if (actionLockRef.current || !order) return;
    actionLockRef.current = true;
    setSubmittingAction("cancel");
    setActionError(null);

    try {
      const cancelled = await checkoutApi.cancelOrder(order.id);
      queryClient.setQueryData(["checkout", "order", order.id], cancelled);
      saveCheckoutHold(null);
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
      queryClient.invalidateQueries({ queryKey: ["orders"] });
    } catch (err) {
      setActionError(normalizeApiError(err));
      await orderQuery.refetch();
    } finally {
      actionLockRef.current = false;
      setSubmittingAction(null);
    }
  };

  if (orderQuery.isLoading) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
        <Skeleton className="mb-5 h-6 w-56" />
        <Skeleton className="h-64 w-full" />
      </main>
    );
  }

  if (orderQuery.isError) {
    const isNotFound = orderQuery.error?.status === 404;
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        {isNotFound ? (
          <EmptyState
            title="Order not found"
            description="This order could not be found under your account."
            action={
              <Link to="/flash-sales">
                <Button variant="primary">Browse Flash Drops</Button>
              </Link>
            }
          />
        ) : (
          <AlertBanner
            tone="danger"
            title="Unable to retrieve order payment status"
            action={
              <Button variant="secondary" size="sm" onClick={() => orderQuery.refetch()}>
                Retry
              </Button>
            }
          >
            {getActionableErrorMessage(orderQuery.error)}
          </AlertBanner>
        )}
      </main>
    );
  }

  if (!order) return null;

  const lineItems = Array.isArray(order.items) ? order.items : [];
  const isRazorpayProvider =
    (paymentIntent?.provider || order.payment_provider) === "razorpay";

  return (
    <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-4">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Payment & Settlement
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">
            Order <span className="font-mono text-[18px]">#{order.id.slice(0, 8)}</span>
          </h1>
        </div>
        <div className="flex items-center gap-2.5">
          <OrderStatusBadge status={order.status} />
          <Button
            variant="secondary"
            size="sm"
            loading={orderQuery.isFetching}
            onClick={() => orderQuery.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Sync status
          </Button>
        </div>
      </div>

      {/* Countdown while order is still pending */}
      {(screenState === "ready_to_pay" ||
        screenState === "awaiting_confirmation" ||
        screenState === "verifying_payment" ||
        screenState === "authorized_pending_capture") &&
        order.expires_at && (
          <ReservationTimer
            expiresAt={order.expires_at}
            onExpire={() => orderQuery.refetch()}
            className="mb-6"
          />
        )}

      {/* Verifying signature & querying Razorpay server API */}
      {screenState === "verifying_payment" && (
        <AlertBanner tone="info" title="Verifying payment signature with server" className="mb-6">
          Confirming Razorpay signature and authoritative capture state with FlashCart backend. Do not close this tab.
        </AlertBanner>
      )}

      {/* Payment authorized only -> awaiting server capture */}
      {screenState === "authorized_pending_capture" && (
        <AlertBanner tone="info" title="Payment authorized — awaiting capture" className="mb-6">
          Your payment method was authorized, but funds have not yet settled as captured. FlashCart refreshes automatically until capture completes.
        </AlertBanner>
      )}

      {/* Non-authoritative browser callback -> poll server truthfully */}
      {screenState === "awaiting_confirmation" && (
        <AlertBanner tone="info" title="Verifying payment with server" className="mb-6">
          Waiting for authoritative server-to-server settlement confirmation. Status refreshes automatically every 2 seconds.
        </AlertBanner>
      )}

      {checkoutDismissedNote && screenState === "ready_to_pay" && (
        <AlertBanner tone="warning" title="Checkout dismissed before payment completion" className="mb-6">
          Your inventory hold remains active until the countdown ends. Click Pay when ready to resume Razorpay Checkout.
        </AlertBanner>
      )}

      {actionError && (
        <AlertBanner
          tone="danger"
          title="Payment action issue"
          className="mb-6"
          action={
            pendingVerifyPayload ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => submitBackendVerification(pendingVerifyPayload)}
              >
                Retry Verification
              </Button>
            ) : null
          }
        >
          {getActionableErrorMessage(actionError)}
        </AlertBanner>
      )}

      {/* Authoritative Paid Confirmation */}
      {screenState === "paid" && (
        <Card className="mb-6 border-[#BBF7D0] bg-[#F0FDF4]">
          <CardBody className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#15803D]" aria-hidden="true" />
              <div>
                <h2 className="text-[16px] font-semibold text-[#15803D]">
                  Payment confirmed by server
                </h2>
                <p className="mt-1 text-[13px] text-[#166534]">
                  Your inventory allocation has been settled cleanly. Confirmed at{" "}
                  {formatDateTime(order.paid_at || order.updated_at)}.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link to="/account/orders">
                <Button variant="primary" size="sm">
                  View Orders
                </Button>
              </Link>
              <Link to="/flash-sales">
                <Button variant="secondary" size="sm">
                  Browse Drops
                </Button>
              </Link>
            </div>
          </CardBody>
        </Card>
      )}

      {/* Late Payment Automated Refund — Pending vs Completed vs Failed */}
      {screenState === "refund_pending" && (
        <AlertBanner tone="warning" title="Late payment refund initiated (awaiting bank settlement)" className="mb-6">
          Payment captured after the reservation window elapsed. Inventory was not over-allocated, and a full Razorpay refund ({order.refund_id}) is currently pending bank confirmation.
        </AlertBanner>
      )}

      {screenState === "refund_failed" && (
        <AlertBanner tone="danger" title="Late payment refund requires retry" className="mb-6">
          Payment arrived after the reservation expired, and the initial refund attempt ({order.refund_id}) failed. Please contact support or retry refund reconciliation.
        </AlertBanner>
      )}

      {screenState === "refunded" && (
        <AlertBanner
          tone="warning"
          title="Late payment automatically refunded"
          className="mb-6"
          action={
            <Link to="/flash-sales">
              <Button variant="secondary" size="sm">
                Browse Drops
              </Button>
            </Link>
          }
        >
          Payment settled after the 5-minute reservation expired or order was cancelled. To prevent overselling, inventory stayed released and a full refund was completed.
        </AlertBanner>
      )}

      {/* Expired Order */}
      {(screenState === "expired" || screenState === "window_elapsed") && (
        <AlertBanner
          tone="danger"
          title="Reservation expired before payment"
          className="mb-6"
          action={
            <Link to="/flash-sales">
              <Button variant="secondary" size="sm">
                Return to Drops
              </Button>
            </Link>
          }
        >
          Your reservation hold expired and uncaptured stock was returned to the flash-sale pool. Please reserve again if inventory remains.
        </AlertBanner>
      )}

      {/* Failed Payment */}
      {screenState === "failed" && (
        <AlertBanner
          tone="danger"
          title="Payment failed and inventory hold released"
          className="mb-6"
          action={
            <Link to="/flash-sales">
              <Button variant="secondary" size="sm">
                Return to Drops
              </Button>
            </Link>
          }
        >
          The payment attempt was declined by the gateway, so your order was cancelled and inventory returned immediately.
        </AlertBanner>
      )}

      {/* Cancelled Order */}
      {screenState === "cancelled" && (
        <Card className="mb-6 border-[#FECACA] bg-[#FEF2F2]">
          <CardBody className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#B91C1C]" aria-hidden="true" />
              <div>
                <h2 className="text-[15px] font-semibold text-[#B91C1C]">
                  Order cancelled
                </h2>
                <p className="mt-0.5 text-[13px] text-[#991B1B]">
                  Reserved inventory was released immediately. No payment was captured.
                </p>
              </div>
            </div>
            <Link to="/flash-sales">
              <Button variant="secondary" size="sm">
                Browse Drops
              </Button>
            </Link>
          </CardBody>
        </Card>
      )}

      <div className="grid gap-6 md:grid-cols-12">
        {/* Left: Provider / Payment Execution */}
        <div className="space-y-6 md:col-span-7">
          {screenState === "ready_to_pay" && (
            <Card>
              <CardHeader className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CreditCard className="h-4 w-4 text-[#525252]" aria-hidden="true" />
                  <h2 className="text-[15px] font-medium text-[#171717]">
                    {isRazorpayProvider
                      ? "Razorpay Standard Checkout"
                      : "Sandbox Payment Gateway"}
                  </h2>
                </div>
                <Badge tone="neutral">
                  {isRazorpayProvider ? "Razorpay Test Mode" : "Mock Adapter"}
                </Badge>
              </CardHeader>
              <CardBody className="space-y-4">
                {initiatingIntent ? (
                  <div className="space-y-2">
                    <Skeleton className="h-5 w-2/3" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : paymentIntent ? (
                  <>
                    <div className="rounded-[6px] border border-[#E5E5E3] bg-[#F8F8F7] p-3.5 text-[13px] space-y-1">
                      <div className="flex justify-between">
                        <span className="text-[#525252]">
                          {isRazorpayProvider ? "Provider Order ID" : "Payment Intent"}
                        </span>
                        <span className="font-mono text-[12px] text-[#171717]">
                          {paymentIntent.provider_order_id || paymentIntent.payment_intent_id}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[#525252]">Intent Status</span>
                        <span className="font-medium text-[#171717]">{paymentIntent.status}</span>
                      </div>
                    </div>

                    {isRazorpayProvider ? (
                      <>
                        <p className="flex items-center gap-1.5 text-[12px] leading-relaxed text-[#525252]">
                          <Lock className="h-3.5 w-3.5 shrink-0 text-[#525252]" aria-hidden="true" />
                          Checkout executes via Razorpay Test Mode; FlashCart verifies the cryptographic signature and capture status server-side before confirming stock.
                        </p>

                        <div className="flex flex-col gap-2.5 pt-1">
                          <Button
                            variant="accent"
                            className="w-full"
                            loading={submittingAction === "razorpay_open"}
                            disabled={Boolean(submittingAction)}
                            onClick={handleOpenRazorpayCheckout}
                          >
                            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                            Pay {formatCurrency(order.total_amount, order.currency)} with Razorpay
                          </Button>

                          <Button
                            variant="destructive"
                            loading={submittingAction === "cancel"}
                            disabled={Boolean(submittingAction)}
                            onClick={handleCancelOrder}
                          >
                            Cancel Order & Release Hold
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="text-[12px] leading-relaxed text-[#525252]">
                          Settlement is verified server-side. Choosing Authorize executes the backend mock gateway settlement and refreshes authoritative order status from PostgreSQL.
                        </p>

                        <div className="flex flex-col gap-2.5 pt-1">
                          <Button
                            variant="accent"
                            className="w-full"
                            loading={submittingAction === "succeeded"}
                            disabled={Boolean(submittingAction)}
                            onClick={() => handleSandboxOutcome("succeeded")}
                          >
                            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                            Authorize & Pay {formatCurrency(order.total_amount, order.currency)}
                          </Button>

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <Button
                              variant="secondary"
                              loading={submittingAction === "failed"}
                              disabled={Boolean(submittingAction)}
                              onClick={() => handleSandboxOutcome("failed")}
                            >
                              Simulate Payment Failure
                            </Button>
                            <Button
                              variant="destructive"
                              loading={submittingAction === "cancel"}
                              disabled={Boolean(submittingAction)}
                              onClick={handleCancelOrder}
                            >
                              Cancel Order
                            </Button>
                          </div>
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <Button variant="primary" onClick={handleInitializeIntent}>
                    Initialize Payment Intent
                  </Button>
                )}
              </CardBody>
            </Card>
          )}

          {screenState === "authorized_pending_capture" && (
            <Card>
              <CardBody className="flex items-center gap-3 text-[13px] text-[#525252]">
                <Clock className="h-4 w-4 shrink-0 text-[#525252]" aria-hidden="true" />
                Payment authorized (`{order.provider_payment_id || "pending"}`). Waiting for provider capture webhook or server reconciliation.
              </CardBody>
            </Card>
          )}

          <Card>
            <CardHeader>
              <h2 className="text-[15px] font-medium text-[#171717]">Order Items</h2>
            </CardHeader>
            <CardBody className="divide-y divide-[#E5E5E3]">
              {lineItems.map((line) => (
                <div key={line.id} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
                  <div>
                    <p className="text-[15px] font-medium text-[#171717]">{line.product_name}</p>
                    <p className="mt-0.5 text-[12px] text-[#737373]">
                      SKU: {line.product_sku} • Qty {line.quantity} ×{" "}
                      {formatCurrency(line.unit_price, order.currency)}
                    </p>
                  </div>
                  <p className="tabular-nums text-[15px] font-semibold text-[#171717]">
                    {formatCurrency(line.total_price, order.currency)}
                  </p>
                </div>
              ))}
            </CardBody>
          </Card>
        </div>

        {/* Right: Order Totals */}
        <aside className="md:col-span-5">
          <Card className="bg-[#F8F8F7]">
            <CardHeader>
              <h2 className="text-[15px] font-semibold text-[#171717]">Authoritative Summary</h2>
            </CardHeader>
            <CardBody className="space-y-3 text-[13px]">
              <div className="flex justify-between">
                <span className="text-[#525252]">Order ID</span>
                <span className="font-mono text-[12px] text-[#171717]">
                  {order.id.slice(0, 18)}…
                </span>
              </div>
              {order.provider_order_id && (
                <div className="flex justify-between">
                  <span className="text-[#525252]">Razorpay Order</span>
                  <span className="font-mono text-[12px] text-[#171717]">
                    {order.provider_order_id}
                  </span>
                </div>
              )}
              {order.provider_payment_id && (
                <div className="flex justify-between">
                  <span className="text-[#525252]">Payment Reference</span>
                  <span className="font-mono text-[12px] text-[#171717]">
                    {order.provider_payment_id}
                  </span>
                </div>
              )}
              {order.refund_status && (
                <div className="flex justify-between">
                  <span className="text-[#525252]">Refund Status</span>
                  <span className="font-medium capitalize text-[#171717]">
                    {order.refund_status}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-[#525252]">Created</span>
                <span className="text-[#171717]">{formatDateTime(order.created_at)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#525252]">Hold Deadline</span>
                <span className="text-[#171717]">{formatDateTime(order.expires_at)}</span>
              </div>
              <div className="flex items-baseline justify-between border-t border-[#E5E5E3] pt-3">
                <span className="text-[14px] font-medium text-[#171717]">Total Amount</span>
                <span className="tabular-nums text-[22px] font-semibold text-[#171717]">
                  {formatCurrency(order.total_amount, order.currency)}
                </span>
              </div>
            </CardBody>
          </Card>
        </aside>
      </div>
    </main>
  );
}
