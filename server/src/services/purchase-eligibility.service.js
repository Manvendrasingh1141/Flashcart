import redis from "../configs/redis.js";
import {
    CLAIM_PURCHASE_LIMIT_LUA,
    RELEASE_PURCHASE_LIMIT_LUA
} from "../redis-scripts/purchase-eligibility.script.js";

const CLAIMS_TTL_SECONDS = 7 * 24 * 3600; // Retain claims for 7 days post-sale

class PurchaseEligibilityService {
    getClaimsKey(saleId, itemId) {
        return `flashcart:sale:${saleId}:item:${itemId}:claims`;
    }

    /**
     * Atomically check and claim purchase quota for a user.
     * Prevents multi-threaded racing past max_per_user.
     */
    async checkAndClaimPurchaseLimit({ saleId, itemId, userId, requestedQuantity = 1, maxPerUser = 1 }) {
        const claimsKey = this.getClaimsKey(saleId, itemId);

        try {
            const result = await redis.eval(
                CLAIM_PURCHASE_LIMIT_LUA,
                1,
                claimsKey,
                String(userId),
                requestedQuantity,
                maxPerUser,
                CLAIMS_TTL_SECONDS
            );

            const [allowed, totalClaimed, status] = result;

            if (allowed === 1) {
                return {
                    eligible: true,
                    totalClaimed,
                    status
                };
            }

            return {
                eligible: false,
                totalClaimed,
                status
            };

        } catch (error) {
            console.error("Purchase eligibility check failed:", error.message);
            throw error;
        }
    }

    /**
     * Atomically release claimed quota if a reservation expires or checkout fails.
     */
    async releasePurchaseLimit({ saleId, itemId, userId, quantityToRelease = 1 }) {
        const claimsKey = this.getClaimsKey(saleId, itemId);

        try {
            const result = await redis.eval(
                RELEASE_PURCHASE_LIMIT_LUA,
                1,
                claimsKey,
                String(userId),
                quantityToRelease
            );

            const [success, remainingClaimed, status] = result;
            return {
                released: success === 1,
                remainingClaimed,
                status
            };

        } catch (error) {
            console.error("Release purchase limit failed:", error.message);
            throw error;
        }
    }

    /**
     * Read current claimed quantity for a user without modifying it.
     */
    async getClaimedQuantity({ saleId, itemId, userId }) {
        const claimsKey = this.getClaimsKey(saleId, itemId);
        const claimed = await redis.hget(claimsKey, String(userId));
        return Number(claimed || 0);
    }
}

export default new PurchaseEligibilityService();
