import { apiClient } from "./client.js";
import { generateIdempotencyKey } from "./checkout.api.js";

export const flashSalesApi = {
  async listPublicFlashSales({ status = "active", page = 1, limit = 20 } = {}, { signal } = {}) {
    const res = await apiClient.get("/api/v1/flash-sales", {
      params: { status, page, limit },
      signal,
      _skipAuth: true,
    });
    return res.data?.data || { flash_sales: [], pagination: { page: 1, limit: 20, total: 0, total_pages: 1 } };
  },

  async getPublicFlashSaleById(id, { signal } = {}) {
    const res = await apiClient.get(`/api/v1/flash-sales/${id}`, { signal, _skipAuth: true });
    return res.data?.data?.flash_sale;
  },

  async reserveFlashSaleItem(
    saleId,
    itemId,
    { quantity = 1, idempotencyKey = generateIdempotencyKey() } = {}
  ) {
    const res = await apiClient.post(
      `/api/v1/flash-sales/${saleId}/items/${itemId}/reserve`,
      { quantity },
      {
        headers: {
          "Idempotency-Key": idempotencyKey,
        },
      }
    );
    return res.data?.data?.reservation;
  },

  // Admin flash-sale lifecycle
  async listAdminFlashSales({ status = "all", page = 1, limit = 20 } = {}, { signal } = {}) {
    const res = await apiClient.get("/api/v1/admin/flash-sales", {
      params: { status, page, limit },
      signal,
    });
    return res.data?.data || { flash_sales: [], pagination: { page: 1, limit: 20, total: 0, total_pages: 1 } };
  },

  async getAdminFlashSaleById(id, { signal } = {}) {
    const res = await apiClient.get(`/api/v1/admin/flash-sales/${id}`, { signal });
    return res.data?.data?.flash_sale;
  },

  async createFlashSale(payload) {
    const res = await apiClient.post("/api/v1/admin/flash-sales", payload);
    return res.data?.data?.flash_sale;
  },

  async enrollItem(saleId, payload) {
    const res = await apiClient.post(`/api/v1/admin/flash-sales/${saleId}/items`, payload);
    return res.data?.data?.item;
  },

  async updateStatus(saleId, status) {
    const res = await apiClient.patch(`/api/v1/admin/flash-sales/${saleId}/status`, { status });
    return res.data?.data?.flash_sale;
  },
};
