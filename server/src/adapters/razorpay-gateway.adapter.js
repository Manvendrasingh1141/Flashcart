import crypto from "crypto";
import { AppError } from "../utils/app-error.js";

/**
 * Constant-time comparison for hexadecimal HMAC signatures.
 */
export function timingSafeSignatureEqual(receivedSignature, expectedHexSignature) {
  if (typeof receivedSignature !== "string" || typeof expectedHexSignature !== "string") {
    return false;
  }
  const normalizedReceived = receivedSignature.trim().toLowerCase();
  const normalizedExpected = expectedHexSignature.trim().toLowerCase();
  const a = Buffer.from(normalizedReceived, "utf8");
  const b = Buffer.from(normalizedExpected, "utf8");
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Decimal-safe conversion of currency major units (e.g. "499.95" INR) into integer subunits (49995 paise)
 * without IEEE-754 floating-point rounding drift.
 */
export function toCurrencySubunits(amount, currency = "INR", { supportedCurrencies = ["INR"] } = {}) {
  const normalizedCurrency = String(currency || "").trim().toUpperCase();
  if (!normalizedCurrency || !supportedCurrencies.includes(normalizedCurrency)) {
    throw new AppError(
      `Unsupported currency '${normalizedCurrency || "unknown"}' for this payment adapter`,
      400,
      "UNSUPPORTED_CURRENCY"
    );
  }

  if (typeof amount === "number" && !Number.isFinite(amount)) {
    throw new AppError("Amount must be a finite positive number", 400, "INVALID_AMOUNT");
  }

  const rawStr = typeof amount === "number" ? amount.toFixed(2) : String(amount ?? "").trim();
  const match = rawStr.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new AppError(`Invalid monetary amount format: '${rawStr}'`, 400, "INVALID_AMOUNT");
  }

  const whole = match[1];
  const frac = match[2] || "";
  if (frac.length > 2) {
    throw new AppError("Amount precision cannot exceed 2 decimal places", 400, "INVALID_AMOUNT");
  }

  const subunits = Number.parseInt(whole, 10) * 100 + Number.parseInt(frac.padEnd(2, "0"), 10);
  if (!Number.isSafeInteger(subunits) || subunits <= 0) {
    throw new AppError("Amount in currency subunits must be greater than zero", 400, "INVALID_AMOUNT");
  }

  return subunits;
}

/**
 * Map Razorpay refund API / webhook status to internal FlashCart refund status.
 * Note: Razorpay 'pending' NEVER counts as completed ('succeeded').
 */
export function mapRazorpayRefundStatus(providerStatus) {
  const s = String(providerStatus || "").trim().toLowerCase();
  if (s === "processed") return "succeeded";
  if (s === "failed") return "failed";
  if (s === "pending" || s === "created") return "pending";
  return "pending";
}

