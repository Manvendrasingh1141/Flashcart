import test from "node:test";
import assert from "node:assert/strict";
import {
  derivePaymentScreenState,
  shouldPollOrderStatus,
} from "../src/utils/payment.js";

test("Step 54 — Authoritative Payment State Machine", async (t) => {
  await t.test("derivePaymentScreenState never declares paid while server status is pending_payment", () => {
    const now = Date.parse("2026-12-02T10:02:00Z");
    const pendingOrder = {
      id: "ord-1",
      status: "pending_payment",
      expires_at: "2026-12-02T10:05:00Z",
    };

    // Even when redirect callback hint sets awaitingServerConfirmation = true, must stay awaiting_confirmation!
    assert.strictEqual(
      derivePaymentScreenState({
        order: pendingOrder,
        awaitingServerConfirmation: true,
        nowMs: now,
      }),
      "awaiting_confirmation"
    );

    assert.strictEqual(
      derivePaymentScreenState({
        order: pendingOrder,
        awaitingServerConfirmation: false,
        nowMs: now,
      }),
      "ready_to_pay"
    );

    assert.strictEqual(
      derivePaymentScreenState({
        order: pendingOrder,
        awaitingServerConfirmation: false,
        nowMs: Date.parse("2026-12-02T10:06:00Z"),
      }),
      "window_elapsed"
    );
  });

  await t.test("derivePaymentScreenState maps authoritative terminal server statuses cleanly", () => {
    assert.strictEqual(derivePaymentScreenState({ order: { status: "paid" } }), "paid");
    assert.strictEqual(derivePaymentScreenState({ order: { status: "refunded" } }), "refunded");
    assert.strictEqual(derivePaymentScreenState({ order: { status: "cancelled" } }), "cancelled");
    assert.strictEqual(derivePaymentScreenState({ order: { status: "expired" } }), "expired");
  });

  await t.test("derivePaymentScreenState handles verifying_payment, authorized capture wait, failed, and pending refunds", () => {
    const basePending = { id: "ord-2", status: "pending_payment", expires_at: "2099-01-01T00:00:00Z" };
    assert.strictEqual(
      derivePaymentScreenState({ order: basePending, verifyingPayment: true }),
      "verifying_payment"
    );
    assert.strictEqual(
      derivePaymentScreenState({
        order: { ...basePending, payment_status: "processing", payment_provider_status: "authorized" },
      }),
      "authorized_pending_capture"
    );
    assert.strictEqual(
      derivePaymentScreenState({ order: { status: "expired", refund_status: "pending" } }),
      "refund_pending"
    );
    assert.strictEqual(
      derivePaymentScreenState({ order: { status: "expired", refund_status: "failed" } }),
      "refund_failed"
    );
    assert.strictEqual(
      derivePaymentScreenState({ order: { status: "cancelled", payment_status: "failed" } }),
      "failed"
    );
  });

  await t.test("shouldPollOrderStatus polls pending_payment and pending refunds, and stops on terminal states", () => {
    assert.strictEqual(shouldPollOrderStatus({ status: "pending_payment" }, false), true);
    assert.strictEqual(shouldPollOrderStatus({ status: "pending_payment" }, true), true);
    assert.strictEqual(shouldPollOrderStatus({ status: "expired", refund_status: "pending" }, false), true);
    assert.strictEqual(shouldPollOrderStatus({ status: "paid" }, true), false);
    assert.strictEqual(shouldPollOrderStatus({ status: "refunded" }, false), false);
    assert.strictEqual(shouldPollOrderStatus({ status: "cancelled" }, false), false);
  });
});
