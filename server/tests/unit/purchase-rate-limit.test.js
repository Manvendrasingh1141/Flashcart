import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { userPurchaseRateLimiter, saleGlobalRateLimiter } from "../../src/middlewares/rate-limit.middleware.js";
import redis from "../../src/configs/redis.js";

describe("Sale-Specific Purchase Velocity Limiter (Unit Tests)", () => {
    const testUserId = `user_bot_${Date.now()}`;
    const testSaleId = "sale-101";

    after(async () => {
        const keys = await redis.keys("flashcart:ratelimit:sale_*");
        if (keys.length > 0) {
            await redis.del(...keys);
        }
        await redis.quit();
    });

    it("should allow up to 2 purchase attempts and throttle the 3rd attempt from the same user", async () => {
        const req = {
            user: { user_id: testUserId },
            params: { saleId: testSaleId }
        };

        const makePurchaseAttempt = async () => {
            let status = 200;
            let body = null;
            let calledNext = false;
            const res = {
                setHeader() {},
                status(code) { status = code; return this; },
                json(data) { body = data; return this; }
            };

            await userPurchaseRateLimiter(req, res, () => { calledNext = true; });
            return { status, calledNext, body };
        };

        // 1st attempt -> OK
        const att1 = await makePurchaseAttempt();
        assert.equal(att1.calledNext, true);
        assert.equal(att1.status, 200);

        // 2nd attempt -> OK
        const att2 = await makePurchaseAttempt();
        assert.equal(att2.calledNext, true);
        assert.equal(att2.status, 200);

        // 3rd rapid attempt -> Throttled with HTTP 429!
        const att3 = await makePurchaseAttempt();
        assert.equal(att3.calledNext, false);
        assert.equal(att3.status, 429);
        assert.equal(att3.body.error.code, "RATE_LIMIT_EXCEEDED");
    });

    it("should not block a different user when one user is rate-limited", async () => {
        const reqDifferentUser = {
            user: { user_id: `user_innocent_${Date.now()}` },
            params: { saleId: testSaleId }
        };

        let status = 200;
        let calledNext = false;
        const res = {
            setHeader() {},
            status(code) { status = code; return this; },
            json() { return this; }
        };

        await userPurchaseRateLimiter(reqDifferentUser, res, () => { calledNext = true; });
        assert.equal(calledNext, true);
        assert.equal(status, 200);
    });

    it("should refill purchase tokens over time", async () => {
        // Wait 2.1 seconds for 1 token to refill (refill rate = 0.5 tokens/sec)
        await new Promise((r) => setTimeout(r, 2100));

        const req = {
            user: { user_id: testUserId },
            params: { saleId: testSaleId }
        };

        let status = 200;
        let calledNext = false;
        const res = {
            setHeader() {},
            status(code) { status = code; return this; },
            json() { return this; }
        };

        await userPurchaseRateLimiter(req, res, () => { calledNext = true; });
        assert.equal(calledNext, true);
        assert.equal(status, 200);
    });
});
