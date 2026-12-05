import productRepository from "../repositories/product.repository.js";
import redis from "../configs/redis.js";
import {
    recordCacheRequest,
    measureRedisOperation,
    measureDatabaseFallback
} from "./cache.metrics.js";
import { acquireLock, releaseLock } from "../utils/lock.js";

const BASE_PRODUCT_CACHE_TTL = 300;
const CACHE_PREFIX_ID = "flashcart:product:v2:id:";
const CACHE_PREFIX_SKU = "flashcart:product:v2:sku:";
const LOCK_PREFIX = "lock:product:";
const LOCK_TTL_MS = 3000;
const MAX_STAMPEDE_RETRIES = 6;
const STAMPEDE_RETRY_DELAY_MS = 40;

const createError = (message, statusCode, code) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = code;
    return error;
};

const getProductIdCacheKey = (productId) => `${CACHE_PREFIX_ID}${productId}`;
const getProductSkuCacheKey = (sku) => `${CACHE_PREFIX_SKU}${String(sku).toLowerCase()}`;
const getProductLockKey = (identifier) => `${LOCK_PREFIX}${identifier}`;

// Computes randomized jittered TTL (±20%) to prevent synchronized cache expiration
const getJitteredTTL = (baseTtl = BASE_PRODUCT_CACHE_TTL, jitterFraction = 0.2) => {
    const delta = Math.floor(baseTtl * jitterFraction * (Math.random() * 2 - 1));
    return Math.max(60, baseTtl + delta);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ProductService {

    /*
    |--------------------------------------------------------------------------
    | 1. Create Product
    |--------------------------------------------------------------------------
    */
    async createProduct(productData) {
        try {
            const existingProduct = await productRepository.findProductBySKU(productData.sku);
            if (existingProduct) {
                throw createError(
                    "A product with this SKU already exists.",
                    409,
                    "PRODUCT_SKU_ALREADY_EXISTS"
                );
            }

            return await productRepository.createProduct(productData);

        } catch (error) {
            if (error.code === "23505") {
                throw createError(
                    "A product with this SKU already exists.",
                    409,
                    "PRODUCT_SKU_ALREADY_EXISTS"
                );
            }
            throw error;
        }
    }

    /*
    |--------------------------------------------------------------------------
    | Helper: Store Product in Dual Caches (ID + SKU) with Jitter
    |--------------------------------------------------------------------------
    */
    async cacheProduct(product) {
        if (!product || product.status !== "active") return;
        const ttl = getJitteredTTL(BASE_PRODUCT_CACHE_TTL);
        const serialized = JSON.stringify(product);
        const idKey = getProductIdCacheKey(product.id);
        const skuKey = getProductSkuCacheKey(product.sku);

        try {
            await measureRedisOperation("set", async () => {
                await redis
                    .pipeline()
                    .set(idKey, serialized, "EX", ttl)
                    .set(skuKey, serialized, "EX", ttl)
                    .exec();
            });
        } catch (error) {
            console.error("Failed to populate product cache:", error.message);
        }
    }

    /*
    |--------------------------------------------------------------------------
    | Helper: Invalidate Product Caches (Multi-Key Invalidation)
    |--------------------------------------------------------------------------
    */
    async invalidateProductCache(productId, skus = []) {
        const keysToDelete = [];
        if (productId) keysToDelete.push(getProductIdCacheKey(productId));
        for (const sku of skus) {
            if (sku) keysToDelete.push(getProductSkuCacheKey(sku));
        }

        if (keysToDelete.length === 0) return;

        try {
            await measureRedisOperation("del", () => redis.del(...keysToDelete));
        } catch (error) {
            console.error("Failed to invalidate product cache:", error.message);
        }
    }

    /*
    |--------------------------------------------------------------------------
    | 2. Get Product By ID (Cache-Aside with Stampede Protection)
    |--------------------------------------------------------------------------
    */
    async getProductById(productId) {
        const cacheKey = getProductIdCacheKey(productId);

        // Attempt 1: Read directly from Redis
        for (let attempt = 0; attempt <= MAX_STAMPEDE_RETRIES; attempt++) {
            try {
                const cachedValue = await measureRedisOperation("get", () => redis.get(cacheKey));
                if (cachedValue) {
                    try {
                        const parsed = JSON.parse(cachedValue);
                        if (parsed?.status === "active") {
                            recordCacheRequest("hit");
                            return parsed;
                        }
                    } catch {
                        await redis.del(cacheKey).catch(() => {});
                    }
                }
            } catch (redisError) {
                recordCacheRequest("error");
                // Redis is down, fall back to DB directly without lock
                return await this.fetchFromDatabaseById(productId, "redis_error");
            }

            // Cache Miss: Try to acquire distributed lock to query DB
            const lockKey = getProductLockKey(`id:${productId}`);
            const lock = await acquireLock(lockKey, LOCK_TTL_MS);

            if (lock.acquired) {
                try {
                    recordCacheRequest("miss");
                    const product = await this.fetchFromDatabaseById(productId, "cache_miss");
                    await this.cacheProduct(product);
                    return product;
                } finally {
                    await releaseLock(lockKey, lock.identifier);
                }
            } else {
                // Another concurrent request acquired lock to query DB; wait and retry cache
                await sleep(STAMPEDE_RETRY_DELAY_MS);
            }
        }

        // Retries exhausted: fall back to DB directly
        recordCacheRequest("miss");
        return await this.fetchFromDatabaseById(productId, "cache_miss");
    }

    async fetchFromDatabaseById(productId, reason) {
        const product = await measureDatabaseFallback(reason, () =>
            productRepository.findProductById(productId)
        );

        if (!product || product.status !== "active") {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }
        return product;
    }

    /*
    |--------------------------------------------------------------------------
    | 3. Get Product By SKU (Cache-Aside with Stampede Protection)
    |--------------------------------------------------------------------------
    */
    async getProductBySKU(sku) {
        const cacheKey = getProductSkuCacheKey(sku);

        for (let attempt = 0; attempt <= MAX_STAMPEDE_RETRIES; attempt++) {
            try {
                const cachedValue = await measureRedisOperation("get", () => redis.get(cacheKey));
                if (cachedValue) {
                    try {
                        const parsed = JSON.parse(cachedValue);
                        if (parsed?.status === "active") {
                            recordCacheRequest("hit");
                            return parsed;
                        }
                    } catch {
                        await redis.del(cacheKey).catch(() => {});
                    }
                }
            } catch (redisError) {
                recordCacheRequest("error");
                return await this.fetchFromDatabaseBySKU(sku, "redis_error");
            }

            const lockKey = getProductLockKey(`sku:${sku}`);
            const lock = await acquireLock(lockKey, LOCK_TTL_MS);

            if (lock.acquired) {
                try {
                    recordCacheRequest("miss");
                    const product = await this.fetchFromDatabaseBySKU(sku, "cache_miss");
                    await this.cacheProduct(product);
                    return product;
                } finally {
                    await releaseLock(lockKey, lock.identifier);
                }
            } else {
                await sleep(STAMPEDE_RETRY_DELAY_MS);
            }
        }

        recordCacheRequest("miss");
        return await this.fetchFromDatabaseBySKU(sku, "cache_miss");
    }

    async fetchFromDatabaseBySKU(sku, reason) {
        const product = await measureDatabaseFallback(reason, () =>
            productRepository.findProductBySKU(sku)
        );

        if (!product || product.status !== "active") {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }
        return product;
    }

    /*
    |--------------------------------------------------------------------------
    | 4. Get Products (Filtering + Pagination)
    |--------------------------------------------------------------------------
    */
    async getProducts(filters) {
        return await productRepository.getProducts(filters);
    }

    /*
    |--------------------------------------------------------------------------
    | 5. Update Product (With Multi-Key Cache Invalidation)
    |--------------------------------------------------------------------------
    */
    async updateProduct(productId, updates) {
        const existingProduct = await productRepository.findProductById(productId);
        if (!existingProduct) {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }

        let updatedProduct;
        try {
            updatedProduct = await productRepository.updateProduct(productId, updates);
        } catch (error) {
            if (error.code === "23505") {
                throw createError(
                    "A product with this SKU already exists.",
                    409,
                    "PRODUCT_SKU_ALREADY_EXISTS"
                );
            }
            throw error;
        }

        if (!updatedProduct) {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }

        // Multi-key invalidation: invalidate ID key and both old & updated SKU keys
        await this.invalidateProductCache(productId, [existingProduct.sku, updatedProduct.sku]);

        return updatedProduct;
    }

    /*
    |--------------------------------------------------------------------------
    | 6. Delete Product (With Multi-Key Cache Invalidation)
    |--------------------------------------------------------------------------
    */
    async deleteProduct(productId) {
        const existingProduct = await productRepository.findProductById(productId);
        if (!existingProduct) {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }

        const deletedProduct = await productRepository.deleteProduct(productId);
        if (!deletedProduct) {
            throw createError("Product not found.", 404, "PRODUCT_NOT_FOUND");
        }

        // Invalidate both ID and SKU in Redis
        await this.invalidateProductCache(productId, [existingProduct.sku]);

        return deletedProduct;
    }
}

export default new ProductService();
