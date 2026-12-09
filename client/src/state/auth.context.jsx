import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { authApi, setAccessToken, setAuthCallbacks } from "../api/index.js";

const AuthContext = createContext(null);
const SESSION_HINT_STORAGE_KEY = "flashcart_has_session";

function hasSessionHint() {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(SESSION_HINT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function setSessionHint(active) {
  try {
    if (typeof window === "undefined") return;
    if (active) {
      window.localStorage.setItem(SESSION_HINT_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(SESSION_HINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export function AuthProvider({ children }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState(null);
  const [isRestoring, setIsRestoring] = useState(() => hasSessionHint());
  const [sessionNotice, setSessionNotice] = useState(null);
  const bootstrapPromiseRef = useRef(null);

  const clearSessionState = useCallback(
    (notice = null) => {
      setSessionHint(false);
      setAccessToken(null);
      setUser(null);
      queryClient.clear();
      if (notice) {
        setSessionNotice(notice);
      }
    },
    [queryClient]
  );

  // Subscribe to Axios client silent-refresh & expiration events
  useEffect(() => {
    setAuthCallbacks({
      onSessionRefreshed: (data) => {
        setSessionHint(true);
        if (data?.user) {
          setUser(data.user);
        }
      },
      onSessionExpired: () => {
        clearSessionState("Your session has expired. Please sign in again.");
      },
    });

    return () => {
      setAuthCallbacks({});
    };
  }, [clearSessionState]);

  // Restore session on initial page load only when a browser session hint is present
  useEffect(() => {
    if (!hasSessionHint()) {
      setIsRestoring(false);
      return undefined;
    }

    let cancelled = false;
    if (!bootstrapPromiseRef.current) {
      bootstrapPromiseRef.current = (async () => {
        const token = await authApi.refreshToken({ notifyOnFailure: false });
        if (!token) return null;
        return authApi.getMe();
      })();
    }

    bootstrapPromiseRef.current
      .then((profile) => {
        if (!cancelled) {
          setSessionHint(Boolean(profile));
          setUser(profile || null);
        }
      })
      .catch(() => {
        // Stale or missing HttpOnly refresh cookie: clear hint without wiping public queries
        if (!cancelled) {
          setSessionHint(false);
          setAccessToken(null);
          setUser(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsRestoring(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async ({ email, password }) => {
    const data = await authApi.login({ email, password });
    setSessionHint(Boolean(data?.accessToken || data?.user));
    setUser(data.user || null);
    setSessionNotice(null);
    return data;
  }, []);

  const register = useCallback(async ({ full_name, email, password }) => {
    return authApi.register({ full_name, email, password });
  }, []);

  const verifyEmail = useCallback(async ({ email, otp }) => {
    return authApi.verifyEmail({ email, otp });
  }, []);

  const resendOtp = useCallback(async ({ email }) => {
    return authApi.resendOtp({ email });
  }, []);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      clearSessionState(null);
    }
  }, [clearSessionState]);

  const logoutAll = useCallback(async () => {
    try {
      return await authApi.logoutAll();
    } finally {
      clearSessionState(null);
    }
  }, [clearSessionState]);

  const refreshProfile = useCallback(async () => {
    const profile = await authApi.getMe();
    setUser(profile);
    return profile;
  }, []);

  const completeOAuthLogin = useCallback(async () => {
    try {
      const token = await authApi.refreshToken({ notifyOnFailure: false });
      if (!token) {
        setSessionHint(false);
        setAccessToken(null);
        setUser(null);
        throw new Error("Unable to restore Google sign-in session.");
      }

      const profile = await authApi.getMe();
      setSessionHint(Boolean(profile));
      setUser(profile || null);
      setSessionNotice(null);
      return profile;
    } catch (error) {
      setSessionHint(false);
      setAccessToken(null);
      setUser(null);
      throw error;
    }
  }, []);

  const dismissSessionNotice = useCallback(() => {
    setSessionNotice(null);
  }, []);

  const value = useMemo(
    () => ({
      user,
      isAuthenticated: Boolean(user),
      isAdmin: Boolean(user?.is_admin),
      isRestoring,
      sessionNotice,
      dismissSessionNotice,
      login,
      register,
      verifyEmail,
      resendOtp,
      logout,
      logoutAll,
      refreshProfile,
      completeOAuthLogin,
    }),
    [
      user,
      isRestoring,
      sessionNotice,
      dismissSessionNotice,
      login,
      register,
      verifyEmail,
      resendOtp,
      logout,
      logoutAll,
      refreshProfile,
      completeOAuthLogin,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside an AuthProvider");
  }
  return ctx;
}
