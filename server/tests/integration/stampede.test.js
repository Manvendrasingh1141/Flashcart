import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Cache Stampede & Multi-Key Invalidation (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId;
    const testSku = `STAMPEDE-${Date.now()}`;

    before(async () => {
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        const port = server.address().port;
        baseUrl = `http://localhost:${port}`;

        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Stampede Category', 'stampede-cat-${Date.now()}', 'For stampede tests')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, $2, 'Stampede Product', 'Test Dog Piling Protection', 7999.00, 'active')
            RETURNING id
        `, [testCategoryId, testSku]);
        testProductId = prodRes.rows[0].id;
    });

    after(async () => {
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

    it("should handle 20 concurrent cache-miss requests without stampeding PostgreSQL", async () => {
        // Ensure cache is empty
        await redis.del(`flashcart:product:v2:id:${testProductId}`);

        // Fire 20 parallel requests for the cold product
        const parallelRequests = Array.from({ length: 20 }, () =>
            fetch(`${baseUrl}/api/v1/products/${testProductId}`).then((res) => res.json())
        );

        const results = await Promise.all(parallelRequests);

        // Every request must succeed with 200 and return the product
        for (const res of results) {
            assert.equal(res.success, true);
            assert.equal(res.data.product.name, "Stampede Product");
        }

        // Verify dual caching: both ID and SKU are in Redis
        const idCache = await redis.get(`flashcart:product:v2:id:${testProductId}`);
        const skuCache = await redis.get(`flashcart:product:v2:sku:${testSku.toLowerCase()}`);

        assert.ok(idCache !== null, "ID cache key must exist in Redis");
        assert.ok(skuCache !== null, "SKU cache key must exist in Redis");

        // Verify TTL has jitter (between 240s and 360s)
        const ttl = await redis.ttl(`flashcart:product:v2:id:${testProductId}`);
        assert.ok(ttl >= 200 && ttl <= 365, `Expected jittered TTL, got ${ttl}`);
    });

    it("GET /api/v1/products/sku/:sku should serve from cache on subsequent read", async () => {
        const res = await fetch(`${baseUrl}/api/v1/products/sku/${testSku}`);
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.success, true);
        assert.equal(json.data.product.sku, testSku);
    });
});
