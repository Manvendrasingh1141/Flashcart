import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import eligibilityService from "../../src/services/purchase-eligibility.service.js";
import redis from "../../src/configs/redis.js";

describe("Per-User Purchase Limit & Eligibility (Concurrency Tests)", () => {
    const saleId = `sale_${Date.now()}`;
    const itemId = "item_phone";
    const userA = `user_scalper_${Date.now()}`;
    const userB = `user_legit_${Date.now()}`;

    after(async () => {
        const key = eligibilityService.getClaimsKey(saleId, itemId);
        await redis.del(key);
        await redis.quit();
    });

    it("should allow a single claim within max_per_user limit", async () => {
        const res = await eligibilityService.checkAndClaimPurchaseLimit({
            saleId,
            itemId,
            userId: userA,
            requestedQuantity: 1,
            maxPerUser: 1
        });

        assert.equal(res.eligible, true);
        assert.equal(res.totalClaimed, 1);
        assert.equal(res.status, "OK");
    });

    it("should reject subsequent claim attempt exceeding max_per_user", async () => {
        const res = await eligibilityService.checkAndClaimPurchaseLimit({
            saleId,
            itemId,
            userId: userA,
            requestedQuantity: 1,
            maxPerUser: 1
        });

        assert.equal(res.eligible, false);
        assert.equal(res.totalClaimed, 1);
        assert.equal(res.status, "PURCHASE_LIMIT_EXCEEDED");
    });

    it("should correctly serialize 10 concurrent claim attempts for the same user", async () => {
        const concurrentUserId = `user_burst_${Date.now()}`;

        // Fire 10 simultaneous claims for max_per_user = 1
        const attempts = Array.from({ length: 10 }, () =>
            eligibilityService.checkAndClaimPurchaseLimit({
                saleId,
                itemId,
                userId: concurrentUserId,
                requestedQuantity: 1,
                maxPerUser: 1
            })
        );

        const results = await Promise.all(attempts);

        const successCount = results.filter((r) => r.eligible === true).length;
        const deniedCount = results.filter((r) => r.eligible === false).length;

        // Exactly 1 must win; 9 must be rejected!
        assert.equal(successCount, 1, "Exactly 1 concurrent claim must succeed");
        assert.equal(deniedCount, 9, "9 concurrent attempts must be rejected");

        // Verify total claimed in Redis is exactly 1
        const claimed = await eligibilityService.getClaimedQuantity({
            saleId,
            itemId,
            userId: concurrentUserId
        });
        assert.equal(claimed, 1);
    });

    it("should allow safe release of claimed quantity", async () => {
        const releaseRes = await eligibilityService.releasePurchaseLimit({
            saleId,
            itemId,
            userId: userA,
            quantityToRelease: 1
        });

        assert.equal(releaseRes.released, true);
        assert.equal(releaseRes.remainingClaimed, 0);

        // Now userA is eligible again!
        const reClaim = await eligibilityService.checkAndClaimPurchaseLimit({
            saleId,
            itemId,
            userId: userA,
            requestedQuantity: 1,
            maxPerUser: 1
        });

        assert.equal(reClaim.eligible, true);
        assert.equal(reClaim.totalClaimed, 1);
    });

    it("should not block User B when User A has exhausted their limit", async () => {
        const resB = await eligibilityService.checkAndClaimPurchaseLimit({
            saleId,
            itemId,
            userId: userB,
            requestedQuantity: 1,
            maxPerUser: 1
        });

        assert.equal(resB.eligible, true);
        assert.equal(resB.totalClaimed, 1);
    });
});
