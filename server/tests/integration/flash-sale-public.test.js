import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Public Flash Sale Discovery & Catalog Ingestion (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId1;
    let testProductId2;
    let activeSaleId;
    let scheduledSaleId;

    before(async () => {
        // 1. Start ephemeral HTTP server
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        baseUrl = `http://localhost:${server.address().port}`;

        // 2. Seed Category
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Public FS Category', 'public-fs-cat-${Date.now()}', 'For public flash sale discovery tests')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        // 3. Seed Products
        const p1 = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'PUB-PHONE-${Date.now()}', 'Flagship 12 Pro', 'Flagship smartphone', 60000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId1 = p1.rows[0].id;

        const p2 = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'PUB-TAB-${Date.now()}', 'Flagship Tablet Ultra', 'Pro tablet', 30000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId2 = p2.rows[0].id;

        // 4. Seed Active Flash Sale (started 1h ago, ending in 2h)
        const now = Date.now();
        const activeStart = new Date(now - 3600000);
        const activeEnd = new Date(now + 7200000);

        const s1 = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Public Active Flash Sale', 'Live lightning discounts', $1, $2, 'active')
            RETURNING id
        `, [activeStart, activeEnd]);
        activeSaleId = s1.rows[0].id;

        // Enroll item 1 into active sale: 60,000 -> 36,000 (40% off), 100 alloc, 25 sold
        await pool.query(`
            INSERT INTO flash_sale_items (
                flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
            )
            VALUES ($1, $2, 36000.00, 100, 5, 25, 1, 'active')
        `, [activeSaleId, testProductId1]);

        // 5. Seed Scheduled Flash Sale (starting in 3h, ending in 5h)
        const schedStart = new Date(now + 10800000);
        const schedEnd = new Date(now + 18000000);

        const s2 = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Public Upcoming Flash Sale', 'Tomorrow teaser discounts', $1, $2, 'scheduled')
            RETURNING id
        `, [schedStart, schedEnd]);
        scheduledSaleId = s2.rows[0].id;

        // Enroll item 2 into scheduled sale: 30,000 -> 18,000 (40% off)
        await pool.query(`
            INSERT INTO flash_sale_items (
                flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
            )
            VALUES ($1, $2, 18000.00, 50, 0, 0, 2, 'active')
        `, [scheduledSaleId, testProductId2]);
    });

    after(async () => {
        // Clean up database records
        if (activeSaleId || scheduledSaleId) {
            await pool.query("DELETE FROM flash_sale_items WHERE flash_sale_id IN ($1, $2)", [activeSaleId, scheduledSaleId]);
            await pool.query("DELETE FROM flash_sales WHERE id IN ($1, $2)", [activeSaleId, scheduledSaleId]);
        }
        if (testProductId1 || testProductId2) {
            await pool.query("DELETE FROM products WHERE id IN ($1, $2)", [testProductId1, testProductId2]);
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }

        // Clean up Redis keys
        const keys = await redis.keys("flashcart:flashsale:*");
        if (keys.length > 0) {
            await redis.del(...keys);
        }

        await new Promise((resolve) => server.close(resolve));
        await closeEmailQueue();
        await redis.quit();
        await pool.end();
    });

    it("should list active flash sales with item counts and pagination by default", async () => {
        const res = await fetch(`${baseUrl}/api/v1/flash-sales`);
        assert.equal(res.status, 200);

        const body = await res.json();
        assert.equal(body.success, true);
        assert.ok(Array.isArray(body.data.flash_sales));
        assert.ok(body.data.pagination);

        const activeSale = body.data.flash_sales.find((s) => String(s.id) === String(activeSaleId));
        assert.ok(activeSale, "Active flash sale should be present in default list");
        assert.equal(activeSale.title, "Public Active Flash Sale");
        assert.equal(activeSale.status, "active");
        assert.equal(activeSale.item_count, 1);
    });

    it("should filter flash sales by status query parameter (?status=scheduled)", async () => {
        const res = await fetch(`${baseUrl}/api/v1/flash-sales?status=scheduled`);
        assert.equal(res.status, 200);

        const body = await res.json();
        assert.equal(body.success, true);

        const schedSale = body.data.flash_sales.find((s) => String(s.id) === String(scheduledSaleId));
        assert.ok(schedSale, "Scheduled flash sale should be returned when status=scheduled");
        assert.equal(schedSale.status, "scheduled");
    });

    it("should retrieve detailed view of a flash sale with calculated discounts and remaining stock", async () => {
        const res = await fetch(`${baseUrl}/api/v1/flash-sales/${activeSaleId}`);
        assert.equal(res.status, 200);

        const body = await res.json();
        assert.equal(body.success, true);
        const sale = body.data.flash_sale;
        assert.equal(String(sale.id), String(activeSaleId));
        assert.equal(sale.items.length, 1);

        const item = sale.items[0];
        assert.equal(String(item.product_id), String(testProductId1));
        assert.equal(item.product_name, "Flagship 12 Pro");
        assert.equal(Number(item.regular_price), 60000.00);
        assert.equal(Number(item.flash_price), 36000.00);
        // Calculated fields:
        assert.equal(item.discount_percentage, 40.0);
        // remaining_quantity = 100 allocated - 25 sold = 75
        assert.equal(item.remaining_quantity, 75);
    });

    it("should serve subsequent detail requests directly from Redis cache (Cache-Aside)", async () => {
        const cacheKey = `flashcart:flashsale:v1:detail:${activeSaleId}`;

        // Ensure cache is populated
        const firstRes = await fetch(`${baseUrl}/api/v1/flash-sales/${activeSaleId}`);
        assert.equal(firstRes.status, 200);

        // Verify key exists in Redis
        const cachedRaw = await redis.get(cacheKey);
        assert.ok(cachedRaw, "Redis cache key should be populated after read");
        const cachedObj = JSON.parse(cachedRaw);
        assert.equal(String(cachedObj.id), String(activeSaleId));

        // Subsequent read should return cached content
        const secondRes = await fetch(`${baseUrl}/api/v1/flash-sales/${activeSaleId}`);
        assert.equal(secondRes.status, 200);
        const secondBody = await secondRes.json();
        assert.equal(String(secondBody.data.flash_sale.id), String(activeSaleId));
    });

    it("should handle 20 concurrent requests on a cold cache without stampeding (mutex protection)", async () => {
        const cacheKey = `flashcart:flashsale:v1:detail:${activeSaleId}`;
        // Evict cache to create cold condition
        await redis.del(cacheKey);

        // Fire 20 parallel requests simultaneously
        const concurrentRequests = Array.from({ length: 20 }, () =>
            fetch(`${baseUrl}/api/v1/flash-sales/${activeSaleId}`)
        );

        const responses = await Promise.all(concurrentRequests);

        for (const res of responses) {
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(String(body.data.flash_sale.id), String(activeSaleId));
            assert.equal(body.data.flash_sale.items[0].remaining_quantity, 75);
        }

        // Cache must now be populated
        const cached = await redis.get(cacheKey);
        assert.ok(cached);
    });

    it("should return 404 for a non-existent flash sale ID", async () => {
        const res = await fetch(`${baseUrl}/api/v1/flash-sales/9999999`);
        assert.equal(res.status, 404);

        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.error.code, "FLASH_SALE_NOT_FOUND");
    });

    it("should reject invalid query parameters with 400 Bad Request", async () => {
        // Invalid status
        const res1 = await fetch(`${baseUrl}/api/v1/flash-sales?status=bogus_status`);
        assert.equal(res1.status, 400);
        const b1 = await res1.json();
        assert.match(b1.error.message, /status must be one of/i);

        // Limit > 50
        const res2 = await fetch(`${baseUrl}/api/v1/flash-sales?limit=999`);
        assert.equal(res2.status, 400);
        const b2 = await res2.json();
        assert.match(b2.error.message, /limit must be an integer between 1 and 50/i);

        // Invalid ID format
        const res3 = await fetch(`${baseUrl}/api/v1/flash-sales/not-a-number`);
        assert.equal(res3.status, 400);
    });
});
