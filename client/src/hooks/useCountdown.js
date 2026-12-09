import { useEffect, useState } from "react";
import { formatCountdown } from "../utils/format.js";

/**
 * Drift-resistant client countdown computed from wall-clock difference to targetIso.
 */
export function useCountdown(targetIso, { enabled = true, onExpire } = {}) {
  const targetMs = targetIso ? Date.parse(targetIso) : NaN;
  const isValid = Boolean(enabled) && Number.isFinite(targetMs);

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isValid) return undefined;
    setNowMs(Date.now());

    const timer = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= targetMs) {
        clearInterval(timer);
        if (onExpire) onExpire();
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [isValid, targetMs, onExpire]);

  if (!isValid) {
    return { remainingMs: 0, formatted: "00:00", isExpired: false, isActive: false };
  }

  const remainingMs = Math.max(0, targetMs - nowMs);
  return {
    remainingMs,
    formatted: formatCountdown(remainingMs),
    isExpired: remainingMs <= 0,
    isActive: true,
  };
}
