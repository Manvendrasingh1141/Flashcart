import { Clock, AlertTriangle } from "lucide-react";
import { useCountdown } from "../../hooks/useCountdown.js";

/**
 * Prominent 5-minute reservation/payment hold countdown driven strictly by backend expires_at.
 */
export function ReservationTimer({ expiresAt, onExpire, className = "" }) {
  const { remainingMs, formatted, isExpired, isActive } = useCountdown(expiresAt, {
    enabled: Boolean(expiresAt),
    onExpire,
  });

  if (!isActive) return null;

  const isUrgent = !isExpired && remainingMs <= 60_000;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex items-center justify-between gap-3 rounded-[8px] border px-4 py-3 ${
        isExpired
          ? "border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]"
          : isUrgent
            ? "border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]"
            : "border-[#E5E5E3] bg-[#F8F8F7] text-[#171717]"
      } ${className}`}
    >
      <div className="flex items-center gap-2 text-[13px] font-medium">
        {isExpired ? (
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        ) : (
          <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <span>
          {isExpired
            ? "Reservation window expired"
            : isUrgent
              ? "Hold expiring soon — complete payment"
              : "Inventory held for checkout"}
        </span>
      </div>
      <span className="tabular-nums text-[16px] font-semibold">
        {isExpired ? "00:00" : formatted}
      </span>
    </div>
  );
}
