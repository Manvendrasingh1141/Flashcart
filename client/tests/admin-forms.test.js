import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProductPayload,
  getAllowedFlashSaleTransitions,
  validateEnrollItemForm,
  validateFlashSaleForm,
  validateProductForm,
} from "../src/utils/admin.js";

test("Step 56 — Admin Validators, Payload Sanitizers & Flash-Sale FSM", async (t) => {
  await t.test("validateProductForm and buildProductPayload enforce backend product.validator.js rules", () => {
    const bad = validateProductForm({ sku: "-bad", name: "", price: "10.999", currency: "US", status: "draft" });
    assert.ok(bad.sku);
    assert.ok(bad.name);
    assert.ok(bad.price);
    assert.ok(bad.currency);

    const clean = buildProductPayload({
      id: 99,
      images: [],
      category_id: "3",
      sku: " fc-dac-01 ",
      name: " Reference DAC ",
      description: "",
      price: "4999.5",
      currency: "inr",
      status: "active",
    });

    assert.deepStrictEqual(clean, {
      category_id: 3,
      sku: "FC-DAC-01",
      name: "Reference DAC",
      description: null,
      price: 4999.5,
      currency: "INR",
      status: "active",
    });
    assert.strictEqual("id" in clean, false);
    assert.strictEqual("images" in clean, false);
  });

  await t.test("validateFlashSaleForm and validateEnrollItemForm validate timing and discount rules", () => {
    const now = Date.parse("2026-12-02T10:00:00Z");
    const saleErrs = validateFlashSaleForm(
      {
        title: "",
        start_time: "2026-12-02T09:00:00Z",
        end_time: "2026-12-02T08:00:00Z",
      },
      now
    );
    assert.ok(saleErrs.title);
    assert.ok(saleErrs.start_time);
    assert.ok(saleErrs.end_time);

    const enrollErrs = validateEnrollItemForm(
      {
        product_id: "12",
        flash_price: "1500",
        allocated_quantity: "5",
        max_per_user: "8",
      },
      1200
    );
    assert.match(enrollErrs.flash_price, /strictly below regular price/);
    assert.match(enrollErrs.max_per_user, /cannot exceed allocated quantity/);
  });

  await t.test("getAllowedFlashSaleTransitions mirrors backend FSM accurately", () => {
    assert.deepStrictEqual(
      getAllowedFlashSaleTransitions("scheduled").map((a) => a.target),
      ["active", "cancelled"]
    );
    assert.deepStrictEqual(
      getAllowedFlashSaleTransitions("active").map((a) => a.target),
      ["paused", "ended", "cancelled"]
    );
    assert.deepStrictEqual(
      getAllowedFlashSaleTransitions("paused").map((a) => a.target),
      ["active", "ended", "cancelled"]
    );
    assert.deepStrictEqual(getAllowedFlashSaleTransitions("ended"), []);
    assert.deepStrictEqual(getAllowedFlashSaleTransitions("cancelled"), []);
  });
});
