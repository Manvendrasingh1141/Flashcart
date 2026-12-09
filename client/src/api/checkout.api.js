import { apiClient } from "./client.js";

export const generateIdempotencyKey = () => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fc_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
};

export const checkoutApi = {
  async createOrder({ reservation_id, idempotencyKey = generateIdempotencyKey() }) {
    const res = await apiClient.post(
      "/api/v1/checkout",
      { reservation_id },
      {
        headers: {
          "Idempotency-Key": idempotencyKey,
        },
      }
    );
    return res.data?.data?.order;
  },

  async getOrder(orderId, { signal } = {}) {
    const res = await apiClient.get(`/api/v1/checkout/${orderId}`, { signal });
    return res.data?.data?.order;
  },

  async cancelOrder(orderId) {
    const res = await apiClient.post(`/api/v1/checkout/orders/${orderId}/cancel`);
    return res.data?.data?.order;
  },

  async listMyOrders({ page = 1, limit = 10, status } = {}, { signal } = {}) {
    const params = { page, limit };
    if (status && status !== "all") {
      params.status = status;
    }
    const res = await apiClient.get("/api/v1/orders", { params, signal });
    return res.data?.data || {
      orders: [],
      pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNextPage: false, hasPreviousPage: false },
    };
  },
};
