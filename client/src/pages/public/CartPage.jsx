import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Clock, Info, RefreshCw, ShoppingBag, Trash2 } from "lucide-react";
import { flashSalesApi, productsApi } from "../../api/index.js";
import { ProductImage } from "../../components/domain/ProductImage.jsx";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
} from "../../components/ui/index.js";
import { useCart } from "../../state/cart.context.jsx";
import {
  evaluateCatalogItemEligibility,
  evaluateCheckoutHoldDisplay,
  evaluateFlashSaleEligibility,
  getCartCheckoutActionState,
  getUniqueCartQueryTargets,
} from "../../utils/cart.js";
import { loadCheckoutHold, saveCheckoutHold } from "../../utils/checkout.js";
import { formatCountdown, formatCurrency } from "../../utils/format.js";

export function CartPage() {
  const {
    items,
    totalCount,
    catalogSubtotal,
    currency,
    updateQuantity,
    removeItem,
    syncItemFromServer,
    clearCart,
  } = useCart();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [checkoutHold, setCheckoutHold] = useState(() => loadCheckoutHold());
  const [holdNowMs, setHoldNowMs] = useState(() => Date.now());

  const uniqueTargets = useMemo(() => getUniqueCartQueryTargets(items), [items]);

  // Share query keys with FlashSaleDetailPage / ProductDetailPage without consuming AbortSignal
  // so TanStack Query reuses one in-flight request across React StrictMode mount cycles.
  const saleQueries = useQueries({
    queries: uniqueTargets.saleIds.map((saleId) => ({
      queryKey: ["flash-sales", "detail", saleId],
      queryFn: () => flashSalesApi.getPublicFlashSaleById(saleId),
      enabled: Boolean(saleId),
    })),
  });

  const productQueries = useQueries({
    queries: uniqueTargets.productIds.map((productId) => ({
      queryKey: ["products", "detail", productId],
      queryFn: () => productsApi.getProductById(productId),
      enabled: Boolean(productId),
    })),
  });

  const verifying =
    saleQueries.some((q) => q.isFetching) || productQueries.some((q) => q.isFetching);

  const queryErrors = useMemo(() => {
    const errors = [];
    saleQueries.forEach((q) => {
      if (q.isError && q.error) errors.push(q.error);
    });
    productQueries.forEach((q) => {
      if (q.isError && q.error) errors.push(q.error);
    });
    return errors;
  }, [saleQueries, productQueries]);

  const verifyError = queryErrors[0]?.message || null;

  const salesById = useMemo(() => {
    const map = {};
    uniqueTargets.saleIds.forEach((id, idx) => {
      const q = saleQueries[idx];
      if (q?.data) map[id] = { data: q.data, error: null };
      else if (q?.isError) map[id] = { data: null, error: q.error };
    });
    return map;
  }, [uniqueTargets.saleIds, saleQueries]);

  const productsById = useMemo(() => {
    const map = {};
    uniqueTargets.productIds.forEach((id, idx) => {
      const q = productQueries[idx];
      if (q?.data) map[id] = { data: q.data, error: null };
      else if (q?.isError) map[id] = { data: null, error: q.error };
    });
    return map;
  }, [uniqueTargets.productIds, productQueries]);

  const eligibilityByKey = useMemo(() => {
    const nextMap = {};
    for (const item of items) {
      if (item.kind === "flash_sale") {
        const entry = salesById[String(item.flash_sale_id)];
        if (!entry) continue;
        nextMap[item.key] = evaluateFlashSaleEligibility(item, entry.data, entry.error);
      } else {
        const entry = productsById[String(item.product_id)];
        if (!entry) continue;
        nextMap[item.key] = evaluateCatalogItemEligibility(item, entry.data, entry.error);
      }
    }
    return nextMap;
  }, [items, salesById, productsById]);

  // Synchronize persisted price/stock changes once live server data resolves
  useEffect(() => {
    for (const item of items) {
      const status = eligibilityByKey[item.key];
      if (!status) continue;
      if (item.kind === "flash_sale" && status.liveItem) {
        const livePrice = Number(status.liveItem.flash_price);
        const liveRemaining = Number(status.liveItem.remaining_quantity || 0);
        const liveMax = Number(status.liveItem.max_per_user || 1);
        if (
          livePrice !== Number(item.unit_price) ||
          liveRemaining !== Number(item.remaining_quantity) ||
          liveMax !== Number(item.max_per_user)
        ) {
          syncItemFromServer(item.key, {
            unit_price: livePrice,
            remaining_quantity: liveRemaining,
            max_per_user: liveMax,
          });
        }
      } else if (item.kind === "catalog" && status.liveProduct) {
        const livePrice = Number(status.liveProduct.price);
        if (livePrice !== Number(item.unit_price)) {
          syncItemFromServer(item.key, { unit_price: livePrice });
        }
      }
    }
  }, [items, eligibilityByKey, syncItemFromServer]);

  const handleVerifyAvailability = useCallback(async () => {
    const targetKeys = [
      ...uniqueTargets.saleIds.map((id) => ["flash-sales", "detail", id]),
      ...uniqueTargets.productIds.map((id) => ["products", "detail", id]),
    ];
    await Promise.all(
      targetKeys.map((queryKey) => queryClient.refetchQueries({ queryKey, exact: true }))
    );
  }, [queryClient, uniqueTargets]);

  const holdDisplay = useMemo(
    () => evaluateCheckoutHoldDisplay(checkoutHold, holdNowMs),
    [checkoutHold, holdNowMs]
  );

  // Tick every second only while an active checkout reservation hold is counting down
  useEffect(() => {
    if (!holdDisplay || holdDisplay.state !== "active") return undefined;
    const timer = window.setInterval(() => setHoldNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [holdDisplay?.state]);

  const handleDismissHoldNotice = useCallback(() => {
    saveCheckoutHold(null);
    setCheckoutHold(null);
  }, []);

  const flashSaleItems = useMemo(
    () => items.filter((i) => i.kind === "flash_sale"),
    [items]
  );
  const catalogItems = useMemo(
    () => items.filter((i) => i.kind === "catalog"),
    [items]
  );

  const checkoutState = useMemo(
    () =>
      getCartCheckoutActionState({
        flashSaleItems,
        catalogItems,
        eligibilityByKey,
        isVerifying: verifying,
      }),
    [flashSaleItems, catalogItems, eligibilityByKey, verifying]
  );

  const holdBanner = holdDisplay ? (
    <AlertBanner
      tone={holdDisplay.state === "active" ? "info" : "warning"}
      title={
        holdDisplay.state === "active"
          ? `Active Reservation Hold (${formatCountdown(holdDisplay.remainingSeconds * 1000)} remaining)`
          : "Previous Flash-Drop Reservation Expired"
      }
      className="mb-6"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <span className="flex items-center gap-2">
          <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{holdDisplay.message}</span>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {holdDisplay.state === "active" && holdDisplay.orderId ? (
            <Button
              size="sm"
              variant="accent"
              onClick={() => navigate(`/checkout?orderId=${holdDisplay.orderId}`)}
            >
              Resume Payment
            </Button>
          ) : (
            holdDisplay.saleId &&
            holdDisplay.itemId && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  navigate(
                    `/checkout?saleId=${holdDisplay.saleId}&itemId=${holdDisplay.itemId}&qty=${holdDisplay.quantity}`
                  )
                }
              >
                Reserve Again
              </Button>
            )
          )}
          <Button size="sm" variant="ghost" onClick={handleDismissHoldNotice}>
            Dismiss
          </Button>
        </div>
      </div>
    </AlertBanner>
  ) : null;

  if (items.length === 0) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-12 sm:px-6">
        {holdBanner}
        <EmptyState
          title="Your shopping bag is empty"
          description="Browse catalog items to track prices or explore active Flash Drops for 5-minute reserved checkout."
          action={
            <div className="flex flex-wrap justify-center gap-3">
              <Link to="/flash-sales">
                <Button variant="accent">Browse Flash Drops</Button>
              </Link>
              <Link to="/products">
                <Button variant="secondary">Explore Catalog</Button>
              </Link>
            </div>
          }
        />
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
      <div className="mb-6 flex flex-col justify-between gap-4 border-b border-[#E5E5E3] pb-5 sm:flex-row sm:items-end">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Shopping Bag
          </p>
          <h1 className="mt-1 flex items-center gap-2.5 text-[26px] font-semibold tracking-tight text-[#171717]">
            <ShoppingBag className="h-5 w-5 text-[#525252]" aria-hidden="true" />
            Review Your Bag
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            variant="secondary"
            size="sm"
            loading={verifying}
            onClick={handleVerifyAvailability}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Verify availability
          </Button>
          <Button variant="ghost" size="sm" onClick={clearCart}>
            Clear bag
          </Button>
        </div>
      </div>

      {holdBanner}

      {verifyError && (
        <AlertBanner tone="danger" title="Availability check failed" className="mb-6">
          {verifyError}
        </AlertBanner>
      )}

      <div className="grid gap-8 lg:grid-cols-12">
        <div className="min-w-0 space-y-8 lg:col-span-8">
          {/* Flash-Sale Items Section */}
          {flashSaleItems.length > 0 && (
            <section className="min-w-0 space-y-3" aria-labelledby="cart-flash-drops-heading">
              <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
                <h2
                  id="cart-flash-drops-heading"
                  className="text-[17px] font-semibold text-[#171717]"
                >
                  Flash-Sale Drops (Checkout Enabled)
                </h2>
                <span className="text-[12px] text-[#737373]">
                  Each drop reserves stock atomically for 5 minutes
                </span>
              </div>

              {flashSaleItems.map((item) => {
                const status = eligibilityByKey[item.key];
                const isEligible = Boolean(status?.eligible);

                return (
                  <Card key={item.key} className="min-w-0 overflow-hidden">
                    <CardBody className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex min-w-0 flex-1 items-start gap-3.5 sm:items-center">
                        <div className="h-16 w-20 shrink-0 overflow-hidden rounded-[6px] border border-[#E5E5E3]">
                          <ProductImage
                            src={item.image_url}
                            sku={item.sku}
                            name={item.name}
                            aspectClass="h-full w-full"
                            compact
                          />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge tone="accent">Flash Drop</Badge>
                            {item.sku && (
                              <span
                                title={item.sku}
                                className="inline-block max-w-full truncate font-mono text-[11px] font-medium uppercase tracking-wider text-[#737373] sm:max-w-[220px]"
                              >
                                {item.sku}
                              </span>
                            )}
                            {status ? (
                              <Badge tone={isEligible ? "success" : "danger"}>
                                {isEligible ? "Eligible" : "Unavailable"}
                              </Badge>
                            ) : (
                              <Badge tone="neutral">Checking</Badge>
                            )}
                          </div>
                          <Link
                            to={`/flash-sales/${item.flash_sale_id}`}
                            className="block truncate text-[16px] font-medium text-[#171717] hover:underline"
                            title={item.name}
                          >
                            {item.name}
                          </Link>
                          <p className="break-words text-[12px] text-[#525252]">
                            Campaign: {item.sale_title} • Limit {item.max_per_user} per account
                          </p>
                          {status && !status.eligible && status.reason && (
                            <p className="break-words text-[12px] font-medium text-[#B91C1C]">
                              {status.reason}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-col items-start gap-3 sm:shrink-0 sm:items-end">
                        <div className="text-left sm:text-right">
                          <p className="tabular-nums text-[16px] font-semibold text-[#171717]">
                            {formatCurrency(item.unit_price * item.quantity, item.currency)}
                          </p>
                          <p className="tabular-nums text-[12px] text-[#737373]">
                            {formatCurrency(item.unit_price, item.currency)} each
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <div className="inline-flex items-center rounded-[6px] border border-[#E5E5E3] bg-white">
                            <button
                              type="button"
                              aria-label={`Decrease quantity for ${item.name}`}
                              onClick={() => updateQuantity(item.key, item.quantity - 1)}
                              className="h-8 w-8 text-[14px] text-[#171717] hover:bg-[#F8F8F7]"
                            >
                              -
                            </button>
                            <span className="w-8 text-center tabular-nums text-[13px] font-medium">
                              {item.quantity}
                            </span>
                            <button
                              type="button"
                              aria-label={`Increase quantity for ${item.name}`}
                              disabled={item.quantity >= Number(item.max_per_user || 1)}
                              onClick={() => updateQuantity(item.key, item.quantity + 1)}
                              className="h-8 w-8 text-[14px] text-[#171717] hover:bg-[#F8F8F7] disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>

                          <Button
                            variant="accent"
                            size="sm"
                            disabled={!isEligible || verifying}
                            onClick={() =>
                              navigate(
                                `/checkout?saleId=${item.flash_sale_id}&itemId=${item.flash_sale_item_id}&qty=${item.quantity}`
                              )
                            }
                          >
                            Checkout Drop
                          </Button>

                          <button
                            type="button"
                            aria-label={`Remove ${item.name}`}
                            onClick={() => removeItem(item.key)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-[6px] border border-[#E5E5E3] text-[#737373] hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#B91C1C]"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </CardBody>
                  </Card>
                );
              })}
            </section>
          )}

          {/* Catalog Saved Items Section */}
          {catalogItems.length > 0 && (
            <section className="min-w-0 space-y-3" aria-labelledby="cart-saved-catalog-heading">
              <div>
                <h2
                  id="cart-saved-catalog-heading"
                  className="text-[17px] font-semibold text-[#171717]"
                >
                  Saved Catalog Items (Checkout Unsupported)
                </h2>
                <p className="mt-0.5 text-[12px] text-[#525252]">
                  Catalog items track live price and active status only; online order checkout is restricted exclusively to flash-sale drops.
                </p>
              </div>

              <AlertBanner tone="info" title="Standard catalog checkout is not enabled">
                Items in this section stay saved in your bag for price tracking, but cannot be purchased directly yet. Select an active Flash Drop to reserve and complete checkout.
              </AlertBanner>

              {catalogItems.map((item) => {
                const status = eligibilityByKey[item.key];
                return (
                  <Card key={item.key} className="min-w-0 overflow-hidden">
                    <CardBody className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex min-w-0 flex-1 items-center gap-3.5">
                        <div className="h-16 w-20 shrink-0 overflow-hidden rounded-[6px] border border-[#E5E5E3]">
                          <ProductImage
                            src={item.image_url}
                            sku={item.sku}
                            name={item.name}
                            aspectClass="h-full w-full"
                            compact
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge tone="neutral">Saved Only</Badge>
                            {item.sku && (
                              <span
                                title={item.sku}
                                className="inline-block max-w-full truncate font-mono text-[11px] font-medium uppercase tracking-wider text-[#737373] sm:max-w-[220px]"
                              >
                                {item.sku}
                              </span>
                            )}
                            {status && !status.eligible && (
                              <Badge tone="danger">Unavailable</Badge>
                            )}
                          </div>
                          <Link
                            to={`/products/${item.product_id}`}
                            className="mt-0.5 block truncate text-[15px] font-medium text-[#171717] hover:underline"
                            title={item.name}
                          >
                            {item.name}
                          </Link>
                          <p className="break-words text-[12px] text-[#737373]">
                            Reference item only — excluded from checkout total
                          </p>
                          {status && !status.eligible && status.reason && (
                            <p className="break-words text-[12px] text-[#B91C1C]">{status.reason}</p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3 sm:shrink-0 sm:justify-end">
                        <div className="inline-flex items-center rounded-[6px] border border-[#E5E5E3] bg-white">
                          <button
                            type="button"
                            aria-label={`Decrease quantity for ${item.name}`}
                            onClick={() => updateQuantity(item.key, item.quantity - 1)}
                            className="h-8 w-8 text-[14px] hover:bg-[#F8F8F7]"
                          >
                            -
                          </button>
                          <span className="w-8 text-center tabular-nums text-[13px] font-medium">
                            {item.quantity}
                          </span>
                          <button
                            type="button"
                            aria-label={`Increase quantity for ${item.name}`}
                            onClick={() => updateQuantity(item.key, item.quantity + 1)}
                            className="h-8 w-8 text-[14px] hover:bg-[#F8F8F7]"
                          >
                            +
                          </button>
                        </div>

                        <p className="min-w-[84px] text-right tabular-nums text-[15px] font-semibold text-[#171717]">
                          {formatCurrency(item.unit_price * item.quantity, item.currency)}
                        </p>

                        <button
                          type="button"
                          aria-label={`Remove ${item.name}`}
                          onClick={() => removeItem(item.key)}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-[6px] border border-[#E5E5E3] text-[#737373] hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#B91C1C]"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </CardBody>
                  </Card>
                );
              })}
            </section>
          )}
        </div>

        {/* Summary Column */}
        <aside className="min-w-0 lg:col-span-4">
          <Card className="min-w-0 overflow-hidden sticky top-24 bg-[#F8F8F7]">
            <CardHeader>
              <h2 className="text-[16px] font-semibold text-[#171717]">Bag Summary</h2>
            </CardHeader>
            <CardBody className="space-y-4 text-[14px]">
              <div className="flex justify-between">
                <span className="text-[#525252]">Total items in bag</span>
                <span className="tabular-nums font-medium text-[#171717]">{totalCount}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#525252]">
                  Eligible Flash Drops ({checkoutState.eligibleFlashCount} units)
                </span>
                <span className="tabular-nums font-semibold text-[#171717]">
                  {formatCurrency(checkoutState.eligibleFlashSubtotal, currency)}
                </span>
              </div>
              {catalogItems.length > 0 && (
                <div className="flex justify-between">
                  <span className="text-[#525252]">Saved catalog value (not checkoutable)</span>
                  <span className="tabular-nums font-medium text-[#525252]">
                    {formatCurrency(catalogSubtotal, currency)}
                  </span>
                </div>
              )}

              <div className="space-y-2.5 border-t border-[#E5E5E3] pt-3">
                {checkoutState.hasFlashSaleItems ? (
                  <>
                    <Button
                      variant="accent"
                      className="w-full"
                      disabled={!checkoutState.canCheckoutFlashDrop}
                      onClick={() => {
                        const target = checkoutState.nextEligibleFlashItem;
                        if (target) {
                          navigate(
                            `/checkout?saleId=${target.flash_sale_id}&itemId=${target.flash_sale_item_id}&qty=${target.quantity}`
                          );
                        }
                      }}
                    >
                      {checkoutState.hasEligibleFlashItems
                        ? "Checkout Next Eligible Drop"
                        : verifying
                        ? "Checking Eligibility..."
                        : "No Eligible Drop Ready"}
                    </Button>
                    <p className="text-[12px] text-[#525252]">
                      {checkoutState.hasEligibleFlashItems
                        ? "Reserves one Flash Drop at a time atomically for 5 minutes before Razorpay checkout."
                        : "Resolve unavailable or paused flash-drop items above to reserve inventory."}
                    </p>
                  </>
                ) : (
                  <>
                    <Button variant="secondary" className="w-full" disabled>
                      Catalog Checkout Unavailable
                    </Button>
                    <p className="flex items-start gap-1.5 text-[12px] text-[#525252]">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#737373]" aria-hidden="true" />
                      <span>
                        Regular catalog checkout is not active yet. Browse active Flash Drops to reserve and pay for an item.
                      </span>
                    </p>
                    <Link to="/flash-sales" className="block">
                      <Button variant="accent" className="w-full">
                        Browse Active Flash Drops
                      </Button>
                    </Link>
                  </>
                )}
              </div>
            </CardBody>
          </Card>
        </aside>
      </div>
    </main>
  );
}
