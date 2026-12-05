import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import schedulerService from "../../src/services/flash-sale-scheduler.service.js";
import { acquireLock, releaseLock } from "../../src/utils/lock.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Reliable Background Campaign Scheduler (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId;
    let createdSaleIds = [];

    before(async () => {
        // 1. Start ephemeral HTTP server
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        baseUrl = `http://localhost:${server.address().port}`;

        // 2. Seed Category & Product
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Scheduler Cat', 'sched-cat-${Date.now()}', 'For scheduler tests')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'SCHED-PROD-${Date.now()}', 'Scheduler Item', 'Item for scheduler test', 20000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId = prodRes.rows[0].id;
    });

    after(async () => {
        schedulerService.stop();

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

    it("should automatically activate a scheduled sale whose start_time has arrived", async () => {
        // Insert scheduled sale whose start_time is 2 seconds in the past
        const startTime = new Date(Date.now() - 2000);
        const endTime = new Date(Date.now() + 3600000);

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Auto Activate Sale', 'Due for launch', $1, $2, 'scheduled')
            RETURNING id
        `, [startTime, endTime]);
        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        // Run scheduler tick
        const tickResult = await schedulerService.runSchedulerTick();
        assert.equal(tickResult.executed, true);
        const activatedIds = tickResult.activated.map((s) => String(s.id));
        assert.ok(activatedIds.includes(String(saleId)), "Sale should be in activated list");

        // Verify database row
        const dbRes = await pool.query("SELECT status FROM flash_sales WHERE id = $1", [saleId]);
        assert.equal(dbRes.rows[0].status, "active");
    });

    it("should automatically complete an active sale whose end_time has passed", async () => {
        // Insert active sale whose end_time is in the past
        const startTime = new Date(Date.now() - 7200000); // 2h ago
        const endTime = new Date(Date.now() - 1000);    // 1s ago

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Auto End Active Sale', 'Time elapsed', $1, $2, 'active')
            RETURNING id
        `, [startTime, endTime]);
        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        // Run scheduler tick
        const tickResult = await schedulerService.runSchedulerTick();
        assert.equal(tickResult.executed, true);
        const endedIds = tickResult.ended.map((s) => String(s.id));
        assert.ok(endedIds.includes(String(saleId)), "Active sale should be ended");

        // Verify database row
        const dbRes = await pool.query("SELECT status FROM flash_sales WHERE id = $1", [saleId]);
        assert.equal(dbRes.rows[0].status, "ended");
    });

    it("should automatically complete a paused sale whose end_time has passed", async () => {
        const startTime = new Date(Date.now() - 7200000);
        const endTime = new Date(Date.now() - 1000);

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Auto End Paused Sale', 'Paused elapsed', $1, $2, 'paused')
            RETURNING id
        `, [startTime, endTime]);
        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        // Run scheduler tick
        const tickResult = await schedulerService.runSchedulerTick();
        assert.equal(tickResult.executed, true);
        const endedIds = tickResult.ended.map((s) => String(s.id));
        assert.ok(endedIds.includes(String(saleId)), "Paused sale should be ended");

        const dbRes = await pool.query("SELECT status FROM flash_sales WHERE id = $1", [saleId]);
        assert.equal(dbRes.rows[0].status, "ended");
    });

    it("should NOT prematurely activate future scheduled sales", async () => {
        // Scheduled sale starting 2 hours in the future
        const startTime = new Date(Date.now() + 7200000);
        const endTime = new Date(Date.now() + 10800000);

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Future Sale', 'Starts later', $1, $2, 'scheduled')
            RETURNING id
        `, [startTime, endTime]);
        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        // Run scheduler tick
        await schedulerService.runSchedulerTick();

        // Must remain scheduled!
        const dbRes = await pool.query("SELECT status FROM flash_sales WHERE id = $1", [saleId]);
        assert.equal(dbRes.rows[0].status, "scheduled");
    });

    it("should skip execution cleanly when advisory lock is held by another instance", async () => {
        // Simulate instance 1 acquiring cluster-wide distributed lock
        const lockRes = await acquireLock("lock:flashsale:scheduler:cluster", 5000);
        assert.equal(lockRes.acquired, true, "Instance 1 should acquire lock");

        try {
            // Instance 2 (schedulerService) attempts tick concurrently
            const tickResult = await schedulerService.runSchedulerTick();
            assert.equal(tickResult.executed, false);
            assert.equal(tickResult.reason, "LOCKED_BY_ANOTHER_INSTANCE");
        } finally {
            // Instance 1 unlocks
            await releaseLock("lock:flashsale:scheduler:cluster", lockRes.identifier);
        }

        // Now scheduler service can execute normally
        const nextTick = await schedulerService.runSchedulerTick();
        assert.equal(nextTick.executed, true);
    });

    it("should purge public catalog Redis cache when a sale auto-completes", async () => {
        // 1. Create active sale ending soon
        const startTime = new Date(Date.now() - 3600000);
        const endTime = new Date(Date.now() + 60000); // 1 min in future

        const res = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Cache Coherent Expiring Sale', 'Watch cache invalidate', $1, $2, 'active')
            RETURNING id
        `, [startTime, endTime]);
        const saleId = res.rows[0].id;
        createdSaleIds.push(saleId);

        await pool.query(`
            INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, max_per_user)
            VALUES ($1, $2, 14999.00, 20, 1)
        `, [saleId, testProductId]);

        // 2. Prime the public cache
        const publicRes1 = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}`);
        assert.equal(publicRes1.status, 200);
        const b1 = await publicRes1.json();
        assert.equal(b1.data.flash_sale.status, "active");

        const cacheKey = `flashcart:flashsale:v1:detail:${saleId}`;
        const cachedBefore = await redis.get(cacheKey);
        assert.ok(cachedBefore);

        // 3. Fast-forward end_time in DB to past
        await pool.query(
            "UPDATE flash_sales SET end_time = CURRENT_TIMESTAMP - INTERVAL '2 seconds' WHERE id = $1",
            [saleId]
        );

        // 4. Trigger scheduler tick
        const tickResult = await schedulerService.runSchedulerTick();
        assert.equal(tickResult.executed, true);

        // 5. Query public catalog -> must immediately show 'ended'
        const publicRes2 = await fetch(`${baseUrl}/api/v1/flash-sales/${saleId}`);
        assert.equal(publicRes2.status, 200);
        const b2 = await publicRes2.json();
        assert.equal(b2.data.flash_sale.status, "ended");
    });
});
