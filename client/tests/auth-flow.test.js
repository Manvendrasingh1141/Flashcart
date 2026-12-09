import test from "node:test";
import assert from "node:assert/strict";
import {
  validateEmail,
  validateFullName,
  validateOtp,
  validatePassword,
  validatePasswordResetForm,
  validateRegisterForm,
  validateLoginForm,
  sanitizeAppRedirectPath,
} from "../src/utils/validation.js";
import { ApiError, getActionableErrorMessage, getOAuthErrorMessage } from "../src/utils/errors.js";
import { authApi } from "../src/api/auth.api.js";
import { createApiClient } from "../src/api/client.js";

test("Step 49 — Auth Form Validation Rules", async (t) => {
  await t.test("validateRegisterForm rejects empty, overly long UTF-8 passwords (>72 bytes), and malformed emails", () => {
    const emptyErrs = validateRegisterForm({ full_name: "", email: "bad", password: "short" });
    assert.ok(emptyErrs.full_name);
    assert.ok(emptyErrs.email);
    assert.ok(emptyErrs.password);

    // 19 4-byte emoji characters = 76 UTF-8 bytes (> 72 bcrypt limit)
    const tooHeavyUtf8 = "🚀".repeat(19);
    const pwdErr = validatePassword(tooHeavyUtf8, { requireMinLength: true });
    assert.match(pwdErr, /72 UTF-8 bytes/);

    assert.strictEqual(validateFullName("A".repeat(121)) !== null, true);
    assert.strictEqual(validateEmail("a".repeat(250) + "@x.com") !== null, true);
  });

  await t.test("validateOtp enforces exact 6 digits", () => {
    assert.strictEqual(validateOtp("123456"), null);
    assert.ok(validateOtp("12345"));
    assert.ok(validateOtp("12ab56"));
  });

  await t.test("validateLoginForm accepts existing active credentials", () => {
    const errs = validateLoginForm({ email: "shopper@flashcart.com", password: "ValidPassword1!" });
    assert.deepStrictEqual(errs, {});
  });
});

test("Step 76 — Password Reset, OAuth Error Mapping, and Redirect Allowlist", async (t) => {
  await t.test("validatePasswordResetForm enforces min length, UTF-8 byte cap, and confirmation match", () => {
    const mismatch = validatePasswordResetForm({
      newPassword: "StrongPassword1!",
      confirmPassword: "DifferentPassword1!",
    });
    assert.ok(mismatch.confirmPassword);
    assert.strictEqual(mismatch.newPassword, undefined);

    const shortErrs = validatePasswordResetForm({
      newPassword: "short",
      confirmPassword: "",
    });
    assert.ok(shortErrs.newPassword);
    assert.ok(shortErrs.confirmPassword);

    assert.deepStrictEqual(
      validatePasswordResetForm({
        newPassword: "StrongPassword1!",
        confirmPassword: "StrongPassword1!",
      }),
      {}
    );
  });

  await t.test("sanitizeAppRedirectPath only allows clean relative in-app paths", () => {
    assert.strictEqual(sanitizeAppRedirectPath("/checkout?step=1"), "/checkout?step=1");
    assert.strictEqual(sanitizeAppRedirectPath("/account"), "/account");
    assert.strictEqual(sanitizeAppRedirectPath("https://evil.example/phish"), "/");
    assert.strictEqual(sanitizeAppRedirectPath("//evil.example"), "/");
    assert.strictEqual(sanitizeAppRedirectPath("/\\evil.example"), "/");
    assert.strictEqual(sanitizeAppRedirectPath("/bad\r\nHeader: 1"), "/");
    assert.strictEqual(sanitizeAppRedirectPath("", "/account"), "/account");
  });

  await t.test("getOAuthErrorMessage and getActionableErrorMessage map Step 74-75 backend codes", () => {
    assert.match(getOAuthErrorMessage("OAUTH_CANCELLED"), /cancelled/i);
    assert.match(getOAuthErrorMessage("ACCOUNT_LINK_REQUIRED"), /Account Settings/i);
    assert.match(getOAuthErrorMessage("GOOGLE_OAUTH_NOT_CONFIGURED"), /not configured/i);
    assert.match(getOAuthErrorMessage("UNKNOWN_CODE"), /try again/i);

    assert.match(
      getActionableErrorMessage(
        new ApiError({ status: 400, code: "INVALID_RESET_GRANT", message: "fallback" })
      ),
      /expired or was already used/i
    );
    assert.match(
      getActionableErrorMessage({
        response: {
          status: 429,
          data: { error: { code: "OTP_ATTEMPTS_EXCEEDED", message: "fallback" } },
        },
      }),
      /Too many invalid/i
    );
    assert.match(
      getActionableErrorMessage({
        response: {
          status: 400,
          data: { error: { code: "PASSWORD_UNCHANGED", message: "fallback" } },
        },
      }),
      /differs from your current password/i
    );
  });

  await t.test("authApi.getGoogleAuthUrl builds safe server OAuth authorization URL", () => {
    assert.strictEqual(
      authApi.getGoogleAuthUrl({ redirectTo: "/checkout" }),
      "/api/auth/google?redirect=%2Fcheckout"
    );
    assert.strictEqual(
      authApi.getGoogleAuthUrl({ redirectTo: "https://attacker.example" }),
      "/api/auth/google?redirect=%2F"
    );
  });

  await t.test("password-reset 401 errors skip /api/auth/refresh-token loops cleanly", async () => {
    let refreshAttempted = false;
    const { client } = createApiClient({
      adapter: async (config) => {
        if (config.url === "/api/auth/refresh-token") {
          refreshAttempted = true;
        }
        if (config.url === "/api/auth/password/verify-otp") {
          throw {
            config,
            response: {
              status: 401,
              data: { error: { code: "OTP_INVALID", message: "Invalid code" } },
            },
          };
        }
        throw new Error(`Unexpected call to ${config.url}`);
      },
    });
    await assert.rejects(
      () => client.post("/api/auth/password/verify-otp", { email: "a@b.com", otp: "000000" }),
      (err) => err instanceof ApiError && err.code === "OTP_INVALID"
    );
    assert.strictEqual(refreshAttempted, false);
  });
});
