import test from "node:test";
import assert from "node:assert/strict";
import { formatCurrency, formatCountdown } from "../src/utils/format.js";

test("Step 47 — Formatters", async (t) => {
  await t.test("formatCurrency formats INR amounts cleanly", () => {
    const out = formatCurrency("7999.00", "INR");
    assert.ok(out.includes("7,999.00"));
  });

  await t.test("formatCountdown formats MM:SS and HH:MM:SS cleanly", () => {
    assert.strictEqual(formatCountdown(299000), "04:59");
    assert.strictEqual(formatCountdown(3661000), "01:01:01");
    assert.strictEqual(formatCountdown(-500), "00:00");
  });
});
