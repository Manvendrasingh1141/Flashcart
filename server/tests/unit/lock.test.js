import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { acquireLock, releaseLock } from "../../src/utils/lock.js";
import redis from "../../src/configs/redis.js";

describe("Distributed Lock Utility (Unit & Integration Tests)", () => {
    const testLockKey = `lock:test:${Date.now()}`;

    after(async () => {
        await redis.del(testLockKey);
        await redis.quit();
    });

    it("should acquire lock when free", async () => {
        const lock = await acquireLock(testLockKey, 3000);
        assert.equal(lock.acquired, true);
        assert.ok(typeof lock.identifier === "string");

        // Cleanup
        const released = await releaseLock(testLockKey, lock.identifier);
        assert.equal(released, true);
    });

    it("should prevent concurrent acquisition of the same key", async () => {
        const lock1 = await acquireLock(testLockKey, 3000);
        assert.equal(lock1.acquired, true);

        // Immediate second attempt must fail
        const lock2 = await acquireLock(testLockKey, 3000);
        assert.equal(lock2.acquired, false);
        assert.equal(lock2.identifier, null);

        // Release lock1
        await releaseLock(testLockKey, lock1.identifier);

        // Now lock can be acquired again
        const lock3 = await acquireLock(testLockKey, 3000);
        assert.equal(lock3.acquired, true);
        await releaseLock(testLockKey, lock3.identifier);
    });

    it("should reject release if lock identifier does not match", async () => {
        const lock = await acquireLock(testLockKey, 3000);
        assert.equal(lock.acquired, true);

        // Wrong identifier attempts release
        const badRelease = await releaseLock(testLockKey, "wrong-uuid-identifier");
        assert.equal(badRelease, false);

        // Verify lock is still held
        const checkAcquire = await acquireLock(testLockKey, 3000);
        assert.equal(checkAcquire.acquired, false);

        // Proper release
        const goodRelease = await releaseLock(testLockKey, lock.identifier);
        assert.equal(goodRelease, true);
    });
});
