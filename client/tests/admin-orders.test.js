import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizePaidRevenueRows,
  sumStatusCounts,
} from "../src/utils/adminOverview.js";

test("Step 57 — Admin Overview Metric Normalization", async (t) => {
  await t.test("sumStatusCounts totals integer counts safely", () => {
    assert.strictEqual(sumStatusCounts({ active: 4, draft: 2, archived: 1 }), 7);
    assert.strictEqual(sumStatusCounts({}), 0);
    assert.strictEqual(sumStatusCounts(undefined), 0);
  });

  await t.test("normalizePaidRevenueRows returns clean fallback when 0 paid orders exist", () => {
    assert.deepStrictEqual(normalizePaidRevenueRows([]), [
      { currency: "INR", gross_revenue: "0.00", paid_count: 0 },
    ]);

    const real = [{ currency: "INR", gross_revenue: "14998.00", paid_count: 2 }];
    assert.deepStrictEqual(normalizePaidRevenueRows(real), real);
  });
});
