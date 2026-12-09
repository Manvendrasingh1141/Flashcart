export const CART_STORAGE_KEY = "flashcart:cart:v1";

export function makeCartItemKey({ kind, product_id, flash_sale_id, flash_sale_item_id }) {
  if (kind === "flash_sale") {
    return `flash:${flash_sale_id}:${flash_sale_item_id}`;
  }
  return `catalog:${product_id}`;
}

export function clampQuantity(value, { min = 1, max = 99 } = {}) {
  const num = Number.parseInt(String(value || "1"), 10);
  if (!Number.isFinite(num) || num < min) return min;
  if (max !== null && max !== undefined && num > max) return max;
  return num;
}

export function loadPersistedCart(storage = typeof window !== "undefined" ? window.localStorage : null) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function savePersistedCart(items, storage = typeof window !== "undefined" ? window.localStorage : null) {
  if (!storage) return;
  try {
    storage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota or private-mode errors gracefully
  }
}

/**
 * Pure reducer-like helpers so cart mutations remain deterministic and testable.
 */
export function upsertCartItem(items, newItem) {
  const idx = items.findIndex((i) => i.key === newItem.key);
  if (idx === -1) {
    return [...items, newItem];
  }
  return items.map((existing, i) => {
    if (i !== idx) return existing;
    const maxCap = existing.kind === "flash_sale"
      ? Math.max(1, Math.min(Number(newItem.max_per_user || 1), Number(newItem.remaining_quantity || newItem.max_per_user || 1)))
      : 99;
    return {
      ...existing,
      ...newItem,
      quantity: clampQuantity(existing.quantity + newItem.quantity, { min: 1, max: maxCap }),
    };
  });
}

export function setCartItemQuantity(items, key, quantity) {
  if (quantity <= 0) {
    return items.filter((i) => i.key !== key);
  }
  return items.map((item) => {
    if (item.key !== key) return item;
    const maxCap = item.kind === "flash_sale"
      ? Math.max(1, Number(item.max_per_user || 1))
      : 99;
    return {
      ...item,
      quantity: clampQuantity(quantity, { min: 1, max: maxCap }),
    };
  });
}

export function computeCartSummary(items) {
  let totalCount = 0;
  let flashSaleSubtotal = 0;
  let catalogSubtotal = 0;
  let totalSubtotal = 0;

  for (const item of items) {
    const qty = Number(item.quantity) || 0;
    const unitPrice = Number(item.unit_price) || 0;
    const lineTotal = qty * unitPrice;
    totalCount += qty;
    totalSubtotal += lineTotal;
    if (item.kind === "flash_sale") {
      flashSaleSubtotal += lineTotal;
    } else {
      catalogSubtotal += lineTotal;
    }
  }

  return {
    totalCount,
    flashSaleSubtotal: Number(flashSaleSubtotal.toFixed(2)),
    catalogSubtotal: Number(catalogSubtotal.toFixed(2)),
    totalSubtotal: Number(totalSubtotal.toFixed(2)),
    currency: items[0]?.currency || "INR",
  };
}

/**
 * Deduplicate cart items into unique campaign and catalog product query targets.
 */
export function getUniqueCartQueryTargets(items = []) {
  const saleIds = [];
  const productIds = [];
  const seenSales = new Set();
  const seenProducts = new Set();

  for (const item of items) {
    if (!item) continue;
    if (item.kind === "flash_sale" && item.flash_sale_id != null) {
      const id = String(item.flash_sale_id).trim();
      if (id && !seenSales.has(id)) {
        seenSales.add(id);
        saleIds.push(id);
      }
    } else if (item.kind === "catalog" && item.product_id != null) {
      const id = String(item.product_id).trim();
      if (id && !seenProducts.has(id)) {
        seenProducts.add(id);
        productIds.push(id);
      }
    }
  }

  return { saleIds, productIds };
}

/**
 * Evaluate a cart flash-sale item against live backend flash-sale campaign data.
 */
export function evaluateFlashSaleEligibility(cartItem, liveSale, fetchError = null) {
  if (fetchError && !liveSale) {
    return {
      eligible: false,
      availabilityKnown: false,
      reason: "Unable to verify flash-sale availability right now.",
    };
  }
  if (!liveSale) {
    return {
      eligible: false,
      availabilityKnown: false,
      reason: "Campaign no longer exists or could not be loaded.",
    };
  }
  if (liveSale.status !== "active") {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: `Campaign is currently '${liveSale.status}' and cannot be checked out.`,
    };
  }
  const liveItem = (liveSale.items || []).find(
    (i) => String(i.id) === String(cartItem.flash_sale_item_id)
  );
  if (!liveItem) {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: "Item is no longer enrolled in this flash sale.",
    };
  }
  if (liveItem.status !== "active") {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: `Item status is '${liveItem.status}'.`,
    };
  }
  const remaining = Number(liveItem.remaining_quantity || 0);
  if (remaining <= 0) {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: "Sold out — no remaining allocation available.",
    };
  }
  const maxPerUser = Number(liveItem.max_per_user || 1);
  if (cartItem.quantity > maxPerUser) {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: `Quantity (${cartItem.quantity}) exceeds limit of ${maxPerUser} per user.`,
      liveItem,
    };
  }
  if (cartItem.quantity > remaining) {
    return {
      eligible: false,
      availabilityKnown: true,
      reason: `Only ${remaining} unit(s) remain in stock.`,
      liveItem,
    };
  }
  return {
    eligible: true,
    availabilityKnown: true,
    reason: null,
    liveItem,
    priceChanged: Number(liveItem.flash_price) !== Number(cartItem.unit_price),
  };
}

