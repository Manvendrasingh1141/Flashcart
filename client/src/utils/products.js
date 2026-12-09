export const PRODUCT_SORT_OPTIONS = [
  { value: "newest", label: "Newest arrivals" },
  { value: "oldest", label: "Oldest first" },
  { value: "price_low", label: "Price: Low to High" },
  { value: "price_high", label: "Price: High to Low" },
  { value: "name_asc", label: "Name: A to Z" },
  { value: "name_desc", label: "Name: Z to A" },
];

const PRICE_REGEX = /^\d+(\.\d{1,2})?$/;

/**
 * Select the primary product image URL, falling back to first image or null.
 */
export function getPrimaryProductImage(product) {
  const images = Array.isArray(product?.images) ? product.images : [];
  if (images.length === 0) return null;
  const primary = images.find((img) => img?.is_primary) || images[0];
  return primary?.image_url ? primary : null;
}

/**
 * Validate min/max price filter strings matching backend product.validator.js rules.
 */
export function validatePriceRange(minPrice, maxPrice) {
  const min = String(minPrice ?? "").trim();
  const max = String(maxPrice ?? "").trim();

  if (min && !PRICE_REGEX.test(min)) {
    return "Minimum price must be a non-negative number (up to 2 decimals).";
  }
  if (max && !PRICE_REGEX.test(max)) {
    return "Maximum price must be a non-negative number (up to 2 decimals).";
  }
  if (min && max && Number(min) > Number(max)) {
    return "Minimum price cannot exceed maximum price.";
  }
  return null;
}

/**
 * Parse URLSearchParams into clean backend-compatible product filter parameters.
 */
export function parseProductSearchParams(searchParams) {
  const pageRaw = Number.parseInt(searchParams.get("page") || "1", 10);
  const sortRaw = searchParams.get("sortBy") || "newest";
  const validSort = PRODUCT_SORT_OPTIONS.some((o) => o.value === sortRaw) ? sortRaw : "newest";

  return {
    search: (searchParams.get("search") || "").slice(0, 100),
    categoryId: searchParams.get("categoryId") || "",
    minPrice: searchParams.get("minPrice") || "",
    maxPrice: searchParams.get("maxPrice") || "",
    sortBy: validSort,
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    limit: 12,
  };
}
