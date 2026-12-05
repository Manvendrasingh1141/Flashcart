import crypto from "crypto";
import config from "../configs/env.js";
import {
  timingSafeSignatureEqual,
  RazorpayPaymentGatewayAdapter,
  toCurrencySubunits,
} from "./razorpay-gateway.adapter.js";

export { timingSafeSignatureEqual, RazorpayPaymentGatewayAdapter, toCurrencySubunits };

/**
 * Provider-Neutral Payment Gateway Interface & Sandbox Mock Adapter
 */
export class MockPaymentGatewayAdapter {
  constructor(
    webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET ||
      (process.env.NODE_ENV === "production" ? "" : "mock_whsec_secret_123")
  ) {
    this.provider = "mock";
    this.webhookSecret = webhookSecret;
  }

  /**
   * Create payment intent with mock provider
   */
  async createPaymentIntent({ amount, currency = "INR", orderId, userId }) {
    const normalizedCurrency = String(currency || "INR").toUpperCase();
    const amountSubunits = toCurrencySubunits(amount, normalizedCurrency, {
      supportedCurrencies: ["INR", "USD"],
    });
    const paymentIntentId = `pi_mock_${crypto.randomUUID()}`;
    const clientSecret = `cs_mock_${crypto.randomBytes(24).toString("hex")}`;

    return {
      provider: "mock",
      paymentIntentId,
      providerOrderId: null,
      clientSecret,
      amount,
      amountSubunits,
      currency: normalizedCurrency,
      status: "requires_payment_method",
      providerStatus: "created",
      orderId,
      userId,
    };
  }

  /**
   * Refund a captured payment intent (e.g. late payment after reservation expiry)
   */
  async refundPaymentIntent({ paymentIntentId, amount, currency, reason = "inventory_expired" }) {
    const refundId = `ref_mock_${crypto.randomUUID()}`;

    return {
      refundId,
      paymentIntentId,
      amount,
      currency: currency ? currency.toUpperCase() : "INR",
      reason,
      status: "succeeded",
    };
  }

  /**
   * Construct webhook event with timing-safe HMAC-SHA256 verification on untouched raw wire bytes
   */
  constructWebhookEvent(rawPayload, signature) {
    if (!this.webhookSecret) {
      const err = new Error("INVALID_WEBHOOK_SIGNATURE");
      err.code = "INVALID_WEBHOOK_SIGNATURE";
      throw err;
    }

    const payloadBuffer = Buffer.isBuffer(rawPayload)
      ? rawPayload
      : Buffer.from(String(rawPayload || ""), "utf8");

    const expectedSignature = crypto
      .createHmac("sha256", this.webhookSecret)
      .update(payloadBuffer)
      .digest("hex");

    if (!timingSafeSignatureEqual(signature, expectedSignature)) {
      const err = new Error("INVALID_WEBHOOK_SIGNATURE");
      err.code = "INVALID_WEBHOOK_SIGNATURE";
      throw err;
    }

    try {
      return JSON.parse(payloadBuffer.toString("utf8"));
    } catch {
      const parseErr = new Error("Malformed webhook JSON payload");
      parseErr.code = "MALFORMED_WEBHOOK_PAYLOAD";
      throw parseErr;
    }
  }

  /**
   * Helper to sign a test payload for testing
   */
  generateTestSignature(rawPayload) {
    const payloadBuffer = Buffer.isBuffer(rawPayload)
      ? rawPayload
      : Buffer.from(String(rawPayload || ""), "utf8");
    return crypto
      .createHmac("sha256", this.webhookSecret)
      .update(payloadBuffer)
      .digest("hex");
  }
}

export const mockPaymentGateway = new MockPaymentGatewayAdapter();

/**
 * Resolve configured payment gateway adapter dynamically from environment configuration
 * (defaults to MockPaymentGatewayAdapter when PAYMENT_PROVIDER='mock', or Razorpay Test Mode
 * when PAYMENT_PROVIDER='razorpay').
 */
export function getPaymentGatewayAdapter(envConfig = config) {
  const provider = String(envConfig?.PAYMENT_PROVIDER || process.env.PAYMENT_PROVIDER || "mock")
    .trim()
    .toLowerCase();

  if (provider === "razorpay") {
    return new RazorpayPaymentGatewayAdapter({
      mode: envConfig?.RAZORPAY_MODE || process.env.RAZORPAY_MODE || "test",
      keyId: envConfig?.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || "",
      keySecret: envConfig?.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || "",
      webhookSecret: envConfig?.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || "",
      autoCapture:
        envConfig?.RAZORPAY_AUTO_CAPTURE !== undefined
          ? envConfig.RAZORPAY_AUTO_CAPTURE
          : process.env.RAZORPAY_AUTO_CAPTURE !== "false",
    });
  }

  return new MockPaymentGatewayAdapter(
    envConfig?.PAYMENT_WEBHOOK_SECRET ||
      process.env.PAYMENT_WEBHOOK_SECRET ||
      (process.env.NODE_ENV === "production" ? "" : "mock_whsec_secret_123")
  );
}

export const defaultPaymentGateway = getPaymentGatewayAdapter(config);
