import dotenv from "dotenv";

dotenv.config();

const DEV_DEFAULTS = {
  JWT_SECRET: "JKgsb4G17GHtMIIm9OjYFTE5bfmaKQZfdUEy57gGRlQ",
  OTP_PEPPER: "7390f30c8aa369526027617c396fbcec00932bf41391a8305c6f9dfa532d2c48",
  OTP_ENCRYPTION_KEY: "sXh2r6lgE50OmCOSoJixauAF1WltgBvFBqOKRq+2xzM=",
  ADMIN_KEY: "test-admin-secret",
  PAYMENT_WEBHOOK_SECRET: "mock_whsec_secret_123",
};

/**
 * Parse Express trust proxy setting safely from TRUST_PROXY env variable.
 * Accepts "true", "false", non-negative integer hop counts ("1", "2"), or Express subnet strings.
 */
export function parseTrustProxy(rawValue) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return false;
  }
  const normalized = String(rawValue).trim();
  const lower = normalized.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (/^\d+$/.test(normalized)) {
    return Number.parseInt(normalized, 10);
  }
  if (/^-?\d+$/.test(normalized)) {
    throw new Error(`Invalid TRUST_PROXY value: ${rawValue}`);
  }
  return normalized;
}

export function parseIntEnv(rawValue, fallback, { name, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name || "numeric"} value: ${rawValue}`);
  }
  return parsed;
}

/**
 * Validate runtime environment variables and fail fast on missing/insecure production config.
 */
export function validateEnv(rawEnv = process.env) {
  const nodeEnv = rawEnv.NODE_ENV || "development";
  const isProd = nodeEnv === "production";

  const requiredBase = ["PORT", "REDIS_URL", "POSTGRES_URL", "JWT_SECRET"];
  for (const key of requiredBase) {
    if (!rawEnv[key]) {
      throw new Error(`${key} is not defined in the environment variables`);
    }
  }

  const parsedPort = Number(rawEnv.PORT);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: ${rawEnv.PORT}`);
  }

  const trustProxy = parseTrustProxy(rawEnv.TRUST_PROXY);
  const pgPoolMax = parseIntEnv(rawEnv.PG_POOL_MAX, 20, { name: "PG_POOL_MAX", min: 1, max: 200 });
  const pgPoolIdleTimeoutMs = parseIntEnv(rawEnv.PG_POOL_IDLE_TIMEOUT_MS, 30000, {
    name: "PG_POOL_IDLE_TIMEOUT_MS",
    min: 0,
    max: 300000,
  });
  const pgPoolConnectionTimeoutMs = parseIntEnv(rawEnv.PG_POOL_CONNECTION_TIMEOUT_MS, 15000, {
    name: "PG_POOL_CONNECTION_TIMEOUT_MS",
    min: 100,
    max: 60000,
  });
  const pgStatementTimeoutMs = parseIntEnv(rawEnv.PG_STATEMENT_TIMEOUT_MS, 10000, {
    name: "PG_STATEMENT_TIMEOUT_MS",
    min: 0,
    max: 120000,
  });

  const paymentProvider = String(rawEnv.PAYMENT_PROVIDER || "mock").trim().toLowerCase();
  if (!["mock", "razorpay"].includes(paymentProvider)) {
    throw new Error(`Invalid PAYMENT_PROVIDER value: ${rawEnv.PAYMENT_PROVIDER}`);
  }

  const razorpayMode = String(rawEnv.RAZORPAY_MODE || "test").trim().toLowerCase();
  if (razorpayMode !== "test") {
    throw new Error("RAZORPAY_MODE must be 'test'; Live Mode is strictly disabled in FlashCart");
  }

  const razorpayKeyId = rawEnv.RAZORPAY_KEY_ID ? String(rawEnv.RAZORPAY_KEY_ID).trim() : "";
  const razorpayKeySecret = rawEnv.RAZORPAY_KEY_SECRET ? String(rawEnv.RAZORPAY_KEY_SECRET).trim() : "";
  const razorpayWebhookSecret = rawEnv.RAZORPAY_WEBHOOK_SECRET
    ? String(rawEnv.RAZORPAY_WEBHOOK_SECRET).trim()
    : "";
  const razorpayAutoCapture =
    rawEnv.RAZORPAY_AUTO_CAPTURE === undefined
      ? true
      : String(rawEnv.RAZORPAY_AUTO_CAPTURE).trim().toLowerCase() !== "false";

  if (razorpayKeyId.startsWith("rzp_live_")) {
    throw new Error("Live Razorpay keys (rzp_live_*) are forbidden; only rzp_test_* is permitted");
  }

  if (paymentProvider === "razorpay") {
    if (!razorpayKeyId || !razorpayKeyId.startsWith("rzp_test_")) {
      throw new Error("RAZORPAY_KEY_ID must be a Test Mode key starting with 'rzp_test_' when PAYMENT_PROVIDER=razorpay");
    }
    if (!razorpayKeySecret) {
      throw new Error("RAZORPAY_KEY_SECRET is required when PAYMENT_PROVIDER=razorpay");
    }
    if (isProd && !razorpayWebhookSecret) {
      throw new Error("RAZORPAY_WEBHOOK_SECRET is required in production when PAYMENT_PROVIDER=razorpay");
    }
  }

  const googleClientId = rawEnv.GOOGLE_CLIENT_ID ? String(rawEnv.GOOGLE_CLIENT_ID).trim() : "";
  const googleClientSecret = rawEnv.GOOGLE_CLIENT_SECRET
    ? String(rawEnv.GOOGLE_CLIENT_SECRET).trim()
    : "";
  const googleCallbackUrl = rawEnv.GOOGLE_CALLBACK_URL
    ? String(rawEnv.GOOGLE_CALLBACK_URL).trim()
    : "";
  const googleAllowedRedirectUrl = rawEnv.GOOGLE_ALLOWED_REDIRECT_URL
    ? String(rawEnv.GOOGLE_ALLOWED_REDIRECT_URL).trim()
    : "";

  const anyGoogleOAuthVarSet = Boolean(googleClientId || googleClientSecret || googleCallbackUrl);
  if (anyGoogleOAuthVarSet) {
    if (!googleClientId || !googleClientSecret || !googleCallbackUrl) {
      throw new Error(
        "GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_CALLBACK_URL must all be set together when enabling Google OAuth"
      );
    }
    let parsedCb;
    try {
      parsedCb = new URL(googleCallbackUrl);
    } catch {
      throw new Error("GOOGLE_CALLBACK_URL must be a valid http/https URL");
    }
    if (!["http:", "https:"].includes(parsedCb.protocol)) {
      throw new Error("GOOGLE_CALLBACK_URL must use http or https protocol");
    }
  }

  if (googleAllowedRedirectUrl) {
    const allowedEntries = googleAllowedRedirectUrl
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const entry of allowedEntries) {
      let parsedRedirect;
      try {
        parsedRedirect = new URL(entry);
      } catch {
        throw new Error(`Invalid GOOGLE_ALLOWED_REDIRECT_URL entry: ${entry}`);
      }
      if (!["http:", "https:"].includes(parsedRedirect.protocol)) {
        throw new Error(`GOOGLE_ALLOWED_REDIRECT_URL must use http or https protocol: ${entry}`);
      }
    }
  }

  if (isProd) {
    const requiredProdSecrets = [
      "OTP_PEPPER",
      "OTP_ENCRYPTION_KEY",
      "ADMIN_KEY",
      "PAYMENT_WEBHOOK_SECRET",
      "SMTP_HOST",
      "SMTP_USER",
      "SMTP_PASSWORD",
      "MAIL_FROM",
    ];
    for (const key of requiredProdSecrets) {
      if (!rawEnv[key]) {
        throw new Error(`${key} must be configured when NODE_ENV=production`);
      }
    }

    for (const [key, devDefault] of Object.entries(DEV_DEFAULTS)) {
      if (rawEnv[key] === devDefault) {
        throw new Error(`${key} cannot use development fallback secret in production`);
      }
    }

    if (String(rawEnv.JWT_SECRET).length < 16) {
      throw new Error("JWT_SECRET must be at least 16 characters in production");
    }
  }

  return {
    NODE_ENV: nodeEnv,
    PORT: parsedPort || 3001,
    REDIS_URL: rawEnv.REDIS_URL || "redis://localhost:6379",
    POSTGRES_URL: rawEnv.POSTGRES_URL,
    JWT_SECRET: rawEnv.JWT_SECRET || DEV_DEFAULTS.JWT_SECRET,
    OTP_PEPPER: rawEnv.OTP_PEPPER || DEV_DEFAULTS.OTP_PEPPER,
    OTP_ENCRYPTION_KEY: rawEnv.OTP_ENCRYPTION_KEY || DEV_DEFAULTS.OTP_ENCRYPTION_KEY,
    ADMIN_KEY: rawEnv.ADMIN_KEY || (isProd ? undefined : DEV_DEFAULTS.ADMIN_KEY),
    PAYMENT_WEBHOOK_SECRET:
      rawEnv.PAYMENT_WEBHOOK_SECRET || (isProd ? undefined : DEV_DEFAULTS.PAYMENT_WEBHOOK_SECRET),
    SMTP_HOST: rawEnv.SMTP_HOST,
    SMTP_PORT: Number(rawEnv.SMTP_PORT || 587),
    SMTP_USER: rawEnv.SMTP_USER,
    SMTP_PASSWORD: rawEnv.SMTP_PASSWORD,
    MAIL_FROM: rawEnv.MAIL_FROM,
    CORS_ORIGIN:
      rawEnv.CORS_ORIGIN ||
      (isProd ? "" : "http://localhost:5173,http://127.0.0.1:5173"),
    TRUST_PROXY: trustProxy,
    PG_POOL_MAX: pgPoolMax,
    PG_POOL_IDLE_TIMEOUT_MS: pgPoolIdleTimeoutMs,
    PG_POOL_CONNECTION_TIMEOUT_MS: pgPoolConnectionTimeoutMs,
    PG_STATEMENT_TIMEOUT_MS: pgStatementTimeoutMs,
    PAYMENT_PROVIDER: paymentProvider,
    RAZORPAY_MODE: razorpayMode,
    RAZORPAY_KEY_ID: razorpayKeyId,
    RAZORPAY_KEY_SECRET: razorpayKeySecret,
    RAZORPAY_WEBHOOK_SECRET: razorpayWebhookSecret,
    RAZORPAY_AUTO_CAPTURE: razorpayAutoCapture,
    GOOGLE_CLIENT_ID: googleClientId,
    GOOGLE_CLIENT_SECRET: googleClientSecret,
    GOOGLE_CALLBACK_URL: googleCallbackUrl,
    GOOGLE_ALLOWED_REDIRECT_URL:
      googleAllowedRedirectUrl || (isProd ? "" : "http://localhost:5173"),
  };
}

const config = validateEnv(process.env);
export default config;
