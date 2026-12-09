export const CHECKOUT_HOLD_STORAGE_KEY = "flashcart:checkout-hold:v1";
export const CHECKOUT_RESERVE_KEY_STORAGE_KEY = "flashcart:checkout-reserve-key:v1";

export function loadCheckoutHold(storage = typeof window !== "undefined" ? window.sessionStorage : null) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CHECKOUT_HOLD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveCheckoutHold(hold, storage = typeof window !== "undefined" ? window.sessionStorage : null) {
  if (!storage) return;
  try {
    if (!hold) {
      storage.removeItem(CHECKOUT_HOLD_STORAGE_KEY);
    } else {
      storage.setItem(CHECKOUT_HOLD_STORAGE_KEY, JSON.stringify(hold));
    }
  } catch {
    // Ignore storage unavailability
  }
}

/**
 * Determine whether an order can still proceed to payment based on backend state and expires_at.
 */
export function isOrderPendingWithinWindow(order, nowMs = Date.now()) {
  if (!order || order.status !== "pending_payment") return false;
  if (!order.expires_at) return false;
  const expiresMs = Date.parse(order.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

/**
 * Persist and reuse the same Idempotency-Key across retries of the exact same
 * (saleId, itemId, quantity) reservation purchase attempt.
 */
export function getOrCreateReserveIdempotencyKey({
  saleId,
  itemId,
  quantity = 1,
  generator,
  storage = typeof window !== "undefined" ? window.sessionStorage : null,
}) {
  const targetSaleId = String(saleId || "");
  const targetItemId = String(itemId || "");
  const targetQty = Number(quantity || 1);

  if (storage) {
    try {
      const raw = storage.getItem(CHECKOUT_RESERVE_KEY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          String(parsed.saleId) === targetSaleId &&
          String(parsed.itemId) === targetItemId &&
          Number(parsed.quantity) === targetQty &&
          typeof parsed.idempotencyKey === "string" &&
          parsed.idempotencyKey.trim().length >= 8
        ) {
          return parsed.idempotencyKey.trim();
        }
      }
    } catch {
      // Ignore storage read/parse failures
    }
  }

  const nextKey = generator();
  if (storage) {
    try {
      storage.setItem(
        CHECKOUT_RESERVE_KEY_STORAGE_KEY,
        JSON.stringify({
          saleId: targetSaleId,
          itemId: targetItemId,
          quantity: targetQty,
          idempotencyKey: nextKey,
        })
      );
    } catch {
      // Ignore storage unavailability
    }
  }
  return nextKey;
}

export function clearReserveIdempotencyKey(
  storage = typeof window !== "undefined" ? window.sessionStorage : null
) {
  if (!storage) return;
  try {
    storage.removeItem(CHECKOUT_RESERVE_KEY_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

/**
 * Build consistent reservation + idempotency pair so retries replay the exact Idempotency-Key.
 */
export function createReservationHoldRecord({ reservation, idempotencyKey }) {
  return {
    reservation,
    idempotencyKey,
    orderId: null,
    createdAt: new Date().toISOString(),
  };
}
