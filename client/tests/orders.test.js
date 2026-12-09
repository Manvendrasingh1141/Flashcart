import test from "node:test";
import assert from "node:assert/strict";
import {
  canCancelCustomerOrder,
  canResumeOrderPayment,
  parseOrdersSearchParams,
} from "../src/utils/orders.js";

test("Step 55 — Customer Order History & Action Predicates", async (t) => {
  await t.test("parseOrdersSearchParams sanitizes filter status and pagination bounds", () => {
    assert.deepStrictEqual(parseOrdersSearchParams(new URLSearchParams("status=paid&page=3")), {
      status: "paid",
      page: 3,
      limit: 10,
    });
    assert.deepStrictEqual(parseOrdersSearchParams(new URLSearchParams("status=unknown&page=0")), {
      status: "all",
      page: 1,
      limit: 10,
    });
  });

  await t.test("canResumeOrderPayment and canCancelCustomerOrder follow backend rules", () => {
    const now = Date.parse("2026-12-02T10:00:00Z");
    const activePending = { status: "pending_payment", expires_at: "2026-12-02T10:04:00Z" };
    const stalePending = { status: "pending_payment", expires_at: "2026-12-02T09:59:00Z" };
    const paidOrder = { status: "paid", expires_at: "2026-12-02T10:04:00Z" };

    assert.strictEqual(canResumeOrderPayment(activePending, now), true);
    assert.strictEqual(canResumeOrderPayment(stalePending, now), false);
    assert.strictEqual(canResumeOrderPayment(paidOrder, now), false);

    assert.strictEqual(canCancelCustomerOrder(activePending), true);
    assert.strictEqual(canCancelCustomerOrder(paidOrder), false);
  });
});
