import test from "node:test";
import assert from "node:assert/strict";
import { createApiClient } from "../src/api/client.js";
import { generateIdempotencyKey } from "../src/api/checkout.api.js";
import {
  CHECKOUT_HOLD_STORAGE_KEY,
  createReservationHoldRecord,
  isOrderPendingWithinWindow,
  loadCheckoutHold,
  saveCheckoutHold,
} from "../src/utils/checkout.js";
import { getActionableErrorMessage } from "../src/utils/errors.js";

test("Step 53 — Checkout Hold, Window & Idempotency", async (t) => {
  await t.test("isOrderPendingWithinWindow validates status and server expires_at", () => {
    const now = Date.parse("2026-12-02T10:00:00Z");
    assert.strictEqual(
      isOrderPendingWithinWindow(
        { status: "pending_payment", expires_at: "2026-12-02T10:05:00Z" },
        now
      ),
      true
    );
    assert.strictEqual(
      isOrderPendingWithinWindow(
        { status: "pending_payment", expires_at: "2026-12-02T09:59:59Z" },
        now
      ),
      false
    );
    assert.strictEqual(
      isOrderPendingWithinWindow(
        { status: "paid", expires_at: "2026-12-02T10:05:00Z" },
        now
      ),
      false
    );
  });

  await t.test("saveCheckoutHold and loadCheckoutHold persist and clear reservation hold cleanly", () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
      removeItem: (k) => map.delete(k),
    };

    const record = createReservationHoldRecord({
      reservation: { reservation_id: "resv-1", expires_at: "2026-12-02T10:05:00Z" },
      idempotencyKey: generateIdempotencyKey(),
    });
    assert.ok(record.idempotencyKey.length >= 8);

    saveCheckoutHold(record, storage);
    assert.strictEqual(map.has(CHECKOUT_HOLD_STORAGE_KEY), true);
    assert.deepStrictEqual(loadCheckoutHold(storage), record);

    saveCheckoutHold(null, storage);
    assert.strictEqual(loadCheckoutHold(storage), null);
  });

  await t.test("checkout request preserves Idempotency-Key across retry and maps concurrent reservation errors", async () => {
    const seenKeys = [];
    const { client, setAccessToken } = createApiClient({
      adapter: async (config) => {
        seenKeys.push(config.headers["Idempotency-Key"]);
        return {
          status: 201,
          statusText: "Created",
          headers: {},
          config,
          data: { success: true, data: { order: { id: "ord-123", status: "pending_payment" } } },
        };
      },
    });
    setAccessToken("jwt-token");

    const idempotencyKey = generateIdempotencyKey();
    await client.post(
      "/api/v1/checkout",
      { reservation_id: "resv-1" },
      { headers: { "Idempotency-Key": idempotencyKey } }
    );
    await client.post(
      "/api/v1/checkout",
      { reservation_id: "resv-1" },
      { headers: { "Idempotency-Key": idempotencyKey } }
    );

    assert.deepStrictEqual(seenKeys, [idempotencyKey, idempotencyKey]);
    assert.match(
      getActionableErrorMessage({
        response: {
          status: 409,
          data: { success: false, error: { code: "CONCURRENT_RESERVATION_EXISTS", message: "dup" } },
        },
      }),
      /active reservation or unpaid order/i
    );
  });
});
