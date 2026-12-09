import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Lock, RefreshCw } from "lucide-react";
import {
  checkoutApi,
  flashSalesApi,
  generateIdempotencyKey,
} from "../../api/index.js";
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
import { useCart } from "../../state/cart.context.jsx";
import { makeCartItemKey } from "../../utils/cart.js";
import {
  clearReserveIdempotencyKey,
  createReservationHoldRecord,
  getOrCreateReserveIdempotencyKey,
  isOrderPendingWithinWindow,
  loadCheckoutHold,
  saveCheckoutHold,
} from "../../utils/checkout.js";
import { isFlashSaleItemAvailable } from "../../utils/flashSales.js";
import { formatCurrency, formatDateTime } from "../../utils/format.js";
import { getActionableErrorMessage, normalizeApiError } from "../../utils/errors.js";

export function CheckoutPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { removeItem } = useCart();

  const orderIdParam = searchParams.get("orderId");
  const saleIdParam = searchParams.get("saleId");
  const itemIdParam = searchParams.get("itemId");
  const qtyParam = Number.parseInt(searchParams.get("qty") || "1", 10);

  const [holdRecord, setHoldRecord] = useState(() => loadCheckoutHold());
  const [quantity, setQuantity] = useState(Number.isInteger(qtyParam) && qtyParam >= 1 ? qtyParam : 1);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [cancelNotice, setCancelNotice] = useState(null);
  const submitLockRef = useRef(false);

  // Sync hold state cleanly when URL explicitly switches to a new sale/item without active orderId
  useEffect(() => {
    if (orderIdParam) return;
    if (
      holdRecord?.reservation &&
      saleIdParam &&
      itemIdParam &&
      (String(holdRecord.reservation.flash_sale_id) !== String(saleIdParam) ||
        String(holdRecord.reservation.flash_sale_item_id) !== String(itemIdParam))
    ) {
      // Clear stale hold if user opened checkout for a different item
      saveCheckoutHold(null);
      clearReserveIdempotencyKey();
      setHoldRecord(null);
    }
  }, [orderIdParam, saleIdParam, itemIdParam, holdRecord]);

  const activeOrderId = orderIdParam || holdRecord?.orderId || null;

  const orderQuery = useQuery({
    queryKey: ["checkout", "order", activeOrderId],
    enabled: Boolean(activeOrderId),
    queryFn: ({ signal }) => checkoutApi.getOrder(activeOrderId, { signal }),
  });

  const saleQuery = useQuery({
    queryKey: ["flash-sales", "checkout-source", saleIdParam],
    enabled: Boolean(saleIdParam) && !activeOrderId,
    queryFn: ({ signal }) => flashSalesApi.getPublicFlashSaleById(saleIdParam, { signal }),
  });

  const sale = saleQuery.data;
  const item = useMemo(() => {
    if (!sale || !itemIdParam) return null;
    return (sale.items || []).find((i) => String(i.id) === String(itemIdParam)) || null;
  }, [sale, itemIdParam]);

  // Clamp chosen quantity cleanly whenever authoritative item metadata refreshes
  useEffect(() => {
    if (!item) return;
    const remaining = Math.max(0, Number(item.remaining_quantity || 0));
    const maxUser = Math.max(1, Number(item.max_per_user || 1));
    const maxAllowed = Math.max(1, Math.min(maxUser, remaining || 1));
    setQuantity((prev) => Math.min(maxAllowed, Math.max(1, prev)));
  }, [item]);

  const order = orderQuery.data || null;

  const handleTimerExpire = useCallback(() => {
    if (activeOrderId) {
      orderQuery.refetch();
    } else if (holdRecord?.reservation) {
      saveCheckoutHold(null);
      clearReserveIdempotencyKey();
      setHoldRecord(null);
      setActionError({
        code: "RESERVATION_EXPIRED",
        message: "Your 5-minute reservation expired before order confirmation.",
      });
    }
  }, [activeOrderId, orderQuery, holdRecord]);

  const handleReserveAndCreateOrder = async () => {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setSubmitting(true);
    setActionError(null);
    setCancelNotice(null);

    try {
      let currentHold = holdRecord;

      // Step 1: Reserve inventory atomically if we don't yet have an unexpired hold for this item
      const hasValidPendingHold =
        currentHold?.reservation &&
        String(currentHold.reservation.flash_sale_id) === String(saleIdParam) &&
        String(currentHold.reservation.flash_sale_item_id) === String(itemIdParam) &&
        Date.parse(currentHold.reservation.expires_at) > Date.now();

      if (!hasValidPendingHold) {
        const reserveIdempotencyKey = getOrCreateReserveIdempotencyKey({
          saleId: saleIdParam,
          itemId: itemIdParam,
          quantity,
          generator: generateIdempotencyKey,
        });
        const reservation = await flashSalesApi.reserveFlashSaleItem(saleIdParam, itemIdParam, {
          quantity,
          idempotencyKey: reserveIdempotencyKey,
        });
        currentHold = createReservationHoldRecord({
          reservation,
          idempotencyKey: generateIdempotencyKey(),
        });
        saveCheckoutHold(currentHold);
        setHoldRecord(currentHold);
      }

      // Step 2: Create order idempotently using stored Idempotency-Key tied to this reservation
      const createdOrder = await checkoutApi.createOrder({
        reservation_id: currentHold.reservation.reservation_id,
        idempotencyKey: currentHold.idempotencyKey,
      });

      clearReserveIdempotencyKey();

      const completedHold = {
        ...currentHold,
        orderId: createdOrder.id,
      };
      saveCheckoutHold(completedHold);
      setHoldRecord(completedHold);

      // Remove purchased drop item from local bag once server commits order
      removeItem(
        makeCartItemKey({
          kind: "flash_sale",
          flash_sale_id: saleIdParam,
          flash_sale_item_id: itemIdParam,
        })
      );

      queryClient.setQueryData(["checkout", "order", createdOrder.id], createdOrder);
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });

      setSearchParams({ orderId: createdOrder.id }, { replace: true });
    } catch (err) {
      const apiErr = normalizeApiError(err);
      if (apiErr.code === "RESERVATION_EXPIRED" || apiErr.code === "RESERVATION_NOT_FOUND") {
        saveCheckoutHold(null);
        clearReserveIdempotencyKey();
        setHoldRecord(null);
      }
      if (apiErr.code === "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH") {
        clearReserveIdempotencyKey();
      }
      if (apiErr.code === "SOLD_OUT") {
        saleQuery.refetch();
      }
      setActionError(apiErr);
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  const handleCancelOrder = async () => {
    if (!order || cancelling) return;
    setCancelling(true);
    setActionError(null);
    try {
      const cancelled = await checkoutApi.cancelOrder(order.id);
      queryClient.setQueryData(["checkout", "order", order.id], cancelled);
      saveCheckoutHold(null);
      clearReserveIdempotencyKey();
      setHoldRecord(null);
      setCancelNotice("Order cancelled and reserved inventory released back to the drop pool.");
      queryClient.invalidateQueries({ queryKey: ["flash-sales"] });
    } catch (err) {
      setActionError(normalizeApiError(err));
    } finally {
      setCancelling(false);
    }
  };

  // Empty entry with neither orderId nor saleId+itemId
  if (!activeOrderId && (!saleIdParam || !itemIdParam)) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        <EmptyState
          title="No active checkout item selected"
          description="Select an eligible flash-sale item from Live Drops or your Shopping Bag to reserve stock and check out."
          action={
            <div className="flex flex-wrap justify-center gap-3">
              <Link to="/flash-sales">
                <Button variant="accent">Browse Flash Drops</Button>
              </Link>
              <Link to="/cart">
                <Button variant="secondary">View Bag</Button>
              </Link>
            </div>
          }
        />
      </main>
    );
  }

  // Loading existing order or campaign data
  if ((activeOrderId && orderQuery.isLoading) || (!activeOrderId && saleQuery.isLoading)) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
        <Skeleton className="mb-4 h-6 w-48" />
        <Skeleton className="h-64 w-full" />
      </main>
    );
  }

  // Error fetching existing order
  if (activeOrderId && orderQuery.isError) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        <AlertBanner
          tone="danger"
          title="Unable to load order"
          action={
            <Button variant="secondary" size="sm" onClick={() => orderQuery.refetch()}>
              Retry
            </Button>
          }
        >
          {getActionableErrorMessage(orderQuery.error)}
        </AlertBanner>
      </main>
    );
  }

  // Render Authoritative Order State (once created / loaded via orderId)
  if (order) {
    const withinWindow = isOrderPendingWithinWindow(order);
    const itemsList = Array.isArray(order.items) ? order.items : [];

    return (
      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-4">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
              Checkout & Order Hold
            </p>
            <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">
              Order Confirmation Pending Payment
            </h1>
          </div>
          <Badge
            tone={
              order.status === "paid"
                ? "success"
                : order.status === "pending_payment"
                  ? "warning"
                  : "danger"
            }
          >
            {order.status.replace("_", " ")}
          </Badge>
        </div>

        {order.status === "pending_payment" && order.expires_at && (
          <ReservationTimer
            expiresAt={order.expires_at}
            onExpire={handleTimerExpire}
            className="mb-6"
          />
        )}

        {cancelNotice && (
          <AlertBanner tone="info" title="Hold released" className="mb-6">
            {cancelNotice}
          </AlertBanner>
        )}

        {actionError && (
          <AlertBanner tone="danger" title="Checkout action failed" className="mb-6">
            {getActionableErrorMessage(actionError)}
          </AlertBanner>
        )}

        {order.status === "pending_payment" && !withinWindow && (
          <AlertBanner
            tone="danger"
            title="Reservation window has elapsed"
            className="mb-6"
            action={
              <Button variant="secondary" size="sm" onClick={() => orderQuery.refetch()}>
                Sync status
              </Button>
            }
          >
            The 5-minute reservation deadline passed. Any uncaptured hold is automatically released by the server.
          </AlertBanner>
        )}

        <div className="grid gap-6 md:grid-cols-12">
          <div className="space-y-6 md:col-span-7">
            <Card>
              <CardHeader>
                <h2 className="text-[15px] font-medium text-[#171717]">Reserved Line Items</h2>
              </CardHeader>
              <CardBody className="divide-y divide-[#E5E5E3]">
                {itemsList.map((line) => (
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

            <Card>
              <CardHeader>
                <h2 className="text-[15px] font-medium text-[#171717]">Account & Order Details</h2>
              </CardHeader>
              <CardBody className="space-y-2 text-[13px] text-[#525252]">
                <p>
                  <strong className="text-[#171717]">Order ID:</strong>{" "}
                  <span className="font-mono text-[12px]">{order.id}</span>
                </p>
                <p>
                  <strong className="text-[#171717]">Confirmation Email:</strong> {user?.email}
                </p>
                <p>
                  <strong className="text-[#171717]">Hold Expires:</strong>{" "}
                  {formatDateTime(order.expires_at)}
                </p>
                <p className="pt-1 text-[12px] text-[#737373]">
                  Orders settle against your verified FlashCart account (shipping address capture is not exposed by this API).
                </p>
              </CardBody>
            </Card>
          </div>

          <aside className="md:col-span-5">
            <Card className="bg-[#F8F8F7]">
              <CardHeader>
                <h2 className="text-[15px] font-semibold text-[#171717]">Payment Summary</h2>
              </CardHeader>
              <CardBody className="space-y-4">
                <div className="flex items-baseline justify-between">
                  <span className="text-[14px] text-[#525252]">Total due</span>
                  <span className="tabular-nums text-[22px] font-semibold text-[#171717]">
                    {formatCurrency(order.total_amount, order.currency)}
                  </span>
                </div>

                {withinWindow && (
                  <Button
                    variant="accent"
                    className="w-full"
                    onClick={() => navigate(`/payment/${order.id}`)}
                  >
                    <Lock className="h-4 w-4" aria-hidden="true" />
                    Proceed to Payment
                  </Button>
                )}

                {order.status === "pending_payment" && (
                  <Button
                    variant="destructive"
                    className="w-full"
                    loading={cancelling}
                    onClick={handleCancelOrder}
                  >
                    Cancel Order & Release Hold
                  </Button>
                )}

                {order.status === "paid" && (
                  <Link to={`/payment/${order.id}`}>
                    <Button variant="primary" className="w-full">
                      View Payment Confirmation
                    </Button>
                  </Link>
                )}

                {(order.status === "cancelled" || order.status === "expired") && (
                  <Link to="/flash-sales">
                    <Button variant="secondary" className="w-full">
                      Return to Flash Drops
                    </Button>
                  </Link>
                )}
              </CardBody>
            </Card>
          </aside>
        </div>
      </main>
    );
  }

  // Error or unavailable campaign item before order creation
  if (saleQuery.isError || !sale || !item) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        <AlertBanner
          tone="danger"
          title="Flash-sale item unavailable"
          action={
            <Link to="/flash-sales">
              <Button variant="secondary" size="sm">
                Browse drops
              </Button>
            </Link>
          }
        >
          {saleQuery.isError
            ? getActionableErrorMessage(saleQuery.error)
            : "The selected flash-sale item could not be found."}
        </AlertBanner>
      </main>
    );
  }

  // Stage A: Review Quantity/Price, Reserve Atomically & Create Idempotent Order
  const remaining = Math.max(0, Number(item.remaining_quantity || 0));
  const maxAllowed = Math.max(1, Math.min(Number(item.max_per_user || 1), remaining || 1));
  const itemAvailable = isFlashSaleItemAvailable(sale, item);
  const pendingHoldForThisItem =
    holdRecord?.reservation &&
    String(holdRecord.reservation.flash_sale_id) === String(saleIdParam) &&
    String(holdRecord.reservation.flash_sale_item_id) === String(itemIdParam) &&
    Date.parse(holdRecord.reservation.expires_at) > Date.now();

  return (
    <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E5E3] pb-4">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-widest text-[#737373]">
            Flash Drop Checkout
          </p>
          <h1 className="mt-1 text-[24px] font-semibold text-[#171717]">
            Confirm Quantity & Reserve Stock
          </h1>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={saleQuery.isFetching}
          onClick={() => saleQuery.refetch()}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Refresh stock
        </Button>
      </div>

      {pendingHoldForThisItem && (
        <ReservationTimer
          expiresAt={holdRecord.reservation.expires_at}
          onExpire={handleTimerExpire}
          className="mb-6"
        />
      )}

      {actionError && (
        <AlertBanner
          tone="danger"
          title="Could not complete reservation checkout"
          className="mb-6"
          action={
            actionError.code === "CONCURRENT_RESERVATION_EXISTS" ? (
              <Link to="/account/orders" className="text-[12px] font-medium underline">
                View my orders
              </Link>
            ) : null
          }
        >
          {getActionableErrorMessage(actionError)}
        </AlertBanner>
      )}

      {!itemAvailable && !pendingHoldForThisItem && (
        <AlertBanner tone="warning" title="Item cannot be reserved right now" className="mb-6">
          {remaining === 0
            ? "All allocated units are currently sold out or held in active checkouts."
            : `Campaign status is '${sale.status}'.`}
        </AlertBanner>
      )}

      <div className="grid gap-6 md:grid-cols-12">
        <Card className="md:col-span-7">
          <CardHeader>
            <div className="flex items-center justify-between">
              <span className="text-[13px] font-medium text-[#525252]">{sale.title}</span>
              <Badge tone="accent">{item.discount_percentage}% OFF</Badge>
            </div>
          </CardHeader>
          <CardBody className="space-y-5">
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wider text-[#737373]">
                {item.product_sku}
              </p>
              <h2 className="mt-1 text-[18px] font-semibold text-[#171717]">
                {item.product_name}
              </h2>
              <div className="mt-2 flex items-baseline gap-2.5">
                <span className="tabular-nums text-[20px] font-semibold text-[#171717]">
                  {formatCurrency(item.flash_price, "INR")}
                </span>
                <span className="tabular-nums text-[13px] text-[#737373] line-through">
                  {formatCurrency(item.regular_price, "INR")}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#E5E5E3] pt-4">
              <div>
                <p className="text-[13px] font-medium text-[#171717]">Quantity</p>
                <p className="text-[12px] text-[#737373]">
                  {remaining} left • Max {item.max_per_user} per account
                </p>
              </div>

              <div className="inline-flex h-10 items-center rounded-[6px] border border-[#E5E5E3] bg-white">
                <button
                  type="button"
                  aria-label="Decrease quantity"
                  disabled={Boolean(pendingHoldForThisItem) || quantity <= 1}
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="h-full w-9 text-[15px] hover:bg-[#F8F8F7] disabled:opacity-40"
                >
                  -
                </button>
                <span className="w-9 text-center tabular-nums text-[14px] font-medium">
                  {pendingHoldForThisItem ? holdRecord.reservation.quantity : quantity}
                </span>
                <button
                  type="button"
                  aria-label="Increase quantity"
                  disabled={Boolean(pendingHoldForThisItem) || quantity >= maxAllowed}
                  onClick={() => setQuantity((q) => Math.min(maxAllowed, q + 1))}
                  className="h-full w-9 text-[15px] hover:bg-[#F8F8F7] disabled:opacity-40"
                >
                  +
                </button>
              </div>
            </div>

            <div className="rounded-[6px] border border-[#E5E5E3] bg-[#F8F8F7] p-3 text-[12px] text-[#525252]">
              Inventory is locked atomically in Redis & PostgreSQL for 5 minutes once you click Reserve & Create Order.
            </div>
          </CardBody>
        </Card>

        <aside className="md:col-span-5">
          <Card className="bg-[#F8F8F7]">
            <CardHeader>
              <h2 className="text-[15px] font-semibold text-[#171717]">Order Summary</h2>
            </CardHeader>
            <CardBody className="space-y-4">
              <div className="flex justify-between text-[14px]">
                <span className="text-[#525252]">Unit flash price</span>
                <span className="tabular-nums text-[#171717]">
                  {formatCurrency(item.flash_price, "INR")}
                </span>
              </div>
              <div className="flex justify-between text-[14px]">
                <span className="text-[#525252]">Quantity</span>
                <span className="tabular-nums text-[#171717]">
                  {pendingHoldForThisItem ? holdRecord.reservation.quantity : quantity}
                </span>
              </div>
              <div className="flex items-baseline justify-between border-t border-[#E5E5E3] pt-3">
                <span className="text-[14px] font-medium text-[#171717]">Server total</span>
                <span className="tabular-nums text-[22px] font-semibold text-[#171717]">
                  {formatCurrency(
                    Number(item.flash_price) *
                      (pendingHoldForThisItem ? holdRecord.reservation.quantity : quantity),
                    "INR"
                  )}
                </span>
              </div>

              <Button
                variant="accent"
                className="w-full"
                loading={submitting}
                disabled={!itemAvailable && !pendingHoldForThisItem}
                onClick={handleReserveAndCreateOrder}
              >
                {pendingHoldForThisItem
                  ? "Retry Order Creation (Idempotent)"
                  : "Reserve & Create Order"}
              </Button>

              <Link to={`/flash-sales/${sale.id}`} className="block">
                <Button variant="secondary" className="w-full">
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  Back to Drop
                </Button>
              </Link>
            </CardBody>
          </Card>
        </aside>
      </div>
    </main>
  );
}
