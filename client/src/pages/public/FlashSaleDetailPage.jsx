import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, RefreshCw, ShoppingBag } from "lucide-react";
import { flashSalesApi } from "../../api/index.js";
import { FlashSaleCountdown } from "../../components/domain/FlashSaleCountdown.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardBody,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import { useCart } from "../../state/cart.context.jsx";
import {
  FLASH_SALE_STATUS_META,
  getFlashSaleCountdownMeta,
  isFlashSaleItemAvailable,
} from "../../utils/flashSales.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function FlashSaleDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { addFlashSaleItem } = useCart();
  const [quantities, setQuantities] = useState({});
  const [addedItemIds, setAddedItemIds] = useState({});

  const saleQuery = useQuery({
    queryKey: ["flash-sales", "detail", id],
    queryFn: ({ signal }) => flashSalesApi.getPublicFlashSaleById(id, { signal }),
    enabled: Boolean(id),
  });

  const sale = saleQuery.data;

  if (saleQuery.isLoading) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8">
        <Skeleton className="mb-6 h-4 w-48" />
        <Skeleton className="mb-8 h-36 w-full" />
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-56 w-full" />
          ))}
        </div>
      </main>
    );
  }

  if (saleQuery.isError) {
    const isNotFound = saleQuery.error?.status === 404 || saleQuery.error?.status === 400;
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        {isNotFound ? (
          <EmptyState
            title="Flash sale not found"
            description="This promotional campaign does not exist or could not be loaded."
            action={
              <Link to="/flash-sales">
                <Button variant="primary">Browse all drops</Button>
              </Link>
            }
          />
        ) : (
          <AlertBanner
            tone="danger"
            title="Failed to load flash sale"
            action={
              <Button variant="secondary" size="sm" onClick={() => saleQuery.refetch()}>
                Retry
              </Button>
            }
          >
            {getActionableErrorMessage(saleQuery.error)}
          </AlertBanner>
        )}
      </main>
    );
  }

  if (!sale) return null;

  const badge = FLASH_SALE_STATUS_META[sale.status] || FLASH_SALE_STATUS_META.ended;
  const countdown = getFlashSaleCountdownMeta(sale);
  const items = Array.isArray(sale.items) ? sale.items : [];

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8">
      <nav aria-label="Breadcrumb" className="mb-6 flex items-center gap-2 text-[13px] text-[#525252]">
        <Link to="/" className="hover:text-[#171717]">
          Home
        </Link>
        <span>/</span>
        <Link to="/flash-sales" className="hover:text-[#171717]">
          Flash Drops
        </Link>
        <span>/</span>
        <span className="truncate text-[#171717]">{sale.title}</span>
      </nav>

      {/* Campaign Header Banner */}
      <section className="mb-8 rounded-[8px] border border-[#E5E5E3] bg-[#F8F8F7] p-6 sm:p-8">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <Badge tone={badge.tone}>{badge.label}</Badge>
              {countdown.targetIso && (
                <FlashSaleCountdown
                  targetIso={countdown.targetIso}
                  label={countdown.label}
                  onExpire={() => saleQuery.refetch()}
                />
              )}
            </div>
            <h1 className="mt-3 text-[26px] font-semibold tracking-tight text-[#171717]">
              {sale.title}
            </h1>
            {sale.description && (
              <p className="mt-2 max-w-2xl text-[14px] leading-relaxed text-[#525252]">
                {sale.description}
              </p>
            )}
          </div>

          <Button
            variant="secondary"
            size="sm"
            loading={saleQuery.isFetching}
            onClick={() => saleQuery.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh availability
          </Button>
        </div>

        <dl className="mt-6 grid grid-cols-1 gap-4 border-t border-[#E5E5E3] pt-4 text-[13px] sm:grid-cols-3">
          <div>
            <dt className="text-[#737373]">Starts</dt>
            <dd className="mt-0.5 font-medium text-[#171717]">{formatDateTime(sale.start_time)}</dd>
          </div>
          <div>
            <dt className="text-[#737373]">Ends</dt>
            <dd className="mt-0.5 font-medium text-[#171717]">{formatDateTime(sale.end_time)}</dd>
          </div>
          <div>
            <dt className="text-[#737373]">Server Campaign Status</dt>
            <dd className="mt-0.5 font-medium capitalize text-[#171717]">{sale.status}</dd>
          </div>
        </dl>
      </section>

      {sale.status === "paused" && (
        <AlertBanner tone="warning" title="Campaign temporarily paused" className="mb-6">
          Purchases are paused by an administrator while inventory checks are underway.
        </AlertBanner>
      )}

      {sale.status === "scheduled" && (
        <AlertBanner tone="info" title="Upcoming campaign" className="mb-6">
          This drop has not been activated on the server yet. Refresh once the scheduled start window opens.
        </AlertBanner>
      )}

      {/* Enrolled Items */}
      <section>
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-[18px] font-semibold text-[#171717]">Enrolled Items</h2>
          <span className="tabular-nums text-[13px] text-[#525252]">
            {items.length} {items.length === 1 ? "product" : "products"}
          </span>
        </div>

        {items.length === 0 ? (
          <EmptyState
            title="No items enrolled in this campaign"
            description="An administrator has not enrolled any promotional inventory yet."
          />
        ) : (
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((item) => {
              const available = isFlashSaleItemAvailable(sale, item);
              const remaining = Math.max(0, Number(item.remaining_quantity || 0));
              const allocated = Math.max(1, Number(item.allocated_quantity || 1));
              const maxAllowed = Math.max(1, Math.min(Number(item.max_per_user || 1), remaining || 1));
              const qty = Math.min(maxAllowed, Math.max(1, quantities[item.id] || 1));
              const percentLeft = Math.min(100, Math.round((remaining / allocated) * 100));

              return (
                <Card key={item.id} className="flex flex-col justify-between">
                  <CardBody className="flex flex-1 flex-col justify-between gap-4">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">
                          {item.product_sku}
                        </span>
                        {Number(item.discount_percentage) > 0 && (
                          <Badge tone="accent">{item.discount_percentage}% OFF</Badge>
                        )}
                      </div>

                      <h3 className="mt-2 text-[16px] font-semibold text-[#171717]">
                        {item.product_name}
                      </h3>

                      <div className="mt-3 flex items-baseline gap-2.5">
                        <span className="tabular-nums text-[20px] font-semibold text-[#171717]">
                          {formatCurrency(item.flash_price, "INR")}
                        </span>
                        <span className="tabular-nums text-[13px] text-[#737373] line-through">
                          {formatCurrency(item.regular_price, "INR")}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-3 border-t border-[#E5E5E3] pt-3">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="font-medium text-[#525252]">
                          {remaining > 0 ? `${remaining} of ${allocated} remaining` : "Sold out"}
                        </span>
                        <span className="tabular-nums text-[#737373]">
                          Limit {item.max_per_user} / user
                        </span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#F1F1EF]">
                        <div
                          className={`h-full transition-all ${
                            remaining > 0 ? "bg-[#C2410C]" : "bg-[#D4D4D0]"
                          }`}
                          style={{ width: `${percentLeft}%` }}
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <Badge tone={available ? "success" : "neutral"}>
                          {available
                            ? "Available"
                            : remaining === 0
                              ? "Sold Out"
                              : `Sale ${sale.status}`}
                        </Badge>
                        <Link
                          to={`/products/${item.product_id}`}
                          className="text-[13px] font-medium text-[#171717] underline underline-offset-4 hover:text-[#525252]"
                        >
                          Product specs
                        </Link>
                      </div>

                      {available && (
                        <div className="flex flex-wrap items-center gap-2 pt-2">
                          <div className="inline-flex h-9 items-center rounded-[6px] border border-[#E5E5E3] bg-white">
                            <button
                              type="button"
                              aria-label={`Decrease quantity for ${item.product_name}`}
                              onClick={() =>
                                setQuantities((p) => ({
                                  ...p,
                                  [item.id]: Math.max(1, qty - 1),
                                }))
                              }
                              className="h-full w-8 text-[14px] hover:bg-[#F8F8F7]"
                            >
                              -
                            </button>
                            <span className="w-7 text-center tabular-nums text-[13px] font-medium">
                              {qty}
                            </span>
                            <button
                              type="button"
                              aria-label={`Increase quantity for ${item.product_name}`}
                              disabled={qty >= maxAllowed}
                              onClick={() =>
                                setQuantities((p) => ({
                                  ...p,
                                  [item.id]: Math.min(maxAllowed, qty + 1),
                                }))
                              }
                              className="h-full w-8 text-[14px] hover:bg-[#F8F8F7] disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>

                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              addFlashSaleItem(sale, item, qty);
                              setAddedItemIds((p) => ({ ...p, [item.id]: true }));
                            }}
                          >
                            <ShoppingBag className="h-3.5 w-3.5" aria-hidden="true" />
                            {addedItemIds[item.id] ? "Added" : "Add to Bag"}
                          </Button>

                          <Button
                            variant="accent"
                            size="sm"
                            onClick={() =>
                              navigate(`/checkout?saleId=${sale.id}&itemId=${item.id}&qty=${qty}`)
                            }
                          >
                            Buy Drop
                          </Button>
                        </div>
                      )}
                    </div>
                  </CardBody>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <div className="mt-10 border-t border-[#E5E5E3] pt-6">
        <Link to="/flash-sales">
          <Button variant="secondary" size="sm">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            All Flash Drops
          </Button>
        </Link>
      </div>
    </main>
  );
}
