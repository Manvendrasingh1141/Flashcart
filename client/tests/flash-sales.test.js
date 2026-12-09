import test from "node:test";
import assert from "node:assert/strict";
import {
  getFlashSaleCountdownMeta,
  isFlashSaleItemAvailable,
} from "../src/utils/flashSales.js";

test("Step 51 — Authoritative Flash-Sale State Helpers", async (t) => {
  await t.test("getFlashSaleCountdownMeta derives target strictly from server status", () => {
    const start = "2026-12-02T10:00:00Z";
    const end = "2026-12-02T12:00:00Z";

    assert.deepStrictEqual(
      getFlashSaleCountdownMeta({ status: "active", start_time: start, end_time: end }),
      { targetIso: end, label: "Ends in" }
    );
    assert.deepStrictEqual(
      getFlashSaleCountdownMeta({ status: "scheduled", start_time: start, end_time: end }),
      { targetIso: start, label: "Starts in" }
    );
    assert.deepStrictEqual(
      getFlashSaleCountdownMeta({ status: "paused", start_time: start, end_time: end }),
      { targetIso: null, label: null }
    );
    assert.deepStrictEqual(
      getFlashSaleCountdownMeta({ status: "ended", start_time: start, end_time: end }),
      { targetIso: null, label: null }
    );
  });

  await t.test("isFlashSaleItemAvailable rejects scheduled, paused, sold-out, or inactive items", () => {
    assert.strictEqual(
      isFlashSaleItemAvailable(
        { status: "active" },
        { status: "active", remaining_quantity: 4 }
      ),
      true
    );
    assert.strictEqual(
      isFlashSaleItemAvailable(
        { status: "scheduled" },
        { status: "active", remaining_quantity: 4 }
      ),
      false
    );
    assert.strictEqual(
      isFlashSaleItemAvailable(
        { status: "active" },
        { status: "active", remaining_quantity: 0 }
      ),
      false
    );
    assert.strictEqual(
      isFlashSaleItemAvailable(
        { status: "active" },
        { status: "paused", remaining_quantity: 4 }
      ),
      false
    );
  });
});
