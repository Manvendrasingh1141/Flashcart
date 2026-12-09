import test from "node:test";
import assert from "node:assert/strict";
import { AxiosError } from "axios";
import { createApiClient } from "../src/api/client.js";
import { ApiError, normalizeApiError, getActionableErrorMessage } from "../src/utils/errors.js";

function makeAxiosResponseError(config, status, data, headers = {}) {
  const response = { status, statusText: "", headers, config, data };
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, null, response);
}

test("Step 48 — Error Normalizer & Single-Flight Refresh Queue", async (t) => {
  await t.test("normalizeApiError handles v1 error envelope, auth { message }, 429 Retry-After, network, and cancellation", () => {
    const v1Err = normalizeApiError(
      makeAxiosResponseError({}, 409, {
        success: false,
        error: { code: "SOLD_OUT", message: "No stock remaining" },
      })
    );
    assert.ok(v1Err instanceof ApiError);
    assert.strictEqual(v1Err.status, 409);
    assert.strictEqual(v1Err.code, "SOLD_OUT");
    assert.match(getActionableErrorMessage(v1Err), /sold out/i);

    const authErr = normalizeApiError(
      makeAxiosResponseError({}, 403, {
        message: "Please activate your account",
        accountStatus: "pending_verification",
      })
    );
    assert.strictEqual(authErr.status, 403);
    assert.strictEqual(authErr.accountStatus, "pending_verification");
    assert.match(getActionableErrorMessage(authErr), /6-digit code/i);

    const rateErr = normalizeApiError(
      makeAxiosResponseError(
        {},
        429,
        { success: false, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests", retryAfterSeconds: 9 } },
        { "retry-after": "9" }
      )
    );
    assert.strictEqual(rateErr.code, "RATE_LIMIT_EXCEEDED");
    assert.strictEqual(rateErr.retryAfterSeconds, 9);
    assert.match(getActionableErrorMessage(rateErr), /9s/);

    const netErr = normalizeApiError(new AxiosError("Network Error", "ERR_NETWORK", {}));
    assert.strictEqual(netErr.isNetworkError, true);
    assert.strictEqual(netErr.code, "NETWORK_ERROR");

    const cancelErr = normalizeApiError({ name: "CanceledError", code: "ERR_CANCELED" });
    assert.strictEqual(cancelErr.isCancelled, true);
    assert.strictEqual(cancelErr.code, "REQUEST_CANCELLED");
  });

  await t.test("coalesces 5 concurrent 401 failures into a single POST /api/auth/refresh-token and replays all requests", async () => {
    let refreshCount = 0;
    let protectedCallCount = 0;

    const mockAdapter = async (config) => {
      if (config.url === "/api/auth/refresh-token") {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: 200,
          statusText: "OK",
          headers: {},
          config,
          data: { accessToken: "fresh-jwt-token", user: { id: "u1", email: "buyer@flashcart.com", is_admin: false } },
        };
      }

      protectedCallCount += 1;
      if (config.headers?.Authorization === "Bearer stale-jwt-token") {
        throw makeAxiosResponseError(config, 401, { message: "Expired access token" });
      }
      if (config.headers?.Authorization === "Bearer fresh-jwt-token") {
        return {
          status: 200,
          statusText: "OK",
          headers: {},
          config,
          data: { ok: true, path: config.url },
        };
      }

      throw makeAxiosResponseError(config, 401, { message: "Unauthorized" });
    };

    let refreshedUser = null;
    const { client, setAccessToken, getAccessToken, setAuthCallbacks } = createApiClient({
      adapter: mockAdapter,
    });

    setAuthCallbacks({
      onSessionRefreshed: (payload) => {
        refreshedUser = payload.user;
      },
    });
    setAccessToken("stale-jwt-token");

    const results = await Promise.all([
      client.get("/api/v1/orders?page=1"),
      client.get("/api/v1/orders?page=2"),
      client.get("/api/auth/me"),
      client.get("/api/v1/checkout/ord-1"),
      client.get("/api/v1/checkout/ord-2"),
    ]);

    assert.strictEqual(refreshCount, 1);
    assert.strictEqual(protectedCallCount, 10);
    assert.strictEqual(getAccessToken(), "fresh-jwt-token");
    assert.strictEqual(refreshedUser?.email, "buyer@flashcart.com");
    assert.strictEqual(results.every((r) => r.data.ok === true), true);
  });

  await t.test("clears access token and triggers onSessionExpired when refresh fails, without looping login 401", async () => {
    let refreshCount = 0;
    let expiredCalled = 0;

    const mockAdapter = async (config) => {
      if (config.url === "/api/auth/refresh-token") {
        refreshCount += 1;
        throw makeAxiosResponseError(config, 401, { message: "Session expired" });
      }
      throw makeAxiosResponseError(config, 401, { message: "Invalid credentials" });
    };

    const { client, setAccessToken, getAccessToken, setAuthCallbacks, refreshSessionSingleFlight } =
      createApiClient({
        adapter: mockAdapter,
      });
    setAuthCallbacks({
      onSessionExpired: () => {
        expiredCalled += 1;
      },
    });

    // 1. Login 401 must NEVER invoke refresh-token
    await assert.rejects(
      () => client.post("/api/auth/login", { email: "x@y.com", password: "wrong" }),
      (err) => err instanceof ApiError && err.status === 401
    );
    assert.strictEqual(refreshCount, 0);

    // 2. Silent bootstrap refresh 401 (notifyOnFailure: false) must NOT trigger onSessionExpired
    await assert.rejects(
      () => refreshSessionSingleFlight({ notifyOnFailure: false }),
      (err) => err instanceof ApiError && err.status === 401
    );
    assert.strictEqual(refreshCount, 1);
    assert.strictEqual(expiredCalled, 0);

    // 3. Protected 401 -> refresh 401 -> clears token & notifies session expired
    setAccessToken("stale-token");
    await assert.rejects(
      () => client.get("/api/auth/me"),
      (err) => err instanceof ApiError && err.status === 401
    );
    assert.strictEqual(refreshCount, 2);
    assert.strictEqual(expiredCalled, 1);
    assert.strictEqual(getAccessToken(), null);
  });
});
