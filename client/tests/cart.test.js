import test from "node:test";
import assert from "node:assert/strict";
import {
  CART_STORAGE_KEY,
  computeCartSummary,
  evaluateCatalogItemEligibility,
  evaluateCheckoutHoldDisplay,
  evaluateFlashSaleEligibility,
  getCartCheckoutActionState,
  getUniqueCartQueryTargets,
  loadPersistedCart,
  makeCartItemKey,
  savePersistedCart,
  setCartItemQuantity,
  upsertCartItem,
} from "../src/utils/cart.js";

test("Step 52 — Shopping Cart State, Persistence & Eligibility", async (t) => {
  await t.test("add, clamp max_per_user, update quantity, remove, and summarize totals", () => {
    let cart = [];
    const flashKey = makeCartItemKey({
      kind: "flash_sale",
      flash_sale_id: "10",
      flash_sale_item_id: "55",
    });

    cart = upsertCartItem(cart, {
      kind: "flash_sale",
      key: flashKey,
      flash_sale_id: "10",
      flash_sale_item_id: "55",
      name: "Flash Headphones",
      unit_price: 4999,
      currency: "INR",
      max_per_user: 2,
      remaining_quantity: 5,
      quantity: 1,
    });
    // Adding 3 more should clamp cleanly to max_per_user = 2
    cart = upsertCartItem(cart, {
      kind: "flash_sale",
      key: flashKey,
      flash_sale_id: "10",
      flash_sale_item_id: "55",
      name: "Flash Headphones",
      unit_price: 4999,
      currency: "INR",
      max_per_user: 2,
      remaining_quantity: 5,
      quantity: 3,
    });
    assert.strictEqual(cart[0].quantity, 2);

    const catKey = makeCartItemKey({ kind: "catalog", product_id: "9" });
    cart = upsertCartItem(cart, {
      kind: "catalog",
      key: catKey,
      product_id: "9",
      name: "Studio Cable",
      unit_price: 500,
      currency: "INR",
      quantity: 2,
    });

    const summary = computeCartSummary(cart);
    assert.strictEqual(summary.totalCount, 4);
    assert.strictEqual(summary.flashSaleSubtotal, 9998);
    assert.strictEqual(summary.catalogSubtotal, 1000);
    assert.strictEqual(summary.totalSubtotal, 10998);

    cart = setCartItemQuantity(cart, catKey, 0);
    assert.strictEqual(cart.length, 1);
  });

  await t.test("savePersistedCart and loadPersistedCart round-trip safely", () => {
    const store = new Map();
    const mockStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    };
    const items = [{ key: "catalog:1", name: "Test", quantity: 1, unit_price: 100 }];
    savePersistedCart(items, mockStorage);
    assert.ok(store.has(CART_STORAGE_KEY));
    assert.deepStrictEqual(loadPersistedCart(mockStorage), items);
  });

  await t.test("evaluateFlashSaleEligibility catches paused sales, sold-out items, limit breaches, and price updates", () => {
    const cartItem = {
      flash_sale_item_id: "55",
      unit_price: 4999,
      quantity: 2,
    };

    const paused = evaluateFlashSaleEligibility(cartItem, { status: "paused", items: [] });
    assert.strictEqual(paused.eligible, false);
    assert.match(paused.reason, /paused/);

    const soldOut = evaluateFlashSaleEligibility(cartItem, {
      status: "active",
      items: [{ id: "55", status: "active", remaining_quantity: 0, max_per_user: 2, flash_price: 4999 }],
    });
    assert.strictEqual(soldOut.eligible, false);
    assert.match(soldOut.reason, /Sold out/);

    const exceedsRemaining = evaluateFlashSaleEligibility(cartItem, {
      status: "active",
      items: [{ id: "55", status: "active", remaining_quantity: 1, max_per_user: 2, flash_price: 4999 }],
    });
    assert.strictEqual(exceedsRemaining.eligible, false);
    assert.match(exceedsRemaining.reason, /Only 1 unit/);

    const priceChanged = evaluateFlashSaleEligibility(cartItem, {
      status: "active",
      items: [{ id: "55", status: "active", remaining_quantity: 4, max_per_user: 2, flash_price: 4499 }],
    });
    assert.strictEqual(priceChanged.eligible, true);
    assert.strictEqual(priceChanged.priceChanged, true);
  });
});

