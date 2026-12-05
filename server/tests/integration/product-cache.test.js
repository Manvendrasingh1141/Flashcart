import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Product Caching & API Flow (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId;
    const testSku = `TEST-INT-${Date.now()}`;

    before(async () => {
        // Start ephemeral HTTP server on dynamic port
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        const port = server.address().port;
        baseUrl = `http://localhost:${port}`;

        // Seed test category
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Integration Category', 'integration-slug-${Date.now()}', 'For integration testing')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        // Seed test product
        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, $2, 'Integration Test Phone', 'High quality test phone', 49999.00, 'active')
            RETURNING id
        `, [testCategoryId, testSku]);
        testProductId = prodRes.rows[0].id;
    });

    after(async () => {
        // Cleanup test data
        if (testProductId) {
            await pool.query("DELETE FROM products WHERE id = $1", [testProductId]);
            await redis.del(
                `flashcart:product:v2:id:${testProductId}`,
                `flashcart:product:v2:sku:${testSku.toLowerCase()}`
            );
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }
        await new Promise((resolve) => server.close(resolve));
        await closeEmailQueue();
        await redis.quit();
        await pool.end();
    });

    it("GET /metrics should return 200 with Prometheus metrics format", async () => {
        const res = await fetch(`${baseUrl}/metrics`);
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(text.includes("flashcart_cache_requests_total"));
        assert.ok(text.includes("flashcart_redis_operation_duration_seconds"));
    });

    it("GET /api/v1/products/:id should perform cache-aside read and populate Redis", async () => {
        const cacheKey = `flashcart:product:v2:id:${testProductId}`;
        // Ensure cache is empty before first read
        await redis.del(cacheKey);

        // 1. First Read -> Cache MISS
        const res1 = await fetch(`${baseUrl}/api/v1/products/${testProductId}`);
        assert.equal(res1.status, 200);
        const body1 = await res1.json();
        assert.equal(body1.success, true);
        assert.equal(body1.data.product.name, "Integration Test Phone");

        // Verify Redis was populated with TTL
        const cachedPayload = await redis.get(cacheKey);
        assert.ok(cachedPayload !== null, "Redis key must be set after cache miss");
        const parsedCached = JSON.parse(cachedPayload);
        assert.equal(parsedCached.name, "Integration Test Phone");

        const ttl = await redis.ttl(cacheKey);
        assert.ok(ttl >= 200 && ttl <= 365, `Expected jittered TTL between 240-360s, got ${ttl}`);

        // 2. Second Read -> Cache HIT
        const res2 = await fetch(`${baseUrl}/api/v1/products/${testProductId}`);
        assert.equal(res2.status, 200);
        const body2 = await res2.json();
        assert.equal(body2.success, true);
        assert.equal(body2.data.product.id, String(testProductId));
    });

    it("GET /api/v1/products/:id with non-existent ID should return 404 cleanly", async () => {
        const res = await fetch(`${baseUrl}/api/v1/products/999999999`);
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.error.code, "PRODUCT_NOT_FOUND");
    });

    it("GET /api/v1/products/:id with invalid ID format should trigger validator 400", async () => {
        const res = await fetch(`${baseUrl}/api/v1/products/invalid-id-xyz`);
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.error.code, "VALIDATION_ERROR");
    });
});
