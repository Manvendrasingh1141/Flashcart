import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { checkoutApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import { ReservationTimer } from "../../components/domain/ReservationTimer.jsx";
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import { canCancelCustomerOrder, canResumeOrderPayment } from "../../utils/orders.js";
import { shouldPollOrderStatus } from "../../utils/payment.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

export function OrderDetailPage() {
  const { orderId } = useParams();
  const queryClient = useQueryClient();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState(null);

  const orderQuery = useQuery({
    queryKey: ["checkout", "order", orderId],
    enabled: Boolean(orderId),
    queryFn: ({ signal }) => checkoutApi.getOrder(orderId, { signal }),
    refetchInterval: (q) => (shouldPollOrderStatus(q.state.data, false) ? 3000 : false),
  });

  const order = orderQuery.data || null;

  const handleConfirmCancel = async () => {
    if (!order || cancelling) return;
    setCancelling(true);
    setActionError(null);
    try {
      const updated = await checkoutApi.cancelOrder(order.id);
      queryClient.setQueryData(["checkout", "order", order.id], updated);
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
      setConfirmCancel(false);
    } catch (err) {
      setActionError(normalizeApiError(err));
    } finally {
      setCancelling(false);
    }
  };

  if (orderQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-56 w-full" />
      </div>
    );
  }

  if (orderQuery.isError) {
    const isNotFound = orderQuery.error?.status === 404;
    return isNotFound ? (
      <EmptyState
        title="Order not found"
        description="This order does not exist or belongs to another account."
        action={
          <Link to="/account/orders">
            <Button variant="primary">Back to Order History</Button>
          </Link>
        }
      />
    ) : (
      <AlertBanner
        tone="danger"
        title="Failed to load order details"
        action={
          <Button variant="secondary" size="sm" onClick={() => orderQuery.refetch()}>
            Retry
          </Button>
        }
      >
        {getActionableErrorMessage(orderQuery.error)}
      </AlertBanner>
    );
  }

  if (!order) return null;

  const lineItems = Array.isArray(order.items) ? order.items : [];
  const canPay = canResumeOrderPayment(order);
  const canCancel = canCancelCustomerOrder(order);

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-4">
        <div>
          <Link
            to="/account/orders"
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#525252] hover:text-[#171717]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Order History
          </Link>
          <h1 className="mt-1.5 text-[22px] font-semibold text-[#171717]">
            Order <span className="font-mono text-[17px]">#{order.id}</span>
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
            Refresh
          </Button>
        </div>
      </div>

      {canPay && (
        <ReservationTimer
          expiresAt={order.expires_at}
          onExpire={() => orderQuery.refetch()}
          className="mb-6"
        />
      )}

      {actionError && (
        <AlertBanner tone="danger" title="Action failed" className="mb-6">
          {getActionableErrorMessage(actionError)}
        </AlertBanner>
      )}

      <div className="grid gap-6 md:grid-cols-12">
        <div className="space-y-6 md:col-span-7">
          <Card>
            <CardHeader>
              <h2 className="text-[15px] font-medium text-[#171717]">Items</h2>
            </CardHeader>
            <CardBody className="divide-y divide-[#E5E5E3]">
              {lineItems.map((line) => (
                <div
                  key={line.id}
                  className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0"
                >
                  <div>
                    <p className="text-[15px] font-medium text-[#171717]">{line.product_name}</p>
                    <p className="mt-0.5 text-[12px] text-[#737373]">
                      SKU: {line.product_sku} • Qty {line.quantity} ×{" "}
                      {formatCurrency(line.unit_price, order.currency)}
                    </p>
                  </div>
                  <span className="tabular-nums text-[15px] font-semibold text-[#171717]">
                    {formatCurrency(line.total_price, order.currency)}
                  </span>
                </div>
              ))}
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <h2 className="text-[15px] font-medium text-[#171717]">Order Timeline</h2>
            </CardHeader>
            <CardBody className="grid gap-3 text-[13px] sm:grid-cols-2">
              <div>
                <p className="text-[#737373]">Created</p>
                <p className="mt-0.5 font-medium text-[#171717]">
                  {formatDateTime(order.created_at)}
                </p>
              </div>
              <div>
                <p className="text-[#737373]">Reservation Deadline</p>
                <p className="mt-0.5 font-medium text-[#171717]">
                  {formatDateTime(order.expires_at)}
                </p>
              </div>
              {order.paid_at && (
                <div>
                  <p className="text-[#737373]">Paid At</p>
                  <p className="mt-0.5 font-medium text-[#15803D]">
                    {formatDateTime(order.paid_at)}
                  </p>
                </div>
              )}
              {order.cancelled_at && (
                <div>
                  <p className="text-[#737373]">Cancelled At</p>
                  <p className="mt-0.5 font-medium text-[#B91C1C]">
                    {formatDateTime(order.cancelled_at)}
                  </p>
                </div>
              )}
            </CardBody>
          </Card>
        </div>

        <aside className="md:col-span-5">
          <Card className="bg-[#F8F8F7]">
            <CardHeader>
              <h2 className="text-[15px] font-semibold text-[#171717]">Summary & Actions</h2>
            </CardHeader>
            <CardBody className="space-y-4">
              <div className="flex items-baseline justify-between">
                <span className="text-[14px] text-[#525252]">Total</span>
                <span className="tabular-nums text-[22px] font-semibold text-[#171717]">
                  {formatCurrency(order.total_amount, order.currency)}
                </span>
              </div>

              {canPay && (
                <Link to={`/payment/${order.id}`} className="block">
                  <Button variant="accent" className="w-full">
                    Complete Payment
                  </Button>
                </Link>
              )}

              {canCancel && !confirmCancel && (
                <Button
                  variant="destructive"
                  className="w-full"
                  onClick={() => setConfirmCancel(true)}
                >
                  Cancel Order
                </Button>
              )}

              {canCancel && confirmCancel && (
                <div className="rounded-[6px] border border-[#FECACA] bg-[#FEF2F2] p-3 text-[12px] text-[#B91C1C]">
                  <p className="font-medium">Cancel this order and release your hold?</p>
                  <div className="mt-2.5 flex gap-2">
                    <Button
                      variant="destructive"
                      size="sm"
                      loading={cancelling}
                      onClick={handleConfirmCancel}
                    >
                      Yes, cancel order
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={cancelling}
                      onClick={() => setConfirmCancel(false)}
                    >
                      Keep order
                    </Button>
                  </div>
                </div>
              )}

              {order.status === "refunded" && (
                <p className="text-[12px] text-[#525252]">
                  Payment captured after the hold expired and was automatically refunded.
                </p>
              )}
            </CardBody>
          </Card>
        </aside>
      </div>
    </div>
  );
}
