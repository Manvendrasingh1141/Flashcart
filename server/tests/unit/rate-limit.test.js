import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../../src/middlewares/rate-limit.middleware.js";
import redis from "../../src/configs/redis.js";

describe("Token Bucket Rate Limiting (Unit & Middleware Tests)", () => {
    const testPrefix = `test_rl_${Date.now()}`;

    after(async () => {
        // Clean test keys in Redis
        const keys = await redis.keys(`flashcart:ratelimit:${testPrefix}:*`);
        if (keys.length > 0) {
            await redis.del(...keys);
        }
        await redis.quit();
    });

    it("should allow requests within capacity and update remaining headers", async () => {
        const limiter = createRateLimiter({
            prefix: testPrefix,
            capacity: 3,
            refillTokensPerSecond: 1,
            keyGenerator: () => "client_a"
        });

        const headers = {};
        const res = {
            setHeader(k, v) {
                headers[k] = v;
            },
            status(code) {
                this.statusCode = code;
                return this;
            },
            json(data) {
                this.body = data;
                return this;
            }
        };

        let nextCalled = false;
        await limiter({}, res, () => {
            nextCalled = true;
        });

        assert.equal(nextCalled, true);
        assert.equal(headers["X-RateLimit-Limit"], 3);
        assert.equal(headers["X-RateLimit-Remaining"], 2);
    });

    it("should enforce HTTP 429 when bucket capacity is exhausted", async () => {
        const limiter = createRateLimiter({
            prefix: testPrefix,
            capacity: 2,
            refillTokensPerSecond: 0.5,
            keyGenerator: () => "client_exhaust"
        });

        const makeReq = async () => {
            const headers = {};
            let status = 200;
            let body = null;
            let calledNext = false;
            const res = {
                setHeader(k, v) { headers[k] = v; },
                status(code) { status = code; return this; },
                json(data) { body = data; return this; }
            };
            await limiter({}, res, () => { calledNext = true; });
            return { status, calledNext, headers, body };
        };

        // 1st request -> allowed (tokens remaining = 1)
        const req1 = await makeReq();
        assert.equal(req1.calledNext, true);
        assert.equal(req1.headers["X-RateLimit-Remaining"], 1);

        // 2nd request -> allowed (tokens remaining = 0)
        const req2 = await makeReq();
        assert.equal(req2.calledNext, true);
        assert.equal(req2.headers["X-RateLimit-Remaining"], 0);

        // 3rd request -> blocked (HTTP 429)
        const req3 = await makeReq();
        assert.equal(req3.calledNext, false);
        assert.equal(req3.status, 429);
        assert.equal(req3.body.error.code, "RATE_LIMIT_EXCEEDED");
        assert.ok(req3.headers["Retry-After"] >= 1);
    });

    it("should refill tokens over time", async () => {
        const limiter = createRateLimiter({
            prefix: testPrefix,
            capacity: 2,
            refillTokensPerSecond: 10, // Fast refill: 1 token every 100ms
            keyGenerator: () => "client_refill"
        });

        const makeReq = async () => {
            let status = 200;
            let calledNext = false;
            const res = {
                setHeader() {},
                status(code) { status = code; return this; },
                json() { return this; }
            };
            await limiter({}, res, () => { calledNext = true; });
            return { status, calledNext };
        };

        // Consume both tokens
        await makeReq();
        await makeReq();

        // 3rd is blocked
        const blocked = await makeReq();
        assert.equal(blocked.status, 429);

        // Wait 250ms for refill (should generate ~2 tokens)
        await new Promise((r) => setTimeout(r, 250));

        // Now should succeed again!
        const refilled = await makeReq();
        assert.equal(refilled.calledNext, true);
        assert.equal(refilled.status, 200);
    });
});
