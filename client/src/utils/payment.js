export const ORDER_STATUS_META = {
  pending_payment: { tone: "warning", label: "Pending Payment" },
  paid: { tone: "success", label: "Paid & Confirmed" },
  cancelled: { tone: "danger", label: "Cancelled" },
  expired: { tone: "danger", label: "Expired" },
  refunded: { tone: "warning", label: "Refunded" },
};

export const RAZORPAY_CHECKOUT_SCRIPT_URL = "https://checkout.razorpay.com/v1/checkout.js";

/**
 * Dynamically load Razorpay Standard Checkout SDK once in browser memory.
 * Never bundles secrets or alters server-authoritative order logic.
 */
export function loadRazorpayCheckoutScript({
  scriptUrl = RAZORPAY_CHECKOUT_SCRIPT_URL,
  timeoutMs = 10000,
} = {}) {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Razorpay Checkout requires a browser environment"));
  }
  if (typeof window.Razorpay === "function") {
    return Promise.resolve(window.Razorpay);
  }

  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${scriptUrl}"]`);
    if (existing) {
      existing.addEventListener("load", () => {
        if (typeof window.Razorpay === "function") resolve(window.Razorpay);
        else reject(new Error("Razorpay Checkout failed to initialize"));
      });
      existing.addEventListener("error", () =>
        reject(new Error("Unable to load Razorpay Checkout script. Check your network connection."))
      );
      return;
    }

    const script = document.createElement("script");
    script.src = scriptUrl;
    script.async = true;

    const timer = setTimeout(() => {
      reject(new Error("Timed out loading Razorpay Checkout SDK"));
    }, timeoutMs);

    script.onload = () => {
      clearTimeout(timer);
      if (typeof window.Razorpay === "function") {
        resolve(window.Razorpay);
      } else {
        reject(new Error("Razorpay Checkout SDK loaded without Razorpay constructor"));
      }
    };

    script.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Unable to load Razorpay Checkout SDK. Verify internet access or disable blocker."));
    };

    document.body.appendChild(script);
  });
}

/**
 * Derive authoritative payment screen state strictly from backend order, payment, and refund status.
 * Browser query params or callbacks NEVER declare an order paid.
 */
export function derivePaymentScreenState({
  order,
  awaitingServerConfirmation = false,
  verifyingPayment = false,
  nowMs = Date.now(),
}) {
  if (!order) return "loading";
  if (order.status === "paid") return "paid";
  if (order.status === "refunded") return "refunded";

  if (order.status === "expired") {
    if (order.refund_status === "pending") return "refund_pending";
    if (order.refund_status === "failed") return "refund_failed";
    return "expired";
  }

  if (order.status === "cancelled") {
    if (order.refund_status === "pending") return "refund_pending";
    if (order.refund_status === "failed") return "refund_failed";
    if (order.payment_status === "failed") return "failed";
    return "cancelled";
  }

  if (order.status === "pending_payment") {
    if (verifyingPayment) {
      return "verifying_payment";
    }
    if (order.payment_status === "processing" && order.payment_provider_status === "authorized") {
      return "authorized_pending_capture";
    }
    if (awaitingServerConfirmation) {
      return "awaiting_confirmation";
    }
    const expiresMs = order.expires_at ? Date.parse(order.expires_at) : NaN;
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      return "window_elapsed";
    }
    return "ready_to_pay";
  }

  return "unknown";
}

/**
 * Poll authoritative backend order status while awaiting webhook settlement, capture, or async refund completion.
 */
export function shouldPollOrderStatus(order, awaitingServerConfirmation = false) {
  if (!order) return false;
  if (order.status === "pending_payment") return true;
  if (awaitingServerConfirmation && order.status === "pending_payment") return true;
  if (order.refund_status === "pending") return true;
  return false;
}
