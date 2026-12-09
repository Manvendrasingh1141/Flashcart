import axios from "axios";

/**
 * Normalized API error returned by the centralized Axios client across all services.
 */
export class ApiError extends Error {
  constructor({
    message,
    status = 0,
    code = "UNKNOWN_ERROR",
    retryAfterSeconds = null,
    accountStatus = null,
    details = null,
    isCancelled = false,
    isNetworkError = false,
  }) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.accountStatus = accountStatus;
    this.details = details;
    this.isCancelled = isCancelled;
    this.isNetworkError = isNetworkError;
  }
}

const DEFAULT_CODE_BY_STATUS = {
  400: "VALIDATION_ERROR",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  410: "EXPIRED",
  422: "UNPROCESSABLE_ENTITY",
  429: "RATE_LIMIT_EXCEEDED",
  500: "INTERNAL_SERVER_ERROR",
  503: "SERVICE_UNAVAILABLE",
};

/**
 * Normalize Axios / backend error payloads (both { success:false, error } and { message }) into ApiError.
 */
export function normalizeApiError(err) {
  if (err instanceof ApiError) {
    return err;
  }

  if (axios.isCancel(err) || err?.code === "ERR_CANCELED" || err?.name === "CanceledError") {
    return new ApiError({
      message: "Request was cancelled.",
      status: 0,
      code: "REQUEST_CANCELLED",
      isCancelled: true,
    });
  }

  const response = err?.response;
  if (!response) {
    return new ApiError({
      message: "Unable to reach FlashCart servers. Check your connection and try again.",
      status: 0,
      code: "NETWORK_ERROR",
      isNetworkError: true,
    });
  }

  const status = response.status || 500;
  const data = response.data && typeof response.data === "object" ? response.data : {};
  const nestedError = data.error && typeof data.error === "object" ? data.error : null;

  const code = nestedError?.code || data.code || DEFAULT_CODE_BY_STATUS[status] || "API_ERROR";
  const message =
    nestedError?.message ||
    data.message ||
    (status >= 500
      ? "Something went wrong on our side. Please try again shortly."
      : "Request could not be completed.");

  const retryHeader = response.headers?.["retry-after"] ?? response.headers?.["Retry-After"];
  const retryFromHeader = retryHeader != null ? Number.parseInt(String(retryHeader), 10) : null;
  const retryAfterSeconds =
    nestedError?.retryAfterSeconds ??
    (Number.isFinite(retryFromHeader) && retryFromHeader > 0 ? retryFromHeader : null);

  return new ApiError({
    message,
    status,
    code,
    retryAfterSeconds,
    accountStatus: data.accountStatus ?? null,
    details: nestedError?.details ?? null,
  });
}

/**
 * Map normalized error codes into concise, actionable customer/admin copy.
 */
export function getActionableErrorMessage(err) {
  const apiError = normalizeApiError(err);

  if (apiError.code === "RATE_LIMIT_EXCEEDED") {
    const wait = apiError.retryAfterSeconds ? ` Try again in ${apiError.retryAfterSeconds}s.` : " Please wait a moment and try again.";
    return `${apiError.message}${wait}`;
  }

  if (apiError.code === "SOLD_OUT") {
    return "This flash-sale allocation is currently sold out. Stock may return if an active hold expires.";
  }

  if (apiError.code === "PURCHASE_LIMIT_EXCEEDED") {
    return apiError.message || "You have reached the per-user purchase limit for this flash-sale item.";
  }

  if (apiError.code === "CONCURRENT_RESERVATION_EXISTS") {
    return "You already have an active reservation or unpaid order for this flash-sale item.";
  }

  if (apiError.code === "RESERVATION_EXPIRED" || apiError.code === "ORDER_EXPIRED") {
    return "Your reservation hold expired before payment completed. Return to the drop to reserve again if stock remains.";
  }

  if (apiError.code === "CONCURRENT_IDEMPOTENT_REQUEST") {
    return "Your purchase request is already being processed. Please wait a moment and retry.";
  }

  if (apiError.code === "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH") {
    return "Your purchase parameters changed since the previous attempt. Please click retry to start a clean request.";
  }

  if (apiError.status === 403 && apiError.accountStatus === "pending_verification") {
    return "Please verify your email with the 6-digit code before signing in.";
  }

  if (apiError.code === "INVALID_RESET_GRANT") {
    return "Your password reset session has expired or was already used. Request a fresh verification code to continue.";
  }

  if (apiError.code === "OTP_ATTEMPTS_EXCEEDED") {
    return "Too many invalid verification code attempts. Request a new verification code to continue.";
  }

  if (apiError.code === "PASSWORD_UNCHANGED") {
    return "Choose a new password that differs from your current password.";
  }

  if (apiError.code === "GOOGLE_OAUTH_NOT_CONFIGURED") {
    return "Google Sign-In is not configured on this environment yet. Use email and password sign-in.";
  }

  return apiError.message;
}

const OAUTH_ERROR_MESSAGES = {
  OAUTH_CANCELLED: "Google sign-in was cancelled before completion. You can try again or sign in with your password.",
  ACCOUNT_LINK_REQUIRED:
    "An account with this email already exists. Sign in with your password first, then connect Google in Account Settings.",
  OAUTH_IDENTITY_IN_USE:
    "This Google account is already linked to a different FlashCart profile.",
  ACCOUNT_ALREADY_LINKED:
    "This FlashCart account already has a different Google identity linked.",
  OAUTH_EMAIL_NOT_VERIFIED:
    "Google did not confirm a verified email address for this account.",
  OAUTH_INVALID_STATE:
    "Your Google sign-in session expired or could not be verified. Please start again.",
  OAUTH_INVALID_NONCE:
    "Google sign-in security validation failed. Please try signing in again.",
  GOOGLE_OAUTH_NOT_CONFIGURED:
    "Google Sign-In is not configured on this environment yet. Please use email and password.",
  OAUTH_CODE_EXCHANGE_FAILED:
    "Google could not complete authorization. Please try again in a moment.",
  OAUTH_INVALID_TOKEN:
    "The sign-in token returned by Google could not be verified. Please try again.",
  OAUTH_INVALID_PROFILE:
    "Google did not provide a valid profile identifier. Please try again.",
  OAUTH_CALLBACK_FAILED:
    "Google sign-in could not be completed. Please try again.",
  OAUTH_PROVIDER_ERROR:
    "Google returned an authorization error. Please try again or use your password.",
  ACCOUNT_SUSPENDED:
    "This account is suspended. Contact support for assistance.",
  ACCOUNT_NOT_ELIGIBLE:
    "This account cannot complete Google sign-in linking directly. Sign in with your password first.",
  OAUTH_LINK_FAILED:
    "Unable to link Google to your account. Please sign in and retry from Account Settings.",
  OAUTH_STATE_STORE_UNAVAILABLE:
    "Sign-in service is temporarily unavailable. Please retry in a moment.",
  OAUTH_SERVER_ERROR:
    "An unexpected error occurred during Google sign-in. Please try again.",
};

export function getOAuthErrorMessage(code, fallback) {
  const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (normalized && OAUTH_ERROR_MESSAGES[normalized]) {
    return OAUTH_ERROR_MESSAGES[normalized];
  }
  return (
    fallback ||
    "Google sign-in could not be completed. Please try again or use your email and password."
  );
}

