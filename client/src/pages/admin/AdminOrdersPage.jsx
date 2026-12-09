import { Fragment, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RefreshCw } from "lucide-react";
import { adminApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import { ForbiddenPage } from "../auth/ForbiddenPage.jsx";
import {
  AlertBanner,
  Button,
  EmptyState,
  Skeleton,
  TableContainer,
  TableHead,
  Td,
  Th,
  Tr,
} from "../../components/ui/index.js";
import { ORDER_FILTER_STATUSES, parseOrdersSearchParams } from "../../utils/orders.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function AdminOrdersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const parsed = useMemo(() => parseOrdersSearchParams(searchParams), [searchParams]);
  const limit = 20;

  const [expandedOrderId, setExpandedOrderId] = useState(null);

  const ordersQuery = useQuery({
    queryKey: ["admin", "orders", { status: parsed.status, page: parsed.page, limit }],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      adminApi.listOrders({ status: parsed.status, page: parsed.page, limit }, { signal }),
  });

  if (ordersQuery.isError && ordersQuery.error?.status === 403) {
    return <ForbiddenPage />;
  }

  const orders = ordersQuery.data?.orders || [];
  const pagination = ordersQuery.data?.pagination || {
    page: 1,
    limit,
    total: 0,
    totalPages: 1,
    hasPreviousPage: false,
    hasNextPage: false,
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
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-4 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Order Audit
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">Orders</h1>
        </div>
        <div className="flex items-center gap-3">
          <span className="tabular-nums text-[13px] text-[#525252]">
            {ordersQuery.isLoading ? "Loading..." : `${pagination.total} matching orders`}
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={ordersQuery.isFetching}
            onClick={() => ordersQuery.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {/* Status Filter Pills */}
      <div
        role="tablist"
        aria-label="Filter admin orders by status"
        className="flex flex-wrap gap-2"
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
                  : "border-[#E5E5E3] bg-white text-[#525252] hover:text-[#171717]"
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
          title="Could not load admin orders"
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
        <Skeleton className="h-72 w-full" />
      ) : !ordersQuery.isError && orders.length === 0 ? (
        <EmptyState
          title="No orders match this status"
          description="Switch status filters or check back after customers submit checkout reservations."
          action={
            parsed.status !== "all" ? (
              <Button variant="secondary" size="sm" onClick={() => setFilter({ status: "all", page: 1 })}>
                Show all orders
              </Button>
            ) : null
          }
        />
      ) : (
        <>
          <TableContainer>
            <TableHead>
              <Tr>
                <Th>Order ID</Th>
                <Th>Customer</Th>
                <Th>Item</Th>
                <Th align="right">Total</Th>
                <Th>Order Status</Th>
                <Th>Payment / Refund</Th>
                <Th>Created</Th>
                <Th align="right">Audit</Th>
              </Tr>
            </TableHead>
            <tbody>
              {orders.map((order) => {
                const lineItems = Array.isArray(order.items) ? order.items : [];
                const firstItem = lineItems[0];
                const isExpanded = expandedOrderId === order.id;

                return (
                  <Fragment key={order.id}>
                    <Tr>
                      <Td className="font-mono text-[12px]">#{order.id.slice(0, 8)}</Td>
                      <Td>
                        <p className="font-medium text-[#171717]">
                          {order.customer_name || "Customer"}
                        </p>
                        <p className="text-[12px] text-[#737373]">
                          {order.customer_email || order.user_id}
                        </p>
                      </Td>
                      <Td>
                        {firstItem ? (
                          <span>
                            {firstItem.product_name} × {firstItem.quantity}
                            {lineItems.length > 1 ? ` (+${lineItems.length - 1})` : ""}
                          </span>
                        ) : (
                          "—"
                        )}
                      </Td>
                      <Td align="right" className="tabular-nums font-semibold">
                        {formatCurrency(order.total_amount, order.currency)}
                      </Td>
                      <Td>
                        <OrderStatusBadge status={order.status} />
                      </Td>
                      <Td className="text-[12px] text-[#525252]">
                        <p>{order.payment_status || "not_initiated"}</p>
                        {order.refund_status && (
                          <p className="text-[#B45309]">Refund: {order.refund_status}</p>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap text-[12px] text-[#525252]">
                        {formatDateTime(order.created_at)}
                      </Td>
                      <Td align="right">
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedOrderId(isExpanded ? null : order.id)
                          }
                        >
                          Details
                          {isExpanded ? (
                            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </Button>
                      </Td>
                    </Tr>

                    {isExpanded && (
                      <tr className="border-b border-[#E5E5E3] bg-[#F8F8F7]">
                        <td colSpan={8} className="px-5 py-4 text-[13px]">
                          <div className="grid gap-4 md:grid-cols-3">
                            <div className="space-y-1">
                              <p className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">
                                Identifiers
                              </p>
                              <p>
                                <strong>Order:</strong>{" "}
                                <span className="font-mono text-[12px]">{order.id}</span>
                              </p>
                              <p>
                                <strong>Reservation:</strong>{" "}
                                <span className="font-mono text-[12px]">{order.reservation_id}</span>
                              </p>
                              {order.payment_intent_id && (
                                <p>
                                  <strong>Intent:</strong>{" "}
                                  <span className="font-mono text-[12px]">
                                    {order.payment_intent_id}
                                  </span>
                                </p>
                              )}
                              {order.refund_id && (
                                <p>
                                  <strong>Refund:</strong>{" "}
                                  <span className="font-mono text-[12px]">{order.refund_id}</span>
                                </p>
                              )}
                            </div>

                            <div className="space-y-1">
                              <p className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">
                                Line Items
                              </p>
                              {lineItems.map((line) => (
                                <p key={line.id}>
                                  {line.product_sku} — {line.product_name} ({line.quantity} ×{" "}
                                  {formatCurrency(line.unit_price, order.currency)}) ={" "}
                                  <strong className="tabular-nums">
                                    {formatCurrency(line.total_price, order.currency)}
                                  </strong>
                                </p>
                              ))}
                            </div>

                            <div className="space-y-1">
                              <p className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">
                                Lifecycle Timestamps
                              </p>
                              <p>Hold Expires: {formatDateTime(order.expires_at)}</p>
                              {order.paid_at && <p>Paid At: {formatDateTime(order.paid_at)}</p>}
                              {order.cancelled_at && (
                                <p>Cancelled At: {formatDateTime(order.cancelled_at)}</p>
                              )}
                              <p className="pt-1 text-[11px] text-[#737373]">
                                Order state transitions are driven solely by payment webhooks and expiry workers.
                              </p>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </TableContainer>

          {pagination.totalPages > 1 && (
            <nav
              aria-label="Admin orders pagination"
              className="flex items-center justify-between pt-2"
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
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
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
