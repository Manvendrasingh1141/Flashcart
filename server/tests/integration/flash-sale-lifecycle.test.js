import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Flash Sale Lifecycle State Machine & Atomic Transitions (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId;
    let createdSaleIds = [];

    const adminHeaders = {
        "Content-Type": "application/json",
        "x-admin-key": "test-admin-secret"
    };

    before(async () => {
        // 1. Start ephemeral HTTP server
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        baseUrl = `http://localhost:${server.address().port}`;

        // 2. Seed Category
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Lifecycle Cat', 'lifecycle-cat-${Date.now()}', 'For lifecycle testing')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        // 3. Seed Product
        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'LIFE-PHONE-${Date.now()}', 'Lifecycle Phone', 'Phone for lifecycle test', 45000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId = prodRes.rows[0].id;
    });

    after(async () => {
        for (const saleId of createdSaleIds) {
            await pool.query("DELETE FROM flash_sale_items WHERE flash_sale_id = $1", [saleId]);
            await pool.query("DELETE FROM flash_sales WHERE id = $1", [saleId]);
        }
        if (testProductId) {
            await pool.query("DELETE FROM products WHERE id = $1", [testProductId]);
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }

        const keys = await redis.keys("flashcart:flashsale:*");
        if (keys.length > 0) {
            await redis.del(...keys);
        }

        await new Promise((resolve) => server.close(resolve));
        await closeEmailQueue();
        await redis.quit();
        await pool.end();
    });

    const createSaleInDb = async (status = "scheduled") => {
        const startTime = new Date(Date.now() + 3600000);
        const endTime = new Date(Date.now() + 7200000);

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Lifecycle Test Sale', 'FSM testing', $1, $2, $3)
            RETURNING id, status
        `, [startTime, endTime, status]);

        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        await pool.query(`
            INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, max_per_user)
            VALUES ($1, $2, 29999.00, 50, 1)
        `, [saleId, testProductId]);

        return saleId;
    };

    it("should execute valid lifecycle transitions: scheduled -> active -> paused -> active -> ended", async () => {
        const saleId = await createSaleInDb("scheduled");

        // 1. scheduled -> active
        const res1 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "active" })
        });
        assert.equal(res1.status, 200);
        const b1 = await res1.json();
        assert.equal(b1.data.flash_sale.status, "active");

        // 2. active -> paused (Emergency pause)
        const res2 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "paused" })
        });
        assert.equal(res2.status, 200);
        const b2 = await res2.json();
        assert.equal(b2.data.flash_sale.status, "paused");

        // 3. paused -> active (Resume)
        const res3 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "active" })
        });
        assert.equal(res3.status, 200);
        const b3 = await res3.json();
        assert.equal(b3.data.flash_sale.status, "active");

        // 4. active -> ended (Completion)
        const res4 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "ended" })
        });
        assert.equal(res4.status, 200);
        const b4 = await res4.json();
        assert.equal(b4.data.flash_sale.status, "ended");
    });

    it("should reject transitions from terminal state 'ended'", async () => {
        const saleId = await createSaleInDb("ended");

        // Attempt ended -> active
        const res1 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "active" })
        });
        assert.equal(res1.status, 409);
        const b1 = await res1.json();
        assert.equal(b1.error.code, "INVALID_STATUS_TRANSITION");
        assert.match(b1.error.message, /terminal state/i);

        // Attempt ended -> paused
        const res2 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "paused" })
        });
        assert.equal(res2.status, 409);
    });

    it("should support campaign cancellation and enforce 'cancelled' as a terminal state", async () => {
        const saleId = await createSaleInDb("scheduled");

        // scheduled -> cancelled
        const res1 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "cancelled" })
        });
        assert.equal(res1.status, 200);
        const b1 = await res1.json();
        assert.equal(b1.data.flash_sale.status, "cancelled");

        // Attempt cancelled -> active
        const res2 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "active" })
        });
        assert.equal(res2.status, 409);
        const b2 = await res2.json();
        assert.match(b2.error.message, /terminal state/i);
    });

    it("should handle 10 concurrent status transition requests safely without deadlock", async () => {
        const saleId = await createSaleInDb("active");

        // Fire 10 simultaneous requests to pause the sale
        const requests = Array.from({ length: 10 }, () =>
            fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
                method: "PATCH",
                headers: adminHeaders,
                body: JSON.stringify({ status: "paused" })
            })
        );

        const responses = await Promise.all(requests);
        const statuses = responses.map((r) => r.status);

        // All responses should be either 200 (winner or idempotent retry) or 409, with 0 500 errors
        assert.ok(statuses.every((s) => s === 200 || s === 409));
        assert.ok(statuses.includes(200), "At least one request must successfully pause the sale");

        // Database final status must be strictly 'paused'
        const dbRes = await pool.query("SELECT status FROM flash_sales WHERE id = $1", [saleId]);
        assert.equal(dbRes.rows[0].status, "paused");
    });

    it("should immediately invalidate public catalog cache upon status transition", async () => {
        const saleId = await createSaleInDb("active");
        const cacheKey = `flashcart:flashsale:v1:detail:${saleId}`;

        // 1. Prime the public cache
        const publicRes1 = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}`);
        assert.equal(publicRes1.status, 200);
        const b1 = await publicRes1.json();
        assert.equal(b1.data.flash_sale.status, "active");

        // Verify cache key exists in Redis
        const cachedBefore = await redis.get(cacheKey);
        assert.ok(cachedBefore);

        // 2. Admin pauses the sale
        const patchRes = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "paused" })
        });
        assert.equal(patchRes.status, 200);

        // 3. Immediately query public endpoint -> must show 'paused'
        const publicRes2 = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}`);
        assert.equal(publicRes2.status, 200);
        const b2 = await publicRes2.json();
        assert.equal(b2.data.flash_sale.status, "paused");
    });

    it("should reject invalid status payloads or unsupported transition values", async () => {
        const saleId = await createSaleInDb("active");

        // Unsupported status
        const res1 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "fraudulent_status" })
        });
        assert.equal(res1.status, 400);

        // Non-existent ID
        const res2 = await fetch(`${baseUrl}/api/v1/admin/flash-sales/9999999/status`, {
            method: "PATCH",
            headers: adminHeaders,
            body: JSON.stringify({ status: "paused" })
        });
        assert.equal(res2.status, 404);
    });
});
