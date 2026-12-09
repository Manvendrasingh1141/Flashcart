import { apiClient } from "./client.js";

export const adminApi = {
  async getOverview({ signal } = {}) {
    const res = await apiClient.get("/api/v1/admin/overview", { signal });
    return res.data?.data;
  },

  async listOrders({ page = 1, limit = 20, status = "all" } = {}, { signal } = {}) {
    const params = { page, limit };
    if (status && status !== "all") {
      params.status = status;
    }
    const res = await apiClient.get("/api/v1/admin/orders", { params, signal });
    return res.data?.data || {
      orders: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 1, hasNextPage: false, hasPreviousPage: false },
    };
  },
};
