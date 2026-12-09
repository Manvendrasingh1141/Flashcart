import { apiClient, refreshSessionSingleFlight, setAccessToken } from "./client.js";

export const authApi = {
  async register({ full_name, email, password }) {
    const res = await apiClient.post("/api/auth/register", { full_name, email, password }, { _skipAuth: true });
    return res.data;
  },

  async verifyEmail({ email, otp }) {
    const res = await apiClient.post("/api/auth/verify-email", { email, otp }, { _skipAuth: true });
    return res.data;
  },

  async resendOtp({ email }) {
    const res = await apiClient.post("/api/auth/resend-otp", { email }, { _skipAuth: true });
    return res.data;
  },

  async login({ email, password }) {
    const res = await apiClient.post("/api/auth/login", { email, password }, { _skipAuth: true });
    if (res.data?.accessToken) {
      setAccessToken(res.data.accessToken);
    }
    return res.data;
  },

  async refreshToken(options) {
    return refreshSessionSingleFlight(options);
  },

  async getMe({ signal } = {}) {
    const res = await apiClient.get("/api/auth/me", { signal });
    return res.data?.user;
  },

  async logout() {
    try {
      const res = await apiClient.post("/api/auth/logout");
      return res.data;
    } finally {
      setAccessToken(null);
    }
  },

  async logoutAll() {
    try {
      const res = await apiClient.post("/api/auth/logout-all");
      return res.data;
    } finally {
      setAccessToken(null);
    }
  },

  async requestPasswordReset({ email }) {
    const res = await apiClient.post(
      "/api/auth/password/forgot",
      { email },
      { _skipAuth: true }
    );
    return res.data;
  },

  async verifyPasswordResetOtp({ email, otp }) {
    const res = await apiClient.post(
      "/api/auth/password/verify-otp",
      { email, otp },
      { _skipAuth: true }
    );
    return res.data;
  },

  async resetPassword({ resetToken, newPassword, confirmPassword }) {
    const res = await apiClient.post(
      "/api/auth/password/reset",
      { resetToken, newPassword, confirmPassword },
      { _skipAuth: true }
    );
    return res.data;
  },

  getGoogleAuthUrl({ redirectTo = "/" } = {}) {
    const base = String(apiClient.defaults.baseURL || "").replace(/\/$/, "");
    const safeRedirect =
      typeof redirectTo === "string" && redirectTo.startsWith("/") && !redirectTo.startsWith("//")
        ? redirectTo
        : "/";
    return `${base}/api/auth/google?redirect=${encodeURIComponent(safeRedirect)}`;
  },

  async startGoogleLink({ redirectTo = "/account" } = {}) {
    const res = await apiClient.post("/api/auth/google/link/start", { redirect: redirectTo });
    return res.data;
  },
};
