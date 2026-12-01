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
  };
}

const config = validateEnv(process.env);
export default config;
