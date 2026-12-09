import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react";
import { flashSalesApi } from "../../api/index.js";
import { FlashSaleCountdown } from "../../components/domain/FlashSaleCountdown.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  Skeleton,
} from "../../components/ui/index.js";
import {
  FLASH_SALE_STATUS_META,
  PUBLIC_FLASH_SALE_STATUSES,
  getFlashSaleCountdownMeta,
} from "../../utils/flashSales.js";
import { formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage } from "../../utils/errors.js";

export function FlashSalesPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const statusParam = searchParams.get("status") || "active";
  const status = PUBLIC_FLASH_SALE_STATUSES.some((s) => s.value === statusParam)
    ? statusParam
    : "active";
  const pageRaw = Number.parseInt(searchParams.get("page") || "1", 10);
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
  const limit = 12;

  const salesQuery = useQuery({
    queryKey: ["flash-sales", "public", { status, page, limit }],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      flashSalesApi.listPublicFlashSales({ status, page, limit }, { signal }),
  });

  const sales = salesQuery.data?.flash_sales || [];
  const pagination = salesQuery.data?.pagination || {
    page: 1,
    limit,
    total: 0,
    total_pages: 1,
  };

  const setFilter = (patch) => {
    const next = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      next.set(k, String(v));
    }
    setSearchParams(next);
  };

  const emptyCopy = useMemo(() => {
    if (status === "active") return "There are no active flash-sale campaigns running right now.";
    if (status === "scheduled") return "No upcoming flash-sale campaigns are scheduled yet.";
    if (status === "paused") return "No flash-sale campaigns are currently paused.";
    return "No completed flash-sale campaigns found.";
  }, [status]);

  return (
    <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
      <div className="mb-6 flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Promotional Drops
          </p>
          <h1 className="mt-1 text-[26px] font-semibold tracking-tight text-[#171717]">
            Flash Sales
          </h1>
        </div>
        <p className="tabular-nums text-[13px] text-[#525252]">
          {salesQuery.isLoading ? "Loading campaigns..." : `${pagination.total} campaigns`}
        </p>
      </div>

      {/* Status Filter Tabs */}
      <div
        role="tablist"
        aria-label="Flash sale campaign status"
        className="mb-8 flex flex-wrap gap-2"
      >
        {PUBLIC_FLASH_SALE_STATUSES.map((tab) => {
          const isSelected = status === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setFilter({ status: tab.value, page: 1 })}
              className={`h-9 rounded-[6px] border px-3.5 text-[13px] font-medium transition-colors ${
                isSelected
                  ? "border-[#171717] bg-[#171717] text-white"
                  : "border-[#E5E5E3] bg-white text-[#525252] hover:border-[#D4D4D0] hover:text-[#171717]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {salesQuery.isError && (
        <AlertBanner
          tone="danger"
          title="Could not load flash sales"
          className="mb-6"
          action={
            <Button variant="secondary" size="sm" onClick={() => salesQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(salesQuery.error)}
        </AlertBanner>
      )}

      {salesQuery.isLoading ? (
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <Skeleton key={idx} className="h-44 w-full" />
          ))}
        </div>
      ) : !salesQuery.isError && sales.length === 0 ? (
        <EmptyState
          title={`No ${status} drops`}
          description={emptyCopy}
          action={
            status !== "active" ? (
              <Button variant="secondary" onClick={() => setFilter({ status: "active", page: 1 })}>
                View live drops
              </Button>
            ) : null
          }
        />
      ) : (
        <>
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {sales.map((sale) => {
              const badge = FLASH_SALE_STATUS_META[sale.status] || FLASH_SALE_STATUS_META.ended;
              const countdown = getFlashSaleCountdownMeta(sale);

              return (
                <Link
                  key={sale.id}
                  to={`/flash-sales/${sale.id}`}
                  className="group flex flex-col justify-between rounded-[8px] border border-[#E5E5E3] bg-white p-5 transition-colors hover:border-[#D4D4D0]"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                      <span className="tabular-nums text-[12px] text-[#737373]">
                        {sale.item_count} {sale.item_count === 1 ? "item" : "items"}
                      </span>
                    </div>

                    <h2 className="mt-3 text-[17px] font-semibold text-[#171717]">
                      {sale.title}
                    </h2>
                    {sale.description && (
                      <p className="mt-1.5 line-clamp-2 text-[13px] text-[#525252]">
                        {sale.description}
                      </p>
                    )}
                  </div>

                  <div className="mt-5 space-y-3 border-t border-[#E5E5E3] pt-4">
                    {countdown.targetIso && (
                      <FlashSaleCountdown
                        targetIso={countdown.targetIso}
                        label={countdown.label}
                        onExpire={() => salesQuery.refetch()}
                      />
                    )}
                    <div className="flex items-center justify-between text-[12px] text-[#737373]">
                      <span>
                        {sale.status === "scheduled"
                          ? `Starts ${formatDateTime(sale.start_time)}`
                          : `Ends ${formatDateTime(sale.end_time)}`}
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium text-[#171717]">
                        View items
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>

          {pagination.total_pages > 1 && (
            <nav
              aria-label="Flash sales pagination"
              className="mt-10 flex items-center justify-between border-t border-[#E5E5E3] pt-5"
            >
              <Button
                variant="secondary"
                size="sm"
                disabled={page <= 1}
                onClick={() => setFilter({ status, page: page - 1 })}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Previous
              </Button>
              <span className="tabular-nums text-[13px] text-[#525252]">
                Page <strong className="font-medium text-[#171717]">{pagination.page}</strong> of{" "}
                <strong className="font-medium text-[#171717]">{pagination.total_pages}</strong>
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={page >= pagination.total_pages}
                onClick={() => setFilter({ status, page: page + 1 })}
              >
                Next
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </main>
  );
}
