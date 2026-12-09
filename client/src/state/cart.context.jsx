import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  clampQuantity,
  computeCartSummary,
  loadPersistedCart,
  makeCartItemKey,
  savePersistedCart,
  setCartItemQuantity,
  upsertCartItem,
} from "../utils/cart.js";
import { getPrimaryProductImage } from "../utils/products.js";

const CartContext = createContext(null);

export function CartProvider({ children }) {
  const [items, setItems] = useState(() => loadPersistedCart());

  useEffect(() => {
    savePersistedCart(items);
  }, [items]);

  const addCatalogItem = useCallback((product, quantity = 1) => {
    if (!product?.id) return;
    const primary = getPrimaryProductImage(product);
    const key = makeCartItemKey({ kind: "catalog", product_id: product.id });
    setItems((prev) =>
      upsertCartItem(prev, {
        kind: "catalog",
        key,
        product_id: String(product.id),
        sku: product.sku,
        name: product.name,
        unit_price: Number(product.price),
        currency: product.currency || "INR",
        image_url: primary?.image_url || null,
        quantity: clampQuantity(quantity, { min: 1, max: 99 }),
      })
    );
  }, []);

  const addFlashSaleItem = useCallback((sale, item, quantity = 1) => {
    if (!sale?.id || !item?.id) return;
    const maxCap = Math.max(
      1,
      Math.min(Number(item.max_per_user || 1), Number(item.remaining_quantity || item.max_per_user || 1))
    );
    const key = makeCartItemKey({
      kind: "flash_sale",
      flash_sale_id: sale.id,
      flash_sale_item_id: item.id,
    });
    setItems((prev) =>
      upsertCartItem(prev, {
        kind: "flash_sale",
        key,
        flash_sale_id: String(sale.id),
        flash_sale_item_id: String(item.id),
        sale_title: sale.title,
        product_id: String(item.product_id),
        sku: item.product_sku,
        name: item.product_name,
        unit_price: Number(item.flash_price),
        regular_price: Number(item.regular_price),
        currency: "INR",
        max_per_user: Number(item.max_per_user || 1),
        remaining_quantity: Number(item.remaining_quantity || 0),
        quantity: clampQuantity(quantity, { min: 1, max: maxCap }),
      })
    );
  }, []);

  const updateQuantity = useCallback((key, quantity) => {
    setItems((prev) => setCartItemQuantity(prev, key, quantity));
  }, []);

  const removeItem = useCallback((key) => {
    setItems((prev) => prev.filter((item) => item.key !== key));
  }, []);

  const syncItemFromServer = useCallback((key, patch) => {
    setItems((prev) =>
      prev.map((item) => (item.key === key ? { ...item, ...patch } : item))
    );
  }, []);

  const clearCart = useCallback(() => {
    setItems([]);
  }, []);

  const summary = useMemo(() => computeCartSummary(items), [items]);

  const value = useMemo(
    () => ({
      items,
      ...summary,
      addCatalogItem,
      addFlashSaleItem,
      updateQuantity,
      removeItem,
      syncItemFromServer,
      clearCart,
    }),
    [
      items,
      summary,
      addCatalogItem,
      addFlashSaleItem,
      updateQuantity,
      removeItem,
      syncItemFromServer,
      clearCart,
    ]
  );

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error("useCart must be used inside a CartProvider");
  }
  return ctx;
}
