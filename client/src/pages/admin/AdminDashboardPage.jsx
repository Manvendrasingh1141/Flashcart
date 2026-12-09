import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, RefreshCw } from "lucide-react";
import { adminApi } from "../../api/index.js";
import { OrderStatusBadge } from "../../components/domain/OrderStatusBadge.jsx";
import { ForbiddenPage } from "../auth/ForbiddenPage.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Skeleton,
  TableContainer,
  TableHead,
  Td,
  Th,
  Tr,
} from "../../components/ui/index.js";
import { normalizePaidRevenueRows, sumStatusCounts } from "../../utils/adminOverview.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function AdminDashboardPage() {
  const overviewQuery = useQuery({
    queryKey: ["admin", "overview"],
    queryFn: ({ signal }) => adminApi.getOverview({ signal }),
  });

  const recentOrdersQuery = useQuery({
    queryKey: ["admin", "orders", "recent"],
    queryFn: ({ signal }) => adminApi.listOrders({ page: 1, limit: 5 }, { signal }),
  });

  if (
    (overviewQuery.isError && overviewQuery.error?.status === 403) ||
    (recentOrdersQuery.isError && recentOrdersQuery.error?.status === 403)
  ) {
    return <ForbiddenPage />;
  }

  const overview = overviewQuery.data || {};
  const productsByStatus = overview.products_by_status || {};
  const salesByStatus = overview.flash_sales_by_status || {};
  const ordersByStatus = overview.orders_by_status || {};
  const outboxByStatus = overview.outbox_by_status || {};
  const revenueRows = normalizePaidRevenueRows(overview.paid_revenue_by_currency);

  const totalProducts = sumStatusCounts(productsByStatus);
  const totalSales = sumStatusCounts(salesByStatus);
  const totalOrders = sumStatusCounts(ordersByStatus);
  const recentOrders = recentOrdersQuery.data?.orders || [];

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-4 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Live System Snapshot
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">Admin Overview</h1>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={overviewQuery.isFetching || recentOrdersQuery.isFetching}
          onClick={() => {
            overviewQuery.refetch();
            recentOrdersQuery.refetch();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Refresh metrics
        </Button>
      </div>

      {overviewQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Could not load admin overview"
          action={
            <Button variant="secondary" size="sm" onClick={() => overviewQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(overviewQuery.error)}
        </AlertBanner>
      )}

      {overviewQuery.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : !overviewQuery.isError ? (
        <>
          {/* Real PostgreSQL KPI Grid */}
          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Card>
              <CardBody className="space-y-1.5">
                <p className="text-[12px] font-medium text-[#737373]">Confirmed Paid Revenue</p>
                {revenueRows.map((row) => (
                  <div key={row.currency}>
                    <p className="tabular-nums text-[22px] font-semibold text-[#171717]">
                      {formatCurrency(row.gross_revenue, row.currency)}
                    </p>
                    <p className="tabular-nums text-[12px] text-[#525252]">
                      {row.paid_count} paid {row.paid_count === 1 ? "order" : "orders"}
                    </p>
                  </div>
                ))}
              </CardBody>
            </Card>

            <Card>
              <CardBody className="space-y-2">
                <p className="text-[12px] font-medium text-[#737373]">Total Orders</p>
                <p className="tabular-nums text-[24px] font-semibold text-[#171717]">
                  {totalOrders}
                </p>
                <div className="flex flex-wrap gap-1.5 text-[11px] text-[#525252]">
                  <span>Pending: {ordersByStatus.pending_payment || 0}</span>
                  <span>•</span>
                  <span>Paid: {ordersByStatus.paid || 0}</span>
                  <span>•</span>
                  <span>Refunded: {ordersByStatus.refunded || 0}</span>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardBody className="space-y-2">
                <p className="text-[12px] font-medium text-[#737373]">Active Reservation Holds</p>
                <p className="tabular-nums text-[24px] font-semibold text-[#C2410C]">
                  {overview.active_reservations || 0}
                </p>
                <p className="text-[12px] text-[#525252]">
                  Unexpired 5-minute stock locks
                </p>
              </CardBody>
            </Card>

            <Card>
              <CardBody className="space-y-2">
                <p className="text-[12px] font-medium text-[#737373]">Catalog & Flash Drops</p>
                <p className="tabular-nums text-[24px] font-semibold text-[#171717]">
                  {totalProducts} <span className="text-[14px] font-normal text-[#525252]">products</span>
                </p>
                <p className="tabular-nums text-[12px] text-[#525252]">
                  Active: {productsByStatus.active || 0} • Drops: {totalSales} ({salesByStatus.active || 0} live)
                </p>
              </CardBody>
            </Card>
          </section>

          {/* Breakdown Cards */}
          <section className="grid gap-6 md:grid-cols-2">
            <Card>
              <CardHeader className="flex items-center justify-between">
                <h2 className="text-[15px] font-medium text-[#171717]">Catalog & Campaign States</h2>
                <Link to="/admin/products" className="text-[12px] font-medium underline">
                  Manage catalog
                </Link>
              </CardHeader>
              <CardBody className="grid grid-cols-2 gap-4 text-[13px]">
                <div className="space-y-1.5">
                  <p className="text-[12px] font-medium uppercase tracking-wider text-[#737373]">
                    Products
                  </p>
                  <p>Active: <strong className="tabular-nums">{productsByStatus.active || 0}</strong></p>
                  <p>Draft: <strong className="tabular-nums">{productsByStatus.draft || 0}</strong></p>
                  <p>Archived: <strong className="tabular-nums">{productsByStatus.archived || 0}</strong></p>
                </div>
                <div className="space-y-1.5">
                  <p className="text-[12px] font-medium uppercase tracking-wider text-[#737373]">
                    Flash Sales
                  </p>
                  <p>Active: <strong className="tabular-nums">{salesByStatus.active || 0}</strong></p>
                  <p>Scheduled: <strong className="tabular-nums">{salesByStatus.scheduled || 0}</strong></p>
                  <p>Paused / Ended: <strong className="tabular-nums">{(salesByStatus.paused || 0) + (salesByStatus.ended || 0)}</strong></p>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader className="flex items-center justify-between">
                <h2 className="text-[15px] font-medium text-[#171717]">Transactional Outbox</h2>
                <Badge tone={(outboxByStatus.dead || outboxByStatus.failed) ? "danger" : "neutral"}>
                  Events
                </Badge>
              </CardHeader>
              <CardBody className="space-y-2 text-[13px]">
                {Object.keys(outboxByStatus).length === 0 ? (
                  <p className="text-[#525252]">No domain outbox events recorded yet.</p>
                ) : (
                  <div className="flex flex-wrap gap-4">
                    {Object.entries(outboxByStatus).map(([status, count]) => (
                      <div key={status} className="rounded-[6px] border border-[#E5E5E3] bg-[#F8F8F7] px-3 py-2">
                        <p className="text-[11px] uppercase tracking-wider text-[#737373]">{status}</p>
                        <p className="tabular-nums text-[16px] font-semibold text-[#171717]">{count}</p>
                      </div>
                    ))}
                  </div>
                )}
              </CardBody>
            </Card>
          </section>
        </>
      ) : null}

      {/* Recent Orders Preview */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[16px] font-semibold text-[#171717]">Recent Orders</h2>
          <Link
            to="/admin/orders"
            className="inline-flex items-center gap-1 text-[13px] font-medium text-[#171717] underline underline-offset-4"
          >
            View all orders
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        {recentOrdersQuery.isLoading ? (
          <Skeleton className="h-44 w-full" />
        ) : recentOrders.length === 0 ? (
          <p className="text-[13px] text-[#525252]">No orders recorded yet.</p>
        ) : (
          <TableContainer>
            <TableHead>
              <Tr>
                <Th>Order</Th>
                <Th>Customer</Th>
                <Th>Status</Th>
                <Th align="right">Total</Th>
                <Th>Created</Th>
              </Tr>
            </TableHead>
            <tbody>
              {recentOrders.map((ord) => (
                <Tr key={ord.id}>
                  <Td className="font-mono text-[12px]">#{ord.id.slice(0, 8)}</Td>
                  <Td>
                    <p className="font-medium text-[#171717]">{ord.customer_name || "Customer"}</p>
                    <p className="text-[12px] text-[#737373]">{ord.customer_email || ord.user_id}</p>
                  </Td>
                  <Td>
                    <OrderStatusBadge status={ord.status} />
                  </Td>
                  <Td align="right" className="tabular-nums font-semibold">
                    {formatCurrency(ord.total_amount, ord.currency)}
                  </Td>
                  <Td className="whitespace-nowrap text-[12px] text-[#525252]">
                    {formatDateTime(ord.created_at)}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </TableContainer>
        )}
      </section>
    </div>
  );
}
