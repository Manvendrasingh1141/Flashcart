import { Clock } from "lucide-react";
import { useCountdown } from "../../hooks/useCountdown.js";

/**
 * Tabular-nums countdown badge driven by authoritative backend campaign timestamps.
 */
export function FlashSaleCountdown({ targetIso, label, onExpire, className = "" }) {
  const { isActive, isExpired, formatted } = useCountdown(targetIso, {
    enabled: Boolean(targetIso),
    onExpire,
  });

  if (!isActive) return null;

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-[4px] border border-[#E5E5E3] bg-[#F8F8F7] px-2.5 py-1 text-[12px] font-medium text-[#171717] ${className}`}
    >
      <Clock className="h-3.5 w-3.5 text-[#525252]" aria-hidden="true" />
      <span className="text-[#525252]">{isExpired ? "Window elapsed" : label}</span>
      {!isExpired && <span className="tabular-nums font-semibold">{formatted}</span>}
    </span>
  );
}
