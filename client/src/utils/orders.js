export const ORDER_FILTER_STATUSES = [
  { value: "all", label: "All orders" },
  { value: "pending_payment", label: "Pending payment" },
  { value: "paid", label: "Paid" },
  { value: "cancelled", label: "Cancelled" },
  { value: "expired", label: "Expired" },
  { value: "refunded", label: "Refunded" },
];

export function parseOrdersSearchParams(searchParams) {
  const statusRaw = searchParams.get("status") || "all";
  const status = ORDER_FILTER_STATUSES.some((s) => s.value === statusRaw) ? statusRaw : "all";
  const pageRaw = Number.parseInt(searchParams.get("page") || "1", 10);
  const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;

  return { status, page, limit: 10 };
}

export function canResumeOrderPayment(order, nowMs = Date.now()) {
  if (!order || order.status !== "pending_payment") return false;
  if (!order.expires_at) return false;
  const expiresMs = Date.parse(order.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export function canCancelCustomerOrder(order) {
  return Boolean(order && order.status === "pending_payment");
}
