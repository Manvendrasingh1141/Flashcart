import test from "node:test";
import assert from "node:assert/strict";
import { withTransaction, POSTGRES_DEADLOCK_SQLSTATE } from "../../src/utils/db-transaction.js";
import {
  getOrCreateReserveIdempotencyKey,
  clearReserveIdempotencyKey,
} from "../../../client/src/utils/checkout.js";

function createFakePool(actions) {
  let connectCount = 0;
  return {
    getConnectCount: () => connectCount,
    async connect() {
      const idx = connectCount++;
      const action = actions[idx];
      const queries = [];
      let released = false;

      return {
        queries,
        isReleased: () => released,
        async query(sql) {
          queries.push(sql);
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            return { rows: [], rowCount: 0 };
          }
          if (typeof action === "function") {
            return await action(sql, idx);
          }
          return { rows: [], rowCount: 0 };
        },
        release() {
          released = true;
        },
      };
    },
  };
}

test("Step 66 Unit — Deadlock 40P01 Bounded Retry & Client Idempotency Helpers", async (t) => {
  await t.test("withTransaction retries SQLSTATE 40P01 deadlocks with bounded backoff and commits cleanly", async () => {
    let attemptsSeen = 0;
    const retriesRecorded = [];

    const fakePool = createFakePool([
      () => {
        const err = new Error("deadlock detected");
        err.code = POSTGRES_DEADLOCK_SQLSTATE;
        throw err;
      },
      () => {
        const err = new Error("deadlock detected again");
        err.code = POSTGRES_DEADLOCK_SQLSTATE;
        throw err;
      },
      () => ({ rows: [{ ok: true }], rowCount: 1 }),
    ]);

    const result = await withTransaction(
      async (client, attempt) => {
        attemptsSeen = attempt + 1;
        const res = await client.query("SELECT 1");
        return res.rows[0];
      },
      {
        dbPool: fakePool,
        maxDeadlockRetries: 3,
        baseDelayMs: 2,
        maxJitterMs: 3,
        onDeadlockRetry: (err, retryAttempt) => {
          retriesRecorded.push({ code: err.code, retryAttempt });
        },
      }
    );

    assert.deepStrictEqual(result, { ok: true });
    assert.strictEqual(attemptsSeen, 3);
    assert.strictEqual(fakePool.getConnectCount(), 3);
    assert.deepStrictEqual(retriesRecorded, [
      { code: "40P01", retryAttempt: 1 },
      { code: "40P01", retryAttempt: 2 },
    ]);
  });

  await t.test("withTransaction stops after maxDeadlockRetries and does not retry non-40P01 errors", async () => {
    const deadlockPool = createFakePool([
      () => {
        const err = new Error("persistent deadlock");
        err.code = "40P01";
        throw err;
      },
      () => {
        const err = new Error("persistent deadlock");
        err.code = "40P01";
        throw err;
      },
    ]);

    await assert.rejects(
      () =>
        withTransaction(
          async (client) => {
            await client.query("SELECT 1");
          },
          { dbPool: deadlockPool, maxDeadlockRetries: 1, baseDelayMs: 1, maxJitterMs: 2 }
        ),
      (err) => err.code === "40P01"
    );
    assert.strictEqual(deadlockPool.getConnectCount(), 2);

    const uniqueErrPool = createFakePool([
      () => {
        const err = new Error("unique violation");
        err.code = "23505";
        throw err;
      },
    ]);

    await assert.rejects(
      () =>
        withTransaction(
          async (client) => {
            await client.query("INSERT INTO t VALUES (1)");
          },
          { dbPool: uniqueErrPool, maxDeadlockRetries: 3 }
        ),
      (err) => err.code === "23505"
    );
    assert.strictEqual(uniqueErrPool.getConnectCount(), 1);
  });

  await t.test("Frontend getOrCreateReserveIdempotencyKey reuses key on retry and rotates on quantity/item change", () => {
    const store = new Map();
    const memoryStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    };

    let counter = 0;
    const generator = () => `idemp-key-000${++counter}`;

    const first = getOrCreateReserveIdempotencyKey({
      saleId: "10",
      itemId: "20",
      quantity: 1,
      generator,
      storage: memoryStorage,
    });
    const retrySameAttempt = getOrCreateReserveIdempotencyKey({
      saleId: 10,
      itemId: 20,
      quantity: 1,
      generator,
      storage: memoryStorage,
    });
    assert.strictEqual(first, "idemp-key-0001");
    assert.strictEqual(retrySameAttempt, first);

    const qtyChanged = getOrCreateReserveIdempotencyKey({
      saleId: "10",
      itemId: "20",
      quantity: 2,
      generator,
      storage: memoryStorage,
    });
    assert.strictEqual(qtyChanged, "idemp-key-0002");

    const itemChanged = getOrCreateReserveIdempotencyKey({
      saleId: "10",
      itemId: "21",
      quantity: 2,
      generator,
      storage: memoryStorage,
    });
    assert.strictEqual(itemChanged, "idemp-key-0003");

    clearReserveIdempotencyKey(memoryStorage);
    const afterClear = getOrCreateReserveIdempotencyKey({
      saleId: "10",
      itemId: "21",
      quantity: 2,
      generator,
      storage: memoryStorage,
    });
    assert.strictEqual(afterClear, "idemp-key-0004");
  });
});