export class RazorpayPaymentGatewayAdapter {
  constructor({
    mode = process.env.RAZORPAY_MODE || "test",
    keyId = process.env.RAZORPAY_KEY_ID || "",
    keySecret = process.env.RAZORPAY_KEY_SECRET || "",
    webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || "",
    autoCapture = process.env.RAZORPAY_AUTO_CAPTURE === undefined
      ? true
      : String(process.env.RAZORPAY_AUTO_CAPTURE).toLowerCase() !== "false",
    baseUrl = "https://api.razorpay.com/v1",
    timeoutMs = 10000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    const normalizedMode = String(mode || "").trim().toLowerCase();
    if (normalizedMode !== "test") {
      throw new AppError(
        "Razorpay Live Mode is strictly forbidden; only RAZORPAY_MODE=test is allowed",
        500,
        "RAZORPAY_LIVE_MODE_FORBIDDEN"
      );
    }

    const trimmedKeyId = String(keyId || "").trim();
    const trimmedKeySecret = String(keySecret || "").trim();

    if (trimmedKeyId.startsWith("rzp_live_")) {
      throw new AppError(
        "Live Razorpay key (rzp_live_*) is forbidden; configure a Test Mode key (rzp_test_*)",
        500,
        "RAZORPAY_LIVE_KEY_FORBIDDEN"
      );
    }
    if (!trimmedKeyId || !trimmedKeyId.startsWith("rzp_test_")) {
      throw new AppError(
        "Razorpay Test Mode Key ID (rzp_test_*) is required",
        500,
        "RAZORPAY_KEY_ID_INVALID"
      );
    }
    if (!trimmedKeySecret) {
      throw new AppError("Razorpay Key Secret is required", 500, "RAZORPAY_KEY_SECRET_MISSING");
    }

    this.provider = "razorpay";
    this.mode = "test";
    this.keyId = trimmedKeyId;
    this.keySecret = trimmedKeySecret;
    this.webhookSecret = String(webhookSecret || "").trim(); // Never fall back to keySecret
    this.autoCapture = Boolean(autoCapture);
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  _authHeader() {
    const encoded = Buffer.from(`${this.keyId}:${this.keySecret}`, "utf8").toString("base64");
    return `Basic ${encoded}`;
  }

  async _request(method, path, body = null) {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const headers = {
      Authorization: this._authHeader(),
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };

    if (body !== null && body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (networkErr) {
      const isTimeout =
        networkErr?.name === "TimeoutError" ||
        networkErr?.name === "AbortError" ||
        networkErr?.code === "ETIMEDOUT" ||
        networkErr?.code === "ECONNRESET";

      const err = new AppError(
        `Razorpay API communication failed: ${networkErr?.message || "network error"}`,
        isTimeout ? 504 : 502,
        isTimeout ? "PAYMENT_PROVIDER_TIMEOUT" : "PAYMENT_PROVIDER_NETWORK_ERROR"
      );
      err.uncertain = true;
      throw err;
    }

    const rawText = await response.text();
    let parsed = {};
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { rawText };
    }

    if (!response.ok) {
      const desc = parsed?.error?.description || parsed?.message || `HTTP ${response.status}`;
      const err = new AppError(`Razorpay API error: ${desc}`, 502, "PAYMENT_PROVIDER_ERROR");
      err.providerStatusCode = response.status;
      err.providerErrorCode = parsed?.error?.code || null;
      err.uncertain = response.status >= 500;
      throw err;
    }

    return parsed;
  }

  /**
   * Create a Razorpay Test Mode Order via POST /v1/orders using server-authoritative amount & currency.
   */
  async createPaymentIntent({ amount, currency = "INR", orderId, userId }) {
    const normalizedCurrency = String(currency || "INR").trim().toUpperCase();
    const amountSubunits = toCurrencySubunits(amount, normalizedCurrency);
    const receipt = `fc_${String(orderId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)}`;

    const orderPayload = await this._request("POST", "/orders", {
      amount: amountSubunits,
      currency: normalizedCurrency,
      receipt,
      payment_capture: this.autoCapture ? 1 : 0,
      notes: {
        flashcart_order_id: String(orderId),
        user_id: String(userId),
        mode: this.mode,
      },
    });

    if (!orderPayload?.id || Number(orderPayload.amount) !== amountSubunits) {
      throw new AppError(
        "Razorpay returned an unexpected order payload",
        502,
        "PAYMENT_PROVIDER_ERROR"
      );
    }

    return {
      provider: "razorpay",
      paymentIntentId: orderPayload.id,
      providerOrderId: orderPayload.id,
      amount: (amountSubunits / 100).toFixed(2),
      amountSubunits,
      currency: normalizedCurrency,
      status: "requires_payment_method",
      providerStatus: orderPayload.status || "created",
      clientSecret: orderPayload.id,
      keyId: this.keyId,
      receipt: orderPayload.receipt || receipt,
      orderId,
      userId,
    };
  }

  /**
   * Timing-safe Razorpay Standard Checkout signature check:
   * HMAC_SHA256(RAZORPAY_KEY_SECRET, `${razorpay_order_id}|${razorpay_payment_id}`)
   */
  verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return false;
    }
    const payload = `${String(razorpayOrderId)}|${String(razorpayPaymentId)}`;
    const expected = crypto.createHmac("sha256", this.keySecret).update(payload).digest("hex");
    return timingSafeSignatureEqual(razorpaySignature, expected);
  }

  /**
   * Authoritative payment lookup via GET /v1/payments/:id
   */
  async fetchPayment(razorpayPaymentId) {
    if (!razorpayPaymentId) {
      throw new AppError("Razorpay payment ID is required", 400, "PAYMENT_ID_REQUIRED");
    }
    return this._request("GET", `/payments/${encodeURIComponent(razorpayPaymentId)}`);
  }

  /**
   * Explicit manual capture via POST /v1/payments/:id/capture
   */
  async capturePayment({ paymentId, amountSubunits, currency = "INR" }) {
    if (!paymentId) {
      throw new AppError("Razorpay payment ID is required for capture", 400, "PAYMENT_ID_REQUIRED");
    }
    return this._request("POST", `/payments/${encodeURIComponent(paymentId)}/capture`, {
      amount: Number(amountSubunits),
      currency: String(currency || "INR").toUpperCase(),
    });
  }

  /**
   * Issue full/authoritative refund via POST /v1/payments/:payment_id/refund
   * Distinguishes 'processed' -> 'succeeded', 'pending' -> 'pending', 'failed' -> 'failed'.
   */
  async refundPaymentIntent({
    paymentIntentId,
    providerPaymentId,
    amount,
    currency = "INR",
    reason = "inventory_expired",
    idempotencyKey = "",
  }) {
    const targetPaymentId = providerPaymentId || paymentIntentId;
    if (!targetPaymentId || !String(targetPaymentId).startsWith("pay_")) {
      throw new AppError(
        "A captured Razorpay payment ID (pay_*) is required to initiate a provider refund",
        400,
        "PROVIDER_PAYMENT_ID_REQUIRED"
      );
    }

    const amountSubunits = toCurrencySubunits(amount, currency);
    const refundPayload = await this._request(
      "POST",
      `/payments/${encodeURIComponent(targetPaymentId)}/refund`,
      {
        amount: amountSubunits,
        speed: "normal",
        notes: {
          reason: String(reason || "inventory_expired"),
          idempotency_key: String(idempotencyKey || ""),
          mode: this.mode,
        },
      }
    );

    const providerStatus = String(refundPayload?.status || "pending").toLowerCase();
    return {
      refundId: refundPayload.id,
      providerRefundId: refundPayload.id,
      paymentIntentId,
      providerPaymentId: targetPaymentId,
      amount: (amountSubunits / 100).toFixed(2),
      currency: String(currency || "INR").toUpperCase(),
      reason,
      providerStatus,
      status: mapRazorpayRefundStatus(providerStatus),
    };
  }