/**
 * Evaluate a saved catalog cart item against live product state.
 * Standard catalog items remain saved for reference because backend checkout is flash-sale only.
 */
export function evaluateCatalogItemEligibility(cartItem, liveProduct, fetchError = null) {
  if (fetchError && !liveProduct) {
    return {
      eligible: false,
      availabilityKnown: false,
      checkoutSupported: false,
      reason: "Unable to verify live catalog status right now.",
    };
  }
  if (!liveProduct) {
    return {
      eligible: false,
      availabilityKnown: false,
      checkoutSupported: false,
      reason: "Catalog item status is still loading or unavailable.",
    };
  }
  if (liveProduct.status !== "active") {
    return {
      eligible: false,
      availabilityKnown: true,
      checkoutSupported: false,
      reason: "Product is no longer active in catalog.",
      liveProduct,
    };
  }
  return {
    eligible: true,
    availabilityKnown: true,
    checkoutSupported: false,
    reason: null,
    liveProduct,
    priceChanged: Number(liveProduct.price) !== Number(cartItem.unit_price),
  };
}

/**
 * Summarize checkout button and scope states cleanly across flash-sale and catalog items.
 */
export function getCartCheckoutActionState({
  flashSaleItems = [],
  catalogItems = [],
  eligibilityByKey = {},
  isVerifying = false,
}) {
  const eligibleFlashItems = flashSaleItems.filter(
    (item) => Boolean(eligibilityByKey[item.key]?.eligible)
  );
  const eligibleFlashCount = eligibleFlashItems.reduce(
    (sum, item) => sum + (Number(item.quantity) || 0),
    0
  );
  const eligibleFlashSubtotal = Number(
    eligibleFlashItems
      .reduce((sum, item) => sum + (Number(item.unit_price) || 0) * (Number(item.quantity) || 0), 0)
      .toFixed(2)
  );

  return {
    eligibleFlashItems,
    eligibleFlashCount,
    eligibleFlashSubtotal,
    nextEligibleFlashItem: eligibleFlashItems[0] || null,
    hasFlashSaleItems: flashSaleItems.length > 0,
    hasCatalogItems: catalogItems.length > 0,
    hasEligibleFlashItems: eligibleFlashItems.length > 0,
    canCheckoutCatalog: false,
    canCheckoutFlashDrop: !isVerifying && eligibleFlashItems.length > 0,
  };
}

/**
 * Evaluate persisted checkout hold data so CartPage can surface active holds or lapsed expirations.
 */
export function evaluateCheckoutHoldDisplay(hold, nowMs = Date.now()) {
  if (!hold || typeof hold !== "object") return null;
  const order = hold.order || null;
  const reservation = hold.reservation || null;
  const context = hold.context || null;

  const status = reservation?.status || order?.status || null;
  if (status === "confirmed" || status === "paid") {
    return null;
  }

  const expiresAt = reservation?.expires_at || order?.expires_at || null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const orderId = order?.id || reservation?.order_id || null;
  const saleId = context?.saleId || reservation?.flash_sale_id || null;
  const itemId = context?.itemId || reservation?.flash_sale_item_id || null;
  const quantity = Number(context?.quantity || reservation?.quantity || 1);

  if (status === "expired" || status === "cancelled") {
    return {
      state: "expired",
      remainingSeconds: 0,
      expiresAt,
      orderId,
      saleId,
      itemId,
      quantity,
      message: "Your previous 5-minute flash-drop reservation expired and reserved stock was released.",
    };
  }

  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
    return {
      state: "expired",
      remainingSeconds: 0,
      expiresAt,
      orderId,
      saleId,
      itemId,
      quantity,
      message: "Your previous 5-minute flash-drop reservation expired and reserved stock was released.",
    };
  }

  if (Number.isFinite(expiresMs) && expiresMs > nowMs && (orderId || reservation?.id)) {
    return {
      state: "active",
      remainingSeconds: Math.max(0, Math.ceil((expiresMs - nowMs) / 1000)),
      expiresAt,
      orderId,
      saleId,
      itemId,
      quantity,
      message: "You have an active 5-minute inventory reservation awaiting payment completion.",
    };
  }

  return null;
}
