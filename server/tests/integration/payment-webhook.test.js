import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "crypto";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { defaultPaymentGateway } from "../../src/adapters/payment-gateway.adapter.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Payment Webhook Ingestion & Idempotency (Integration Tests)", async (t) => {
  let server;
  let baseUrl;
  const createdEventIds = [];

  t.before(async () => {
    // Start test server
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  t.after(async () => {
    if (createdEventIds.length > 0) {
      await pool.query(
        `DELETE FROM processed_webhooks WHERE event_id = ANY($1::varchar[])`,
        [createdEventIds]
      );
    }
    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should successfully ingest and process a valid payment webhook with HMAC signature", async () => {
    const eventId = `evt_test_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      id: eventId,
      type: "payment_intent.succeeded",
      provider: "mock",
      data: {
        payment_intent_id: "pi_mock_12345",
        amount: "599.00",
        currency: "INR",
      },
    };
    const payloadString = JSON.stringify(payload);
    const signature = defaultPaymentGateway.generateTestSignature(payloadString);

    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payloadString,
    });

    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.received, true);
    assert.strictEqual(body.status, "processed");
    assert.strictEqual(body.event_id, eventId);

    // Verify persisted in processed_webhooks
    const dbRes = await pool.query(
      `SELECT * FROM processed_webhooks WHERE event_id = $1`,
      [eventId]
    );
    assert.strictEqual(dbRes.rowCount, 1);
    assert.strictEqual(dbRes.rows[0].event_type, "payment_intent.succeeded");
  });

  await t.test("should idempotently handle duplicate webhook deliveries without re-processing", async () => {
    const eventId = `evt_dup_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: "pi_mock_dup_999",
        amount: "899.00",
      },
    };
    const payloadString = JSON.stringify(payload);
    const signature = defaultPaymentGateway.generateTestSignature(payloadString);

    // 1. First delivery
    const res1 = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payloadString,
    });
    const body1 = await res1.json();
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(body1.status, "processed");

    // 2. Duplicate retry delivery
    const res2 = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: payloadString,
    });
    const body2 = await res2.json();
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(body2.received, true);
    assert.strictEqual(body2.status, "duplicate_skipped");
    assert.strictEqual(body2.event_id, eventId);
  });

  await t.test("should reject webhook with invalid or tampered signature (401 Unauthorized)", async () => {
    const payload = {
      id: `evt_invalid_${crypto.randomUUID()}`,
      type: "payment_intent.succeeded",
    };
    const payloadString = JSON.stringify(payload);
    const fakeSignature = "invalid_tampered_hmac_signature";

    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": fakeSignature,
      },
      body: payloadString,
    });

    const body = await res.json();
    assert.strictEqual(res.status, 401);
    assert.strictEqual(body.error.code, "INVALID_WEBHOOK_SIGNATURE");
  });

  await t.test("should reject webhook with missing signature header (400 Bad Request)", async () => {
    const payload = {
      id: `evt_nosig_${crypto.randomUUID()}`,
      type: "payment_intent.succeeded",
    };

    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const body = await res.json();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.error.code, "WEBHOOK_SIGNATURE_REQUIRED");
  });

  await t.test("should verify signature over untouched raw wire bytes (pretty-printed JSON with whitespace)", async () => {
    const eventId = `evt_raw_${crypto.randomUUID()}`;
    createdEventIds.push(eventId);

    const payload = {
      z_key: "preserve-key-order",
      id: eventId,
      type: "payment_intent.succeeded",
      data: {
        payment_intent_id: "pi_mock_raw_bytes",
        amount: "199.00",
      },
    };
    // Formatted JSON bytes differ from compact JSON.stringify(req.body)
    const rawWireString = JSON.stringify(payload, null, 2) + "\n";
    const signature = defaultPaymentGateway.generateTestSignature(rawWireString);

    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": signature,
      },
      body: rawWireString,
    });

    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.status, "processed");
    assert.strictEqual(body.event_id, eventId);
  });

  await t.test("should reject malformed JSON with invalid signature as 401 before JSON parsing", async () => {
    const res = await fetch(`${baseUrl}/api/v1/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Signature": "deadbeef",
      },
      body: "{not valid json",
    });

    const body = await res.json();
    assert.strictEqual(res.status, 401);
    assert.strictEqual(body.error.code, "INVALID_WEBHOOK_SIGNATURE");
  });
});
