import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { checkoutApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import {
  ORDER_FILTER_STATUSES,
  canResumeOrderPayment,
  parseOrdersSearchParams,
} from "../../utils/orders.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function OrdersHistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const parsed = useMemo(() => parseOrdersSearchParams(searchParams), [searchParams]);

  const ordersQuery = useQuery({
    queryKey: ["orders", "my", parsed],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => checkoutApi.listMyOrders(parsed, { signal }),
  });

  const orders = ordersQuery.data?.orders || [];
  const pagination = ordersQuery.data?.pagination || {
    page: 1,
    limit: parsed.limit,
    total: 0,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  };

  const setFilter = (patch) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      if (!v || v === "all") {
        next.delete(k);
      } else {
        next.set(k, String(v));
      }
    }
    setSearchParams(next);
  };

  return (
    <div>
      <div className="mb-6 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Customer Account
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">Order History</h1>
        </div>
        <p className="tabular-nums text-[13px] text-[#525252]">
          {ordersQuery.isLoading ? "Loading orders..." : `${pagination.total} orders`}
        </p>
      </div>

      {/* Status Filter Pills */}
      <div
        role="tablist"
        aria-label="Filter orders by status"
        className="mb-6 flex flex-wrap gap-2"
      >
        {ORDER_FILTER_STATUSES.map((opt) => {
          const active = parsed.status === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter({ status: opt.value, page: 1 })}
              className={`h-8 rounded-[6px] border px-3 text-[12px] font-medium transition-colors ${
                active
                  ? "border-[#171717] bg-[#171717] text-white"
                  : "border-[#E5E5E3] bg-white text-[#525252] hover:border-[#D4D4D0] hover:text-[#171717]"
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {ordersQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Could not load order history"
          className="mb-6"
          action={
            <Button variant="secondary" size="sm" onClick={() => ordersQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(ordersQuery.error)}
        </AlertBanner>
      )}

      {ordersQuery.isLoading ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : !ordersQuery.isError && orders.length === 0 ? (
        <EmptyState
          title={parsed.status === "all" ? "No orders placed yet" : `No ${parsed.status.replace("_", " ")} orders`}
          description="Flash-sale orders appear here once you reserve stock and submit checkout."
          action={
            parsed.status !== "all" ? (
              <Button variant="secondary" onClick={() => setFilter({ status: "all", page: 1 })}>
                Show all orders
              </Button>
            ) : (
              <Link to="/flash-sales">
                <Button variant="accent">Browse Flash Drops</Button>
              </Link>
            )
          }
        />
      ) : (
        <>
          <div className="space-y-3">
            {orders.map((order) => {
              const items = Array.isArray(order.items) ? order.items : [];
              const firstItem = items[0];
              const resumable = canResumeOrderPayment(order);

              return (
                <Card key={order.id} className="transition-colors hover:border-[#D4D4D0]">
                  <CardBody className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <OrderStatusBadge status={order.status} />
                        <span className="font-mono text-[12px] text-[#525252]">
                          #{order.id.slice(0, 8)}
                        </span>
                        <span className="text-[12px] text-[#737373]">
                          {formatDateTime(order.created_at)}
                        </span>
                      </div>

                      <p className="text-[15px] font-medium text-[#171717]">
                        {firstItem
                          ? `${firstItem.product_name} × ${firstItem.quantity}`
                          : "FlashCart Order"}
                        {items.length > 1 ? ` + ${items.length - 1} more` : ""}
                      </p>

                      {(order.payment_status || order.refund_status) && (
                        <p className="text-[12px] text-[#525252]">
                          {order.payment_status && `Payment: ${order.payment_status}`}
                          {order.refund_status && ` • Refund: ${order.refund_status}`}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end">
                      <span className="tabular-nums text-[16px] font-semibold text-[#171717]">
                        {formatCurrency(order.total_amount, order.currency)}
                      </span>

                      <div className="flex items-center gap-2">
                        {resumable && (
                          <Link to={`/payment/${order.id}`}>
                            <Button variant="accent" size="sm">
                              Pay now
                            </Button>
                          </Link>
                        )}
                        <Link to={`/account/orders/${order.id}`}>
                          <Button variant="secondary" size="sm">
                            Order details
                          </Button>
                        </Link>
                      </div>
                    </div>
                  </CardBody>
                </Card>
              );
            })}
          </div>

          {pagination.totalPages > 1 && (
            <nav
              aria-label="Order history pagination"
              className="mt-8 flex items-center justify-between border-t border-[#E5E5E3] pt-4"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasPreviousPage}
                onClick={() => setFilter({ status: parsed.status, page: pagination.page - 1 })}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Previous
              </Button>
              <span className="tabular-nums text-[13px] text-[#525252]">
                Page <strong className="font-medium text-[#171717]">{pagination.page}</strong> of{" "}
                <strong className="font-medium text-[#171717]">{pagination.totalPages}</strong>
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={!pagination.hasNextPage}
                onClick={() => setFilter({ status: parsed.status, page: pagination.page + 1 })}
              >
                Next
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
