import axios from "axios";
import { normalizeApiError } from "../utils/errors.js";

const AUTH_NO_REFRESH_PATHS = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/verify-email",
  "/api/auth/resend-otp",
  "/api/auth/refresh-token",
  "/api/auth/password/",
];

const getDefaultBaseUrl = () => {
  try {
    return import.meta?.env?.VITE_API_BASE_URL || "";
  } catch {
    return "";
  }
};

/**
 * Create a configured FlashCart Axios instance with:
 * - in-memory-only access token injection (no localStorage)
 * - withCredentials: true for HttpOnly refresh cookie transport
 * - single-flight 401 refresh lock preventing single-use token reuse revocation
 * - unified ApiError normalization
 */
export function createApiClient({
  baseURL = getDefaultBaseUrl(),
  adapter = undefined,
} = {}) {
  let accessToken = null;
  let refreshPromise = null;
  const listeners = {
    onSessionRefreshed: null,
    onSessionExpired: null,
  };

  const client = axios.create({
    baseURL,
    withCredentials: true,
    timeout: 15000,
    headers: {
      "Content-Type": "application/json",
    },
    ...(adapter ? { adapter } : {}),
  });

  const setAccessToken = (token) => {
    accessToken = token || null;
  };

  const getAccessToken = () => accessToken;

  const setAuthCallbacks = ({ onSessionRefreshed, onSessionExpired } = {}) => {
    listeners.onSessionRefreshed = onSessionRefreshed || null;
    listeners.onSessionExpired = onSessionExpired || null;
  };

  const shouldSkipAutoRefresh = (url = "") =>
    AUTH_NO_REFRESH_PATHS.some((path) => String(url).includes(path));

  /**
   * Coalesces concurrent refresh triggers into a single HTTP POST /api/auth/refresh-token call.
   */
  const refreshSessionSingleFlight = async ({ notifyOnFailure = true } = {}) => {
    if (!refreshPromise) {
      refreshPromise = client
        .post("/api/auth/refresh-token", undefined, { _skipAuth: true, _skipRefresh: true })
        .then((res) => {
          const nextToken = res.data?.accessToken || null;
          setAccessToken(nextToken);
          if (listeners.onSessionRefreshed) {
            listeners.onSessionRefreshed(res.data);
          }
          return nextToken;
        })
        .catch((err) => {
          setAccessToken(null);
          const normalized = normalizeApiError(err);
          if (notifyOnFailure && listeners.onSessionExpired) {
            listeners.onSessionExpired(normalized);
          }
          throw normalized;
        })
        .finally(() => {
          refreshPromise = null;
        });
    }
    return refreshPromise;
  };

  client.interceptors.request.use((config) => {
    if (!config._skipAuth && accessToken) {
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${accessToken}`;
    }
    return config;
  });

  client.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalConfig = error?.config || {};
      const status = error?.response?.status;

      if (
        status === 401 &&
        !originalConfig._retry &&
        !originalConfig._skipRefresh &&
        !shouldSkipAutoRefresh(originalConfig.url)
      ) {
        originalConfig._retry = true;
        try {
          const freshToken = await refreshSessionSingleFlight();
          if (!freshToken) {
            return Promise.reject(normalizeApiError(error));
          }
          originalConfig.headers = originalConfig.headers || {};
          originalConfig.headers.Authorization = `Bearer ${freshToken}`;
          return client(originalConfig);
        } catch (refreshErr) {
          return Promise.reject(normalizeApiError(refreshErr));
        }
      }

      return Promise.reject(normalizeApiError(error));
    }
  );

  return {
    client,
    setAccessToken,
    getAccessToken,
    setAuthCallbacks,
    refreshSessionSingleFlight,
  };
}

export const apiContainer = createApiClient();
export const apiClient = apiContainer.client;
export const setAccessToken = apiContainer.setAccessToken;
export const getAccessToken = apiContainer.getAccessToken;
export const setAuthCallbacks = apiContainer.setAuthCallbacks;
export const refreshSessionSingleFlight = apiContainer.refreshSessionSingleFlight;
