import flashSaleRepository from "../repositories/flash-sale.repository.js";
import productRepository from "../repositories/product.repository.js";
import redis from "../configs/redis.js";
import { acquireLock, releaseLock } from "../utils/lock.js";
import { recordCacheRequest, measureRedisOperation } from "./cache.metrics.js";

const BASE_LIST_CACHE_TTL = 30;
const BASE_DETAIL_CACHE_TTL = 60;
const CACHE_PREFIX_LIST = "flashcart:flashsale:v1:list:";
const CACHE_PREFIX_DETAIL = "flashcart:flashsale:v1:detail:";
const LOCK_PREFIX_DETAIL = "lock:flashsale:detail:";
const LOCK_TTL_MS = 3000;
const MAX_STAMPEDE_RETRIES = 6;
const STAMPEDE_RETRY_DELAY_MS = 40;

const ALLOWED_TRANSITIONS = {
    active: ["scheduled", "paused"],
    paused: ["active"],
    ended: ["active", "paused"],
    cancelled: ["scheduled", "active", "paused"]
};

const createError = (message, statusCode, code) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
};

const getJitteredTTL = (baseTtl, jitterFraction = 0.2) => {
    const delta = Math.floor(baseTtl * jitterFraction * (Math.random() * 2 - 1));
    return Math.max(10, baseTtl + delta);
};

const getListCacheKey = (status, page, limit) => 
    `${CACHE_PREFIX_LIST}${status || "all"}:${page}:${limit}`;

