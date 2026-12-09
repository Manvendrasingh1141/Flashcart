import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const CLIENT_ROOT = path.resolve(import.meta.dirname, "..");

function walkFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

test("Step 60 — Client Security & Secret Hygiene", async (t) => {
  await t.test("client/.env.example exposes zero server-side secrets", () => {
    const envExample = fs.readFileSync(path.join(CLIENT_ROOT, ".env.example"), "utf8");
    for (const forbidden of [
      "JWT_SECRET",
      "ADMIN_KEY",
      "PAYMENT_WEBHOOK_SECRET",
      "OTP_PEPPER",
      "OTP_ENCRYPTION_KEY",
      "POSTGRES_URL",
      "REDIS_URL",
      "SMTP_PASSWORD",
      "RAZORPAY_KEY_SECRET",
      "RAZORPAY_WEBHOOK_SECRET",
    ]) {
      assert.strictEqual(
        envExample.includes(`${forbidden}=`),
        false,
        `Forbidden secret assignment found in client/.env.example: ${forbidden}`
      );
    }
  });

  await t.test("client/src contains zero unsafe DOM/storage token/webhook secret patterns", () => {
    const srcFiles = walkFiles(path.join(CLIENT_ROOT, "src"));
    for (const file of srcFiles) {
      const text = fs.readFileSync(file, "utf8");
      assert.strictEqual(text.includes("dangerouslySetInnerHTML"), false, file);
      assert.strictEqual(text.includes("x-admin-key"), false, file);
      assert.strictEqual(text.includes("x-webhook-signature"), false, file);
      assert.strictEqual(text.includes("x-razorpay-signature"), false, file);
      assert.strictEqual(text.includes("RAZORPAY_KEY_SECRET"), false, file);
      assert.strictEqual(text.includes("RAZORPAY_WEBHOOK_SECRET"), false, file);
      assert.strictEqual(text.includes("rzp_live_"), false, file);
      assert.strictEqual(text.includes("localStorage.setItem(\"refreshToken\""), false, file);
      assert.strictEqual(text.includes("localStorage.setItem(\"accessToken\""), false, file);
    }
  });
});