  /**
   * Reconcile a pending/uncertain refund via GET /v1/refunds/:refund_id
   */
  async getRefundStatus(refundId) {
    if (!refundId) {
      throw new AppError("Refund ID is required", 400, "REFUND_ID_REQUIRED");
    }
    const data = await this._request("GET", `/refunds/${encodeURIComponent(refundId)}`);
    const providerStatus = String(data?.status || "pending").toLowerCase();
    return {
      refundId: data.id,
      providerStatus,
      status: mapRazorpayRefundStatus(providerStatus),
      amountSubunits: data.amount,
      currency: data.currency,
    };
  }

  /**
   * Fetch refunds created for a payment via GET /v1/payments/:payment_id/refunds
   * (used to recover safely when an earlier refund POST timed out before returning rfnd_*)
   */
  async fetchPaymentRefunds(paymentId) {
    if (!paymentId || !String(paymentId).startsWith("pay_")) return [];
    const data = await this._request("GET", `/payments/${encodeURIComponent(paymentId)}/refunds`);
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((r) => ({
      refundId: r.id,
      providerRefundId: r.id,
      providerStatus: String(r.status || "pending").toLowerCase(),
      status: mapRazorpayRefundStatus(r.status),
      amountSubunits: r.amount,
      currency: r.currency,
    }));
  }

  /**
   * Verify X-Razorpay-Signature against untouched raw wire Buffer using separately configured
   * RAZORPAY_WEBHOOK_SECRET (never keySecret), then normalize Razorpay webhook event schema.
   */
  constructWebhookEvent(rawPayload, signature, { eventId = null } = {}) {
    if (!this.webhookSecret) {
      throw new AppError(
        "RAZORPAY_WEBHOOK_SECRET must be configured separately to verify Razorpay webhooks",
        500,
        "WEBHOOK_SECRET_NOT_CONFIGURED"
      );
    }

    const payloadBuffer = Buffer.isBuffer(rawPayload)
      ? rawPayload
      : Buffer.from(String(rawPayload || ""), "utf8");

    const expectedSignature = crypto
      .createHmac("sha256", this.webhookSecret)
      .update(payloadBuffer)
      .digest("hex");

    if (!timingSafeSignatureEqual(signature, expectedSignature)) {
      const err = new AppError("INVALID_WEBHOOK_SIGNATURE", 401, "INVALID_WEBHOOK_SIGNATURE");
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(payloadBuffer.toString("utf8"));
    } catch {
      throw new AppError("Malformed webhook JSON payload", 400, "MALFORMED_WEBHOOK_PAYLOAD");
    }

    const rawEvent = parsed?.event;
    if (!rawEvent) {
      throw new AppError("Malformed webhook payload", 400, "MALFORMED_WEBHOOK_PAYLOAD");
    }

    const paymentEntity = parsed?.payload?.payment?.entity || null;
    const orderEntity = parsed?.payload?.order?.entity || null;
    const refundEntity = parsed?.payload?.refund?.entity || null;

    const providerOrderId =
      paymentEntity?.order_id || orderEntity?.id || refundEntity?.payment_id || null;
    const providerPaymentId = paymentEntity?.id || refundEntity?.payment_id || null;
    const normalizedId =
      eventId ||
      parsed?.id ||
      `rzp_${rawEvent}_${paymentEntity?.id || refundEntity?.id || orderEntity?.id || "evt"}_${parsed?.created_at || ""}`;

    return {
      id: String(normalizedId),
      provider: "razorpay",
      rawEvent,
      type: rawEvent,
      createdAt: parsed?.created_at || null,
      data: {
        provider_order_id: providerOrderId,
        provider_payment_id: providerPaymentId,
        amount_subunits: paymentEntity?.amount ?? orderEntity?.amount ?? refundEntity?.amount,
        amount:
          paymentEntity?.amount !== undefined
            ? (Number(paymentEntity.amount) / 100).toFixed(2)
            : orderEntity?.amount !== undefined
              ? (Number(orderEntity.amount) / 100).toFixed(2)
              : undefined,
        currency: paymentEntity?.currency || orderEntity?.currency || refundEntity?.currency,
        provider_status: paymentEntity?.status || refundEntity?.status || orderEntity?.status,
        refund_id: refundEntity?.id || null,
        payment: paymentEntity,
        refund: refundEntity,
        order: orderEntity,
      },
      rawPayload: parsed,
    };
  }
}