const getDetailCacheKey = (id) => `${CACHE_PREFIX_DETAIL}${id}`;
const getDetailLockKey = (id) => `${LOCK_PREFIX_DETAIL}${id}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const enrichSaleWithCalculations = (sale) => {
    if (!sale) return null;
    const enrichedItems = Array.isArray(sale.items)
        ? sale.items.map((item) => {
            const regPrice = Number(item.regular_price);
            const flPrice = Number(item.flash_price);
            const discountPct = regPrice > 0 && flPrice < regPrice
                ? Math.round(((regPrice - flPrice) / regPrice) * 1000) / 10
                : 0;

            const remainingQty = Math.max(0, item.allocated_quantity - (item.sold_quantity || 0));

            return {
                ...item,
                discount_percentage: discountPct,
                remaining_quantity: remainingQty
            };
        })
        : [];

    return {
        ...sale,
        items: enrichedItems
    };
};

class FlashSaleService {

    /**
     * Validate an enrolled promotional item against the product catalog and schedule
     */
    async _validateItemForSale(item, startTime, endTime, excludeSaleId = null) {
        const product = await productRepository.findProductById(item.product_id);
        if (!product) {
            throw createError(
                `Product ID ${item.product_id} not found in catalog.`,
                404,
                "PRODUCT_NOT_FOUND"
            );
        }

        if (product.status !== "active") {
            throw createError(
                `Product '${product.name}' (ID: ${product.id}) is not active in catalog.`,
                422,
                "PRODUCT_NOT_ACTIVE"
            );
        }

        const regularPrice = Number(product.price);
        const flashPrice = Number(item.flash_price);

        if (isNaN(flashPrice) || flashPrice <= 0) {
            throw createError(
                "Flash price must be a positive number.",
                400,
                "INVALID_FLASH_PRICE"
            );
        }

        if (flashPrice >= regularPrice) {
            throw createError(
                `Flash price (${flashPrice}) must be strictly less than the regular catalog price (${regularPrice}).`,
                422,
                "FLASH_PRICE_MUST_BE_DISCOUNTED"
            );
        }

        const allocatedQty = Number(item.allocated_quantity);
        if (!Number.isInteger(allocatedQty) || allocatedQty <= 0) {
            throw createError(
                "Allocated quantity must be a positive integer.",
                400,
                "INVALID_ALLOCATED_QUANTITY"
            );
        }

        const maxPerUser = Number(item.max_per_user || 1);
        if (!Number.isInteger(maxPerUser) || maxPerUser <= 0) {
            throw createError(
                "Max per user must be a positive integer.",
                400,
                "INVALID_MAX_PER_USER"
            );
        }

        if (maxPerUser > allocatedQty) {
            throw createError(
                "Max per user cannot exceed total allocated quantity.",
                422,
                "MAX_PER_USER_EXCEEDS_ALLOCATION"
            );
        }

        // Check if product is already enrolled in an overlapping active/scheduled sale
        const overlapping = await flashSaleRepository.findOverlappingSaleForProduct(
            item.product_id,
            startTime,
            endTime,
            excludeSaleId
        );

        if (overlapping) {
            throw createError(
                `Product ID ${item.product_id} is already enrolled in an overlapping flash sale '${overlapping.title}' (ID: ${overlapping.id}).`,
                409,
                "PRODUCT_ALREADY_IN_ACTIVE_SALE"
            );
        }

        return {
            product_id: Number(item.product_id),
            flash_price: flashPrice,
            allocated_quantity: allocatedQty,
            max_per_user: maxPerUser,
            status: item.status || "active"
        };
    }

    /**
     * Create a new flash sale campaign (with optional initial items)
     */
    async createFlashSale(payload) {
        const { title, description, start_time, end_time, status = "scheduled", items = [] } = payload;

        const startDate = new Date(start_time);
        const endDate = new Date(end_time);

        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
            throw createError(
                "start_time and end_time must be valid ISO-8601 timestamps.",
                400,
                "INVALID_TIME_FORMAT"
            );
        }

        // Authoritative temporal check against DB clock
        const dbTime = await flashSaleRepository.getCurrentDatabaseTime();
        if (startDate <= dbTime) {
            throw createError(
                "start_time must be in the future relative to current time.",
                400,
                "START_TIME_MUST_BE_IN_FUTURE"
            );
        }

        if (endDate <= startDate) {
            throw createError(
                "end_time must be strictly after start_time.",
                400,
                "END_TIME_MUST_BE_AFTER_START"
            );
        }

        // Validate items if provided
        const validatedItems = [];
        if (Array.isArray(items) && items.length > 0) {
            const productIdsSeen = new Set();
            for (const item of items) {
                if (productIdsSeen.has(item.product_id)) {
                    throw createError(
                        `Duplicate product ID ${item.product_id} specified in items array.`,
                        400,
                        "DUPLICATE_PRODUCT_IN_REQUEST"
                    );
                }
                productIdsSeen.add(item.product_id);

                const validItem = await this._validateItemForSale(item, startDate, endDate);
                validatedItems.push(validItem);
            }
        }

        const saleData = {
            title: title.trim(),
            description: description ? description.trim() : null,
            start_time: startDate.toISOString(),
            end_time: endDate.toISOString(),
            status
        };

        if (validatedItems.length > 0) {
            return await flashSaleRepository.createFlashSaleWithItems(saleData, validatedItems);
        }

        const createdSale = await flashSaleRepository.createFlashSale(saleData);
        return {
            ...createdSale,
            items: []
        };
    }

    /**
     * Enroll an individual product into an existing flash sale
     */
    async enrollItem(saleId, itemPayload) {
        const sale = await flashSaleRepository.findFlashSaleById(saleId);
        if (!sale) {
            throw createError(
                `Flash sale ID ${saleId} not found.`,
                404,
                "FLASH_SALE_NOT_FOUND"
            );
        }

        if (["ended", "cancelled"].includes(sale.status)) {
            throw createError(
                `Cannot enroll items into a flash sale with status '${sale.status}'.`,
                422,
                "SALE_NOT_ELIGIBLE_FOR_ENROLLMENT"
            );
        }

        // Check if item is already enrolled in this sale
        const existingItem = await flashSaleRepository.findFlashSaleItem(saleId, itemPayload.product_id);
        if (existingItem) {
            throw createError(
                `Product ID ${itemPayload.product_id} is already enrolled in this flash sale.`,
                409,
                "PRODUCT_ALREADY_ENROLLED"
            );
        }

        const validItem = await this._validateItemForSale(
            itemPayload,
            sale.start_time,
            sale.end_time,
            sale.id
        );

        const enrolled = await flashSaleRepository.enrollFlashSaleItem({
            ...validItem,
            flash_sale_id: sale.id
        });

        // Invalidate detail cache for this sale
        await redis.del(getDetailCacheKey(sale.id)).catch(() => {});

        return enrolled;
    }

    /**
     * Get a flash sale with items by ID (Admin direct view)
     */
    async getFlashSaleById(id) {
        const sale = await flashSaleRepository.findFlashSaleById(id);
        if (!sale) {
            throw createError(
                `Flash sale ID ${id} not found.`,
                404,
                "FLASH_SALE_NOT_FOUND"
            );
        }
        return sale;
    }

    /**
     * Public discovery: List flash sales with Cache-Aside
     */
    async listPublicFlashSales({ status = "active", page = 1, limit = 20 }) {
        const cacheKey = getListCacheKey(status, page, limit);

        try {
            const cached = await measureRedisOperation("get", () => redis.get(cacheKey));
            if (cached) {
                recordCacheRequest("hit");
                return JSON.parse(cached);
            }
        } catch {
            recordCacheRequest("error");
        }

        recordCacheRequest("miss");
        const result = await flashSaleRepository.listFlashSales({ status, page, limit });

        try {
            const ttl = getJitteredTTL(BASE_LIST_CACHE_TTL);
            await redis.set(cacheKey, JSON.stringify(result), "EX", ttl);
        } catch (error) {
            console.error("Failed to populate flash sale list cache:", error.message);
        }

        return result;
    }

    /**
     * Public detail: Get flash sale by ID with Cache-Aside & Stampede Protection
     */
    async getPublicFlashSaleById(id) {
        const cacheKey = getDetailCacheKey(id);
        const lockKey = getDetailLockKey(id);

        for (let attempt = 0; attempt <= MAX_STAMPEDE_RETRIES; attempt++) {
            try {
                const cached = await measureRedisOperation("get", () => redis.get(cacheKey));
                if (cached) {
                    recordCacheRequest("hit");
                    return JSON.parse(cached);
                }
            } catch {
                recordCacheRequest("error");
                // Fall back to database directly if Redis is down
                const sale = await flashSaleRepository.findFlashSaleById(id);
                if (!sale) {
                    throw createError(`Flash sale ID ${id} not found.`, 404, "FLASH_SALE_NOT_FOUND");
                }
                return enrichSaleWithCalculations(sale);
            }

            // Cache Miss: Try to acquire distributed lock
            let lockToken = null;
            try {
                lockToken = await acquireLock(lockKey, LOCK_TTL_MS);
            } catch (err) {
                console.error("Lock acquisition error:", err.message);
            }

            if (lockToken) {
                try {
                    recordCacheRequest("miss");
                    const sale = await flashSaleRepository.findFlashSaleById(id);
                    if (!sale) {
                        throw createError(`Flash sale ID ${id} not found.`, 404, "FLASH_SALE_NOT_FOUND");
                    }

                    const enriched = enrichSaleWithCalculations(sale);
                    const ttl = getJitteredTTL(BASE_DETAIL_CACHE_TTL);
                    await redis.set(cacheKey, JSON.stringify(enriched), "EX", ttl);

                    return enriched;
                } finally {
                    await releaseLock(lockKey, lockToken).catch(() => {});
                }
            }

            // Lock busy: Another request is fetching from DB. Backoff and retry cache
            await sleep(STAMPEDE_RETRY_DELAY_MS * Math.pow(1.5, attempt));
        }

        // Fallback after retries
        recordCacheRequest("fallback");
        const sale = await flashSaleRepository.findFlashSaleById(id);
        if (!sale) {
            throw createError(`Flash sale ID ${id} not found.`, 404, "FLASH_SALE_NOT_FOUND");
        }
        return enrichSaleWithCalculations(sale);
    }

    /**
     * Invalidate all Redis caches for a specific flash sale and lists
     */
    async invalidateFlashSaleCaches(id) {
        try {
            await redis.del(getDetailCacheKey(id));
            const listKeys = await redis.keys(`${CACHE_PREFIX_LIST}*`);
            const itemMetaKeys = await redis.keys("flashcart:flashsale:item_meta:*");
            const allKeys = [...listKeys, ...itemMetaKeys];
            if (allKeys.length > 0) {
                await redis.del(...allKeys);
            }
        } catch (error) {
            console.error("Failed to invalidate flash sale caches:", error.message);
        }
    }

    /**
     * Transition flash sale status with FSM rules, atomic concurrency, and cache invalidation
     */
    async updateSaleStatus(id, targetStatus) {
        if (!ALLOWED_TRANSITIONS[targetStatus]) {
            throw createError(
                `Unsupported target status '${targetStatus}'. Allowed: active, paused, ended, cancelled.`,
                400,
                "INVALID_TARGET_STATUS"
            );
        }

        const currentSale = await flashSaleRepository.findFlashSaleById(id);
        if (!currentSale) {
            throw createError(
                `Flash sale ID ${id} not found.`,
                404,
                "FLASH_SALE_NOT_FOUND"
            );
        }

        // Idempotent no-op
        if (currentSale.status === targetStatus) {
            return currentSale;
        }

        // Terminal state checks
        if (["ended", "cancelled"].includes(currentSale.status)) {
            throw createError(
                `Cannot transition flash sale from '${currentSale.status}' to '${targetStatus}'. '${currentSale.status}' is a terminal state.`,
                409,
                "INVALID_STATUS_TRANSITION"
            );
        }

        const validSources = ALLOWED_TRANSITIONS[targetStatus];
        if (!validSources.includes(currentSale.status)) {
            throw createError(
                `Cannot transition flash sale from '${currentSale.status}' to '${targetStatus}'. Allowed sources: ${validSources.join(", ")}.`,
                409,
                "INVALID_STATUS_TRANSITION"
            );
        }

        // Atomic conditional SQL update
        const updated = await flashSaleRepository.updateFlashSaleStatus(id, targetStatus, validSources);

        if (!updated) {
            // Distinguish expired-window activation guard vs concurrent status mutation
            const fresh = await flashSaleRepository.findFlashSaleById(id);
            if (fresh && fresh.status === targetStatus) {
                return fresh;
            }
            if (
                targetStatus === "active" &&
                fresh &&
                new Date(fresh.end_time) <= new Date()
            ) {
                throw createError(
                    "Cannot activate flash sale after its end_time has elapsed.",
                    409,
                    "SALE_WINDOW_ELAPSED"
                );
            }
            throw createError(
                `Conflict: Flash sale status concurrently changed to '${fresh ? fresh.status : "unknown"}'.`,
                409,
                "CONCURRENT_STATUS_CONFLICT"
            );
        }

        // Evict caches immediately
        await this.invalidateFlashSaleCaches(id);

        return updated;
    }
}

export default new FlashSaleService();
