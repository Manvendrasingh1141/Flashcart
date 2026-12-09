import test from "node:test";
import assert from "node:assert/strict";
import {
  getPrimaryProductImage,
  parseProductSearchParams,
  validatePriceRange,
} from "../src/utils/products.js";

test("Step 50 — Product Query & Image Helpers", async (t) => {
  await t.test("getPrimaryProductImage picks is_primary first, falls back to first image or null", () => {
    assert.strictEqual(getPrimaryProductImage({ images: [] }), null);
    assert.strictEqual(
      getPrimaryProductImage({
        images: [
          { image_url: "https://cdn.example.com/a.jpg", is_primary: false },
          { image_url: "https://cdn.example.com/b.jpg", is_primary: true },
        ],
      })?.image_url,
      "https://cdn.example.com/b.jpg"
    );
    assert.strictEqual(
      getPrimaryProductImage({
        images: [{ image_url: "https://cdn.example.com/only.jpg", is_primary: false }],
      })?.image_url,
      "https://cdn.example.com/only.jpg"
    );
  });

  await t.test("validatePriceRange enforces numeric bounds matching backend product.validator.js", () => {
    assert.strictEqual(validatePriceRange("100", "500.50"), null);
    assert.strictEqual(validatePriceRange("", "999"), null);
    assert.match(validatePriceRange("-10", "100"), /non-negative/);
    assert.match(validatePriceRange("10.123", "100"), /up to 2 decimals/);
    assert.match(validatePriceRange("500", "250"), /cannot exceed maximum price/);
  });

  await t.test("parseProductSearchParams normalizes URL parameters safely", () => {
    const params = new URLSearchParams("search=headset&categoryId=3&sortBy=price_low&page=2");
    const parsed = parseProductSearchParams(params);
    assert.deepStrictEqual(parsed, {
      search: "headset",
      categoryId: "3",
      minPrice: "",
      maxPrice: "",
      sortBy: "price_low",
      page: 2,
      limit: 12,
    });

    const invalid = parseProductSearchParams(new URLSearchParams("sortBy=bogus&page=-5"));
    assert.strictEqual(invalid.sortBy, "newest");
    assert.strictEqual(invalid.page, 1);
  });
});
