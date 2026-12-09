import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { validateEnv } from "../../src/configs/env.js";
import {
  RazorpayPaymentGatewayAdapter,
  getPaymentGatewayAdapter,
  toCurrencySubunits,
} from "../../src/adapters/payment-gateway.adapter.js";

const baseEnv = {
  NODE_ENV: "development",
  PORT: "3001",
  REDIS_URL: "redis://127.0.0.1:6379",
  POSTGRES_URL: "postgresql://flashcart:pw@127.0.0.1:5432/flashcart_test",
  JWT_SECRET: "test_jwt_secret_minimum_32_chars_ok",
};

test("Step 70 Unit — Razorpay Test Mode Config, Subunits, Signatures & API Error Handling", async (t) => {
  await t.test("Env validation enforces Test Mode only and rejects live Razorpay credentials/modes", () => {
    assert.throws(
      () => validateEnv({ ...baseEnv, RAZORPAY_MODE: "live" }),
      /Live Mode is strictly disabled/
    );
    assert.throws(
      () => validateEnv({ ...baseEnv, PAYMENT_PROVIDER: "stripe" }),
      /Invalid PAYMENT_PROVIDER/
    );
    assert.throws(
      () => validateEnv({ ...baseEnv, RAZORPAY_KEY_ID: "rzp_live_12345" }),
      /Live Razorpay keys/
    );
    assert.throws(
      () =>
        validateEnv({
          ...baseEnv,
          PAYMENT_PROVIDER: "razorpay",
          RAZORPAY_KEY_ID: "rzp_test_abc",
        }),
      /RAZORPAY_KEY_SECRET is required/
    );

    const validRzp = validateEnv({
      ...baseEnv,
      PAYMENT_PROVIDER: "razorpay",
      RAZORPAY_MODE: "test",
      RAZORPAY_KEY_ID: "rzp_test_unit_key",
      RAZORPAY_KEY_SECRET: "rzp_unit_secret",
      RAZORPAY_WEBHOOK_SECRET: "rzp_unit_webhook_secret",
    });
    assert.strictEqual(validRzp.PAYMENT_PROVIDER, "razorpay");
    assert.strictEqual(validRzp.RAZORPAY_MODE, "test");

    const adapter = getPaymentGatewayAdapter(validRzp);
    assert.strictEqual(adapter.provider, "razorpay");
    assert.strictEqual(adapter.mode, "test");
  });

  await t.test("toCurrencySubunits performs floating-point-safe INR->paise conversion and rejects invalid inputs", () => {
    assert.strictEqual(toCurrencySubunits("19.99", "INR"), 1999);
    assert.strictEqual(toCurrencySubunits(19.99, "inr"), 1999);
    assert.strictEqual(toCurrencySubunits("499.00", "INR"), 49900);
    assert.strictEqual(toCurrencySubunits("100.5", "INR"), 10050);
    assert.strictEqual(toCurrencySubunits("0.01", "INR"), 1);

    assert.throws(() => toCurrencySubunits("0.00", "INR"), /INVALID_AMOUNT|greater than zero/);
    assert.throws(() => toCurrencySubunits("-5.00", "INR"), /INVALID_AMOUNT|Invalid monetary/);
    assert.throws(() => toCurrencySubunits("12.345", "INR"), /2 decimal places/);
    assert.throws(() => toCurrencySubunits("100.00", "USD"), /Unsupported currency/);
  });

  await t.test("Checkout HMAC signature succeeds cleanly and rejects tampering", () => {
    const adapter = new RazorpayPaymentGatewayAdapter({
      mode: "test",
      keyId: "rzp_test_sig",
      keySecret: "test_secret_abc",
      webhookSecret: "test_whsec_xyz",
    });

    const rzpOrderId = "order_test_001";
    const rzpPaymentId = "pay_test_001";
    const validSig = crypto
      .createHmac("sha256", "test_secret_abc")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    assert.strictEqual(
      adapter.verifyCheckoutSignature({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
        razorpaySignature: validSig,
      }),
      true
    );

    assert.strictEqual(
      adapter.verifyCheckoutSignature({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: "pay_tampered",
        razorpaySignature: validSig,
      }),
      false
    );

    assert.strictEqual(
      adapter.verifyCheckoutSignature({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
        razorpaySignature: "0000",
      }),
      false
    );
  });

  await t.test("Webhook verification enforces separate WEBHOOK_SECRET and rejects modified raw wire bytes", () => {
    const adapter = new RazorpayPaymentGatewayAdapter({
      mode: "test",
      keyId: "rzp_test_wh",
      keySecret: "key_secret_only",
      webhookSecret: "distinct_webhook_secret",
    });

    const rawWire = Buffer.from(
      JSON.stringify(
        {
          event: "payment.captured",
          created_at: 1796200000,
          payload: {
            payment: {
              entity: { id: "pay_wh_1", order_id: "order_wh_1", amount: 49900, currency: "INR", status: "captured" },
            },
          },
        },
        null,
        2
      )
    );

    const validWhSig = crypto
      .createHmac("sha256", "distinct_webhook_secret")
      .update(rawWire)
      .digest("hex");

    const parsed = adapter.constructWebhookEvent(rawWire, validWhSig, { eventId: "evt_rzp_1" });
    assert.strictEqual(parsed.provider, "razorpay");
    assert.strictEqual(parsed.type, "payment.captured");
    assert.strictEqual(parsed.data.provider_order_id, "order_wh_1");
    assert.strictEqual(parsed.data.amount_subunits, 49900);

    // Signature created with keySecret instead of webhookSecret MUST fail
    const keySecretSig = crypto.createHmac("sha256", "key_secret_only").update(rawWire).digest("hex");
    assert.throws(
      () => adapter.constructWebhookEvent(rawWire, keySecretSig),
      /INVALID_WEBHOOK_SIGNATURE/
    );

    // Modified whitespace/bytes MUST fail raw signature check even for identical JSON content
    const alteredWire = Buffer.from(JSON.stringify(JSON.parse(rawWire.toString("utf8"))));
    assert.throws(
      () => adapter.constructWebhookEvent(alteredWire, validWhSig),
      /INVALID_WEBHOOK_SIGNATURE/
    );
  });

  await t.test("Adapter maps Razorpay provider timeouts and non-2xx errors safely without silent success", async () => {
    const timeoutAdapter = new RazorpayPaymentGatewayAdapter({
      mode: "test",
      keyId: "rzp_test_tmo",
      keySecret: "sec_tmo",
      fetchImpl: async () => {
        const err = new Error("Request timed out");
        err.name = "TimeoutError";
        throw err;
      },
    });

    await assert.rejects(
      () =>
        timeoutAdapter.createPaymentIntent({
          amount: "299.00",
          currency: "INR",
          orderId: "ord-tmo",
          userId: "usr-tmo",
        }),
      (err) => err.code === "PAYMENT_PROVIDER_TIMEOUT" && err.uncertain === true
    );

    const failingAdapter = new RazorpayPaymentGatewayAdapter({
      mode: "test",
      keyId: "rzp_test_fail",
      keySecret: "sec_fail",
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        async text() {
          return JSON.stringify({
            error: { code: "BAD_REQUEST_ERROR", description: "amount exceeds maximum limit" },
          });
        },
      }),
    });

    await assert.rejects(
      () =>
        failingAdapter.createPaymentIntent({
          amount: "299.00",
          currency: "INR",
          orderId: "ord-err",
          userId: "usr-err",
        }),
      (err) => err.code === "PAYMENT_PROVIDER_ERROR" && /amount exceeds/.test(err.message)
    );
  });
});
