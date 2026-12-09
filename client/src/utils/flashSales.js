export const PUBLIC_FLASH_SALE_STATUSES = [
  { value: "active", label: "Live now" },
  { value: "scheduled", label: "Upcoming" },
  { value: "paused", label: "Paused" },
  { value: "ended", label: "Ended" },
];

export const FLASH_SALE_STATUS_META = {
  active: { tone: "accent", label: "Live Drop" },
  scheduled: { tone: "warning", label: "Scheduled" },
  paused: { tone: "neutral", label: "Paused" },
  ended: { tone: "neutral", label: "Ended" },
  cancelled: { tone: "danger", label: "Cancelled" },
};

/**
 * Derive countdown target exclusively from authoritative backend sale status.
 * Never claims a scheduled sale is active based on client time alone.
 */
export function getFlashSaleCountdownMeta(sale) {
  if (!sale) return { targetIso: null, label: null };
  if (sale.status === "active" && sale.end_time) {
    return { targetIso: sale.end_time, label: "Ends in" };
  }
  if (sale.status === "scheduled" && sale.start_time) {
    return { targetIso: sale.start_time, label: "Starts in" };
  }
  return { targetIso: null, label: null };
}

/**
 * Determine whether an enrolled flash-sale item can be reserved according to backend state.
 */
export function isFlashSaleItemAvailable(sale, item) {
  if (!sale || !item) return false;
  return (
    sale.status === "active" &&
    item.status === "active" &&
    Number(item.remaining_quantity) > 0
  );
}
