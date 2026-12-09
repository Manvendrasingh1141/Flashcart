import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateEnv, parseTrustProxy } from "../../src/configs/env.js";
import { timingSafeSignatureEqual } from "../../src/adapters/payment-gateway.adapter.js";
import { MIGRATION_ORDER } from "../../scripts/migrate.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(SERVER_ROOT, "..");

test("Deployment & Environment Readiness (Unit Tests)", async (t) => {
  const validProdEnv = {
    NODE_ENV: "production",
    PORT: "8080",
    REDIS_URL: "redis://redis:6379",
    POSTGRES_URL: "postgresql://prod_user:strong_pw@postgres:5432/flashcart",
    JWT_SECRET: "prod_super_secure_jwt_secret_123456",
    OTP_PEPPER: "prod_super_secure_pepper_abcdef_123456",
    OTP_ENCRYPTION_KEY: "prod_super_secure_aes_key_base64_123456",
    ADMIN_KEY: "prod_super_secure_admin_key_123456",
    PAYMENT_WEBHOOK_SECRET: "prod_whsec_live_secret_123456",
    SMTP_HOST: "smtp.sendgrid.net",
    SMTP_PORT: "587",
    SMTP_USER: "apikey",
    SMTP_PASSWORD: "sg_live_password",
    MAIL_FROM: "noreply@flashcart.com",
  };

  await t.test("should accept strictly configured production environment", () => {
    const parsed = validateEnv(validProdEnv);
    assert.strictEqual(parsed.NODE_ENV, "production");
    assert.strictEqual(parsed.PORT, 8080);
    assert.strictEqual(parsed.ADMIN_KEY, validProdEnv.ADMIN_KEY);
  });

  await t.test("should reject missing mandatory secrets when NODE_ENV=production", () => {
    const missingAdmin = { ...validProdEnv };
    delete missingAdmin.ADMIN_KEY;
    assert.throws(() => validateEnv(missingAdmin), /ADMIN_KEY must be configured/);

    const missingWebhook = { ...validProdEnv };
    delete missingWebhook.PAYMENT_WEBHOOK_SECRET;
    assert.throws(() => validateEnv(missingWebhook), /PAYMENT_WEBHOOK_SECRET must be configured/);
  });

  await t.test("should reject development fallback secrets when NODE_ENV=production", () => {
    const usingDevAdmin = { ...validProdEnv, ADMIN_KEY: "test-admin-secret" };
    assert.throws(() => validateEnv(usingDevAdmin), /cannot use development fallback secret/);

    const usingDevWebhook = { ...validProdEnv, PAYMENT_WEBHOOK_SECRET: "mock_whsec_secret_123" };
    assert.throws(() => validateEnv(usingDevWebhook), /cannot use development fallback secret/);
  });

  await t.test("should reject invalid TCP port numbers", () => {
    assert.throws(() => validateEnv({ ...validProdEnv, PORT: "99999" }), /Invalid PORT value/);
  });

  await t.test("should parse TRUST_PROXY safely across boolean, numeric hop count, and subnet modes", () => {
    assert.strictEqual(parseTrustProxy(undefined), false);
    assert.strictEqual(parseTrustProxy("false"), false);
    assert.strictEqual(parseTrustProxy("true"), true);
    assert.strictEqual(parseTrustProxy("1"), 1);
    assert.strictEqual(parseTrustProxy("loopback"), "loopback");
    assert.throws(() => parseTrustProxy("-1"), /Invalid TRUST_PROXY value/);

    const validEnvWithProxy = validateEnv({ ...validProdEnv, TRUST_PROXY: "1" });
    assert.strictEqual(validEnvWithProxy.TRUST_PROXY, 1);
  });

  await t.test("should verify HMAC signatures in constant time and reject mismatched lengths", () => {
    assert.strictEqual(timingSafeSignatureEqual("abcd1234", "ABCD1234"), true);
    assert.strictEqual(timingSafeSignatureEqual("abcd1234", "abcd1235"), false);
    assert.strictEqual(timingSafeSignatureEqual("short", "abcd1234"), false);
    assert.strictEqual(timingSafeSignatureEqual(null, "abcd1234"), false);
  });

  await t.test("should include every relational schema SQL file in ordered migration list", () => {
    const schemaDir = path.join(SERVER_ROOT, "src/schema");
    const discovered = [];
    const walk = (dir, prefix = "") => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
        } else if (entry.name.endsWith(".sql") && !entry.name.endsWith(".seed.sql")) {
          discovered.push(prefix ? `${prefix}/${entry.name}` : entry.name);
        }
      }
    };
    walk(schemaDir);

    assert.strictEqual(MIGRATION_ORDER.length, discovered.length);
    for (const file of discovered) {
      assert.ok(MIGRATION_ORDER.includes(file), `Missing schema file in MIGRATION_ORDER: ${file}`);
      assert.ok(fs.existsSync(path.join(schemaDir, file)));
    }
  });

  await t.test("should provide Dockerfile, .dockerignore, docker-compose.yml, .env.example, and CI workflow", () => {
    const dockerfile = fs.readFileSync(path.join(SERVER_ROOT, "Dockerfile"), "utf8");
    assert.match(dockerfile, /FROM node:22-alpine AS deps/);
    assert.match(dockerfile, /USER node/);
    assert.match(dockerfile, /HEALTHCHECK/);

    assert.ok(fs.existsSync(path.join(SERVER_ROOT, ".dockerignore")));
    assert.ok(fs.existsSync(path.join(SERVER_ROOT, ".env.example")));
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ".github/workflows/ci.yml")));

    const compose = fs.readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
    assert.match(compose, /--appendonly/);
    assert.match(compose, /service_healthy/);
    assert.match(compose, /ENABLE_BACKGROUND_WORKERS: "true"/);
  });
});
