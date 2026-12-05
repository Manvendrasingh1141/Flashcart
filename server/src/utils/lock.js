import crypto from "node:crypto";
import redis from "../configs/redis.js";

/**
 * Distributed Mutex Lock Utility using Redis
 * 
 * Provides safe lock acquisition and release to prevent cache stampedes:
 * - Atomic acquisition: SET key identifier NX PX ttlMs
 * - Safe release: Atomic Lua script checking lock ownership before DEL
 */

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
`;

export const acquireLock = async (lockKey, ttlMs = 3000) => {
    const lockIdentifier = crypto.randomUUID();
    try {
        const result = await redis.set(lockKey, lockIdentifier, "PX", ttlMs, "NX");
        if (result === "OK") {
            return {
                acquired: true,
                identifier: lockIdentifier
            };
        }
        return {
            acquired: false,
            identifier: null
        };
    } catch (error) {
        console.error("Lock acquisition error:", error.message);
        return {
            acquired: false,
            identifier: null,
            error
        };
    }
};

export const releaseLock = async (lockKey, lockIdentifier) => {
    if (!lockIdentifier) return false;
    try {
        const result = await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockIdentifier);
        return result === 1;
    } catch (error) {
        console.error("Lock release error:", error.message);
        return false;
    }
};
