const SKU_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CURRENCY_REGEX = /^[A-Z]{3}$/;
const PRICE_REGEX = /^\d+(\.\d{1,2})?$/;

export const ADMIN_PRODUCT_STATUSES = [
  { value: "all", label: "All statuses" },
  { value: "draft", label: "Draft" },
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
];

export const ADMIN_FLASH_SALE_STATUSES = [
  { value: "all", label: "All campaigns" },
  { value: "scheduled", label: "Scheduled" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "ended", label: "Ended" },
  { value: "cancelled", label: "Cancelled" },
];

/**
 * Validate admin product form matching server/src/validators/product.validator.js.
 */
export function validateProductForm(form) {
  const errors = {};
  const sku = String(form.sku || "").trim();
  const name = String(form.name || "").trim();
  const priceStr = String(form.price ?? "").trim();
  const currency = String(form.currency || "INR").trim().toUpperCase();
  const status = String(form.status || "draft");

  if (!sku) {
    errors.sku = "SKU is required.";
  } else if (sku.length > 64 || !SKU_REGEX.test(sku)) {
    errors.sku = "SKU must start with alphanumeric and contain only letters, digits, '.', '_' or '-'.";
  }

  if (!name) {
    errors.name = "Product name is required.";
  } else if (name.length > 255) {
    errors.name = "Product name cannot exceed 255 characters.";
  }

  if (!priceStr || !PRICE_REGEX.test(priceStr) || Number(priceStr) > 9999999999.99) {
    errors.price = "Enter a valid non-negative price (max 2 decimals).";
  }

  if (!CURRENCY_REGEX.test(currency)) {
    errors.currency = "Currency must be a 3-letter ISO code (e.g., INR).";
  }

  if (!["draft", "active", "archived"].includes(status)) {
    errors.status = "Invalid product status.";
  }

  return errors;
}

/**
 * Strip unknown fields so backend rejectUnknownFields accepts create/update payloads cleanly.
 */
export function buildProductPayload(form) {
  const categoryRaw = String(form.category_id ?? "").trim();
  const descRaw = String(form.description ?? "").trim();

  return {
    category_id: categoryRaw ? Number(categoryRaw) : null,
    sku: String(form.sku || "").trim().toUpperCase(),
    name: String(form.name || "").trim(),
    description: descRaw || null,
    price: Number(Number(form.price).toFixed(2)),
    currency: String(form.currency || "INR").trim().toUpperCase(),
    status: form.status || "draft",
  };
}

/**
 * Validate create flash sale form matching flash-sale.validator.js + flash-sale.service.js.
 */
export function validateFlashSaleForm(form, nowMs = Date.now()) {
  const errors = {};
  const title = String(form.title || "").trim();
  const startMs = form.start_time ? Date.parse(form.start_time) : NaN;
  const endMs = form.end_time ? Date.parse(form.end_time) : NaN;

  if (!title) {
    errors.title = "Title is required.";
  } else if (title.length > 200) {
    errors.title = "Title cannot exceed 200 characters.";
  }

  if (!Number.isFinite(startMs)) {
    errors.start_time = "Valid start date/time is required.";
  } else if (startMs <= nowMs) {
    errors.start_time = "Start time must be in the future.";
  }

  if (!Number.isFinite(endMs)) {
    errors.end_time = "Valid end date/time is required.";
  } else if (Number.isFinite(startMs) && endMs <= startMs) {
    errors.end_time = "End time must be strictly after start time.";
  }

  return errors;
}

/**
 * Validate item enrollment against selected product regular price and integer limits.
 */
export function validateEnrollItemForm(form, regularPrice = null) {
  const errors = {};
  const productId = String(form.product_id || "").trim();
  const flashPrice = Number(form.flash_price);
  const allocated = Number(form.allocated_quantity);
  const maxPerUser = Number(form.max_per_user || 1);

  if (!/^\d+$/.test(productId)) {
    errors.product_id = "Select an active catalog product.";
  }
  if (!Number.isFinite(flashPrice) || flashPrice <= 0) {
    errors.flash_price = "Flash price must be greater than 0.";
  } else if (regularPrice !== null && flashPrice >= Number(regularPrice)) {
    errors.flash_price = `Flash price must be strictly below regular price (${regularPrice}).`;
  }
  if (!Number.isInteger(allocated) || allocated <= 0) {
    errors.allocated_quantity = "Allocated quantity must be a positive integer.";
  }
  if (!Number.isInteger(maxPerUser) || maxPerUser <= 0) {
    errors.max_per_user = "Max per user must be a positive integer.";
  } else if (Number.isInteger(allocated) && maxPerUser > allocated) {
    errors.max_per_user = "Max per user cannot exceed allocated quantity.";
  }

  return errors;
}

/**
 * Mirror exact FSM transitions allowed by server/src/services/flash-sale.service.js.
 */
export function getAllowedFlashSaleTransitions(currentStatus) {
  switch (currentStatus) {
    case "scheduled":
      return [
        { target: "active", label: "Activate Now", variant: "accent", destructive: false },
        { target: "cancelled", label: "Cancel Sale", variant: "destructive", destructive: true },
      ];
    case "active":
      return [
        { target: "paused", label: "Pause Sale", variant: "secondary", destructive: false },
        { target: "ended", label: "End Sale", variant: "destructive", destructive: true },
        { target: "cancelled", label: "Cancel Sale", variant: "destructive", destructive: true },
      ];
    case "paused":
      return [
        { target: "active", label: "Resume Sale", variant: "accent", destructive: false },
        { target: "ended", label: "End Sale", variant: "destructive", destructive: true },
        { target: "cancelled", label: "Cancel Sale", variant: "destructive", destructive: true },
      ];
    default:
      return [];
  }
}

export function toLocalDateTimeInputValue(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}