test("Step 71 — Cart Query Deduplication, Checkout Scope, Errors & Hold Expiry", async (t) => {
  await t.test("getUniqueCartQueryTargets deduplicates campaign and catalog IDs cleanly", () => {
    const empty = getUniqueCartQueryTargets([]);
    assert.deepStrictEqual(empty, { saleIds: [], productIds: [] });

    const targets = getUniqueCartQueryTargets([
      { kind: "flash_sale", flash_sale_id: 10, flash_sale_item_id: "1" },
      { kind: "flash_sale", flash_sale_id: "10", flash_sale_item_id: "2" },
      { kind: "flash_sale", flash_sale_id: "11", flash_sale_item_id: "3" },
      { kind: "catalog", product_id: "7" },
      { kind: "catalog", product_id: 7 },
    ]);
    assert.deepStrictEqual(targets, {
      saleIds: ["10", "11"],
      productIds: ["7"],
    });
  });

  await t.test("evaluateCatalogItemEligibility separates active reference items from checkout", () => {
    const active = evaluateCatalogItemEligibility(
      { product_id: "9", unit_price: 500 },
      { id: "9", status: "active", price: 550 }
    );
    assert.strictEqual(active.eligible, true);
    assert.strictEqual(active.checkoutSupported, false);
    assert.strictEqual(active.priceChanged, true);

    const archived = evaluateCatalogItemEligibility(
      { product_id: "9", unit_price: 500 },
      { id: "9", status: "archived", price: 500 }
    );
    assert.strictEqual(archived.eligible, false);
    assert.strictEqual(archived.checkoutSupported, false);
    assert.match(archived.reason, /no longer active/);

    const errState = evaluateCatalogItemEligibility(
      { product_id: "9", unit_price: 500 },
      null,
      new Error("Network timeout")
    );
    assert.strictEqual(errState.eligible, false);
    assert.strictEqual(errState.availabilityKnown, false);
  });

  await t.test("evaluateFlashSaleEligibility handles API error responses safely", () => {
    const errRes = evaluateFlashSaleEligibility(
      { flash_sale_item_id: "55", quantity: 1, unit_price: 4999 },
      null,
      new Error("Service unavailable")
    );
    assert.strictEqual(errRes.eligible, false);
    assert.strictEqual(errRes.availabilityKnown, false);
    assert.match(errRes.reason, /Unable to verify/);
  });

  await t.test("getCartCheckoutActionState enforces flash-drop only checkout states", () => {
    const catalogOnly = getCartCheckoutActionState({
      flashSaleItems: [],
      catalogItems: [{ key: "catalog:9", unit_price: 500, quantity: 2 }],
      eligibilityByKey: {
        "catalog:9": { eligible: true, checkoutSupported: false },
      },
      isVerifying: false,
    });
    assert.strictEqual(catalogOnly.canCheckoutCatalog, false);
    assert.strictEqual(catalogOnly.canCheckoutFlashDrop, false);
    assert.strictEqual(catalogOnly.hasCatalogItems, true);

    const mixedEligible = getCartCheckoutActionState({
      flashSaleItems: [
        { key: "flash:10:55", flash_sale_id: "10", flash_sale_item_id: "55", unit_price: 1000, quantity: 1 },
        { key: "flash:10:56", flash_sale_id: "10", flash_sale_item_id: "56", unit_price: 2000, quantity: 1 },
      ],
      catalogItems: [{ key: "catalog:9", unit_price: 500, quantity: 2 }],
      eligibilityByKey: {
        "flash:10:55": { eligible: false, reason: "Sold out" },
        "flash:10:56": { eligible: true, reason: null },
        "catalog:9": { eligible: true, checkoutSupported: false },
      },
      isVerifying: false,
    });
    assert.strictEqual(mixedEligible.canCheckoutCatalog, false);
    assert.strictEqual(mixedEligible.canCheckoutFlashDrop, true);
    assert.strictEqual(mixedEligible.eligibleFlashCount, 1);
    assert.strictEqual(mixedEligible.eligibleFlashSubtotal, 2000);
    assert.strictEqual(mixedEligible.nextEligibleFlashItem?.key, "flash:10:56");

    const verifyingState = getCartCheckoutActionState({
      flashSaleItems: [
        { key: "flash:10:56", flash_sale_id: "10", flash_sale_item_id: "56", unit_price: 2000, quantity: 1 },
      ],
      catalogItems: [],
      eligibilityByKey: { "flash:10:56": { eligible: true } },
      isVerifying: true,
    });
    assert.strictEqual(verifyingState.canCheckoutFlashDrop, false);
  });

  await t.test("evaluateCheckoutHoldDisplay reports active holds, expired holds, and clears confirmed holds", () => {
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

    const active = evaluateCheckoutHoldDisplay(
      {
        order: { id: "ord-1", status: "pending_payment", expires_at: "2026-12-01T12:03:00.000Z" },
        reservation: { id: "res-1", status: "active", expires_at: "2026-12-01T12:03:00.000Z" },
        context: { saleId: "10", itemId: "55", quantity: 1 },
      },
      nowMs
    );
    assert.strictEqual(active.state, "active");
    assert.strictEqual(active.remainingSeconds, 180);
    assert.strictEqual(active.orderId, "ord-1");

    const expiredByClock = evaluateCheckoutHoldDisplay(
      {
        order: { id: "ord-1", status: "pending_payment", expires_at: "2026-12-01T11:59:59.000Z" },
        reservation: { id: "res-1", status: "active", expires_at: "2026-12-01T11:59:59.000Z" },
        context: { saleId: "10", itemId: "55", quantity: 1 },
      },
      nowMs
    );
    assert.strictEqual(expiredByClock.state, "expired");
    assert.strictEqual(expiredByClock.saleId, "10");

    const confirmed = evaluateCheckoutHoldDisplay(
      {
        order: { id: "ord-1", status: "paid", expires_at: "2026-12-01T12:03:00.000Z" },
        reservation: { id: "res-1", status: "confirmed", expires_at: "2026-12-01T12:03:00.000Z" },
      },
      nowMs
    );
    assert.strictEqual(confirmed, null);
  });
});
