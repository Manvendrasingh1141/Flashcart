import { apiClient } from "./client.js";

export const paymentsApi = {
  async createPaymentIntent(orderId) {
    const res = await apiClient.post(`/api/v1/payments/orders/${orderId}/payment-intent`);
    return res.data?.data?.payment_intent;
  },

  async verifyRazorpayPayment(orderId, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
    const res = await apiClient.post(`/api/v1/payments/orders/${orderId}/verify`, {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });
    return res.data?.data;
  },

  /**
   * Sandbox-only server-side payment completion trigger (blocked by backend in production).
   */
  async completeSandboxPayment(orderId, { outcome = "succeeded" } = {}) {
    const res = await apiClient.post(`/api/v1/payments/orders/${orderId}/sandbox-complete`, { outcome });
    return res.data?.data;
  },
};
