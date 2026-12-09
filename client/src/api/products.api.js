import { apiClient } from "./client.js";

const buildCleanParams = (filters = {}) => {
  const params = {};
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== "") {
      params[key] = value;
    }
  }
  return params;
};

export const productsApi = {
  async listCategories({ signal } = {}) {
    const res = await apiClient.get("/api/v1/categories", { signal, _skipAuth: true });
    return res.data?.data?.categories || [];
  },

  async listProducts(filters = {}, { signal } = {}) {
    const params = buildCleanParams({
      ...filters,
      status: "active",
    });
    const res = await apiClient.get("/api/v1/products", { params, signal, _skipAuth: true });
    return {
      products: res.data?.data || [],
      pagination: res.data?.pagination || {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    };
  },

  async getProductById(productId, { signal } = {}) {
    const res = await apiClient.get(`/api/v1/products/${productId}`, { signal, _skipAuth: true });
    return res.data?.data?.product;
  },

  async getProductBySku(sku, { signal } = {}) {
    const res = await apiClient.get(`/api/v1/products/sku/${encodeURIComponent(sku)}`, {
      signal,
      _skipAuth: true,
    });
    return res.data?.data?.product;
  },

  // Admin catalog operations
  async listAdminProducts(filters = {}, { signal } = {}) {
    const params = buildCleanParams(filters);
    const res = await apiClient.get("/api/v1/admin/products", { params, signal });
    return {
      products: res.data?.data || [],
      pagination: res.data?.pagination || {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    };
  },

  async createProduct(payload) {
    const res = await apiClient.post("/api/v1/products", payload);
    return res.data?.data?.product;
  },

  async updateProduct(productId, updates) {
    const res = await apiClient.patch(`/api/v1/products/${productId}`, updates);
    return res.data?.data?.product;
  },

  async deleteProduct(productId) {
    const res = await apiClient.delete(`/api/v1/products/${productId}`);
    return res.data?.data?.product;
  },
};
