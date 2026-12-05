import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Flash Sale Administration & Item Enrollment (Integration Tests)", () => {
    let server;
    let baseUrl;
    let testCategoryId;
    let testProductId1;
    let testProductId2;
    let testInactiveProductId;
    let createdSaleIds = [];

    const adminHeaders = {
        "Content-Type": "application/json",
        "x-admin-key": "test-admin-secret"
    };

    before(async () => {
        // 1. Start ephemeral HTTP server
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, resolve));
        const port = server.address().port;
        baseUrl = `http://localhost:${port}`;

        // 2. Seed category
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Flash Admin Category', 'flash-admin-slug-${Date.now()}', 'For flash sale admin tests')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        // 3. Seed active products
        const p1 = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'FS-PHONE-${Date.now()}', 'Flash Sale Phone Pro', 'Flagship flagship', 50000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId1 = p1.rows[0].id;

        const p2 = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'FS-EARBUDS-${Date.now()}', 'Wireless Earbuds', 'ANC Earbuds', 10000.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId2 = p2.rows[0].id;

        // 4. Seed inactive product
        const p3 = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'FS-INACTIVE-${Date.now()}', 'Draft Smartwatch', 'Unreleased product', 20000.00, 'draft')
            RETURNING id
        `, [testCategoryId]);
        testInactiveProductId = p3.rows[0].id;
    });

    after(async () => {
        // Clean up created flash sales and items
        for (const saleId of createdSaleIds) {
            await pool.query("DELETE FROM flash_sale_items WHERE flash_sale_id = $1", [saleId]);
            await pool.query("DELETE FROM flash_sales WHERE id = $1", [saleId]);
        }
        if (testProductId1) {
            await pool.query("DELETE FROM products WHERE id IN ($1, $2, $3)", [
                testProductId1,
                testProductId2,
                testInactiveProductId
            ]);
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }

        await new Promise((resolve) => server.close(resolve));
        await closeEmailQueue();
        await redis.quit();
        await pool.end();
    });

    it("should reject unauthenticated or non-admin requests to admin routes", async () => {
        // No auth and no admin key
        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title: "Unauthorized Sale",
                start_time: new Date(Date.now() + 3600000).toISOString(),
                end_time: new Date(Date.now() + 7200000).toISOString()
            })
        });

        // authMiddleware rejects missing Bearer token
        assert.equal(res.status, 401);
    });

    it("should reject requests with invalid admin credentials", async () => {
        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer invalid.token.payload"
            },
            body: JSON.stringify({
                title: "Fake Token Sale",
                start_time: new Date(Date.now() + 3600000).toISOString(),
                end_time: new Date(Date.now() + 7200000).toISOString()
            })
        });

        assert.equal(res.status, 401);
    });

    it("should create a valid scheduled flash sale", async () => {
        const startTime = new Date(Date.now() + 3600000).toISOString();
        const endTime = new Date(Date.now() + 7200000).toISOString();

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                title: "Black Friday Flash Sale",
                description: "Deep discounts on flagship tech",
                start_time: startTime,
                end_time: endTime,
                status: "scheduled"
            })
        });

        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.ok(body.data.flash_sale.id);
        assert.equal(body.data.flash_sale.title, "Black Friday Flash Sale");
        assert.equal(body.data.flash_sale.status, "scheduled");

        createdSaleIds.push(body.data.flash_sale.id);
    });

    it("should enroll an active product item with valid discount into the flash sale", async () => {
        const saleId = createdSaleIds[0];

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/items`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                product_id: testProductId1,
                flash_price: 34999.00, // discounted from 50000.00
                allocated_quantity: 100,
                max_per_user: 2
            })
        });

        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.data.item.flash_sale_id, saleId);
        assert.equal(body.data.item.product_id, String(testProductId1));
        assert.equal(Number(body.data.item.flash_price), 34999.00);
        assert.equal(body.data.item.allocated_quantity, 100);
        assert.equal(body.data.item.max_per_user, 2);
    });

    it("should retrieve flash sale with enrolled items aggregated", async () => {
        const saleId = createdSaleIds[0];

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}`, {
            method: "GET",
            headers: adminHeaders
        });

        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(String(body.data.flash_sale.id), String(saleId));
        assert.equal(body.data.flash_sale.items.length, 1);
        assert.equal(String(body.data.flash_sale.items[0].product_id), String(testProductId1));
        assert.equal(body.data.flash_sale.items[0].product_name, "Flash Sale Phone Pro");
        assert.equal(Number(body.data.flash_sale.items[0].regular_price), 50000.00);
        assert.equal(Number(body.data.flash_sale.items[0].flash_price), 34999.00);
    });

    it("should reject enrolling product when flash price is not discounted (flash_price >= regular_price)", async () => {
        const saleId = createdSaleIds[0];

        // testProductId2 regular price is 10000.00. Offering 10000.00 or 12000.00 is invalid
        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/items`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                product_id: testProductId2,
                flash_price: 10000.00,
                allocated_quantity: 50,
                max_per_user: 1
            })
        });

        assert.equal(res.status, 422);
        const body = await res.json();
        assert.match(body.error.message, /must be strictly less than the regular catalog price/i);
    });

    it("should reject enrolling an inactive / draft product", async () => {
        const saleId = createdSaleIds[0];

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales/${saleId}/items`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                product_id: testInactiveProductId,
                flash_price: 9999.00,
                allocated_quantity: 10,
                max_per_user: 1
            })
        });

        assert.equal(res.status, 422);
        const body = await res.json();
        assert.match(body.error.message, /is not active/i);
    });

    it("should atomically create a flash sale with initial items in a single request", async () => {
        const startTime = new Date(Date.now() + 10800000).toISOString(); // +3 hours
        const endTime = new Date(Date.now() + 14400000).toISOString();   // +4 hours

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                title: "Cyber Monday Express Sale",
                description: "Single-payload multi-item sale",
                start_time: startTime,
                end_time: endTime,
                items: [
                    {
                        product_id: testProductId2,
                        flash_price: 5999.00, // discounted from 10000
                        allocated_quantity: 40,
                        max_per_user: 1
                    }
                ]
            })
        });

        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.ok(body.data.flash_sale.id);
        assert.equal(body.data.flash_sale.items.length, 1);
        assert.equal(String(body.data.flash_sale.items[0].product_id), String(testProductId2));
        assert.equal(Number(body.data.flash_sale.items[0].flash_price), 5999.00);

        createdSaleIds.push(body.data.flash_sale.id);
    });

    it("should reject enrolling a product in an overlapping active/scheduled sale", async () => {
        // Sale 1 window is +1h to +2h and has testProductId1 enrolled
        // Create Sale 3 with overlapping window (+1.5h to +2.5h)
        const overlappingStart = new Date(Date.now() + 5400000).toISOString(); // +1.5 hours
        const overlappingEnd = new Date(Date.now() + 9000000).toISOString();   // +2.5 hours

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                title: "Overlapping Conflict Sale",
                start_time: overlappingStart,
                end_time: overlappingEnd,
                items: [
                    {
                        product_id: testProductId1,
                        flash_price: 29999.00,
                        allocated_quantity: 20,
                        max_per_user: 1
                    }
                ]
            })
        });

        assert.equal(res.status, 409);
        const body = await res.json();
        assert.match(body.error.message, /already enrolled in an overlapping flash sale/i);
    });

    it("should reject flash sale creation when start_time is in the past", async () => {
        const pastStart = new Date(Date.now() - 3600000).toISOString(); // 1 hour ago
        const futureEnd = new Date(Date.now() + 3600000).toISOString();

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                title: "Past Start Sale",
                start_time: pastStart,
                end_time: futureEnd
            })
        });

        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error.message, /start_time must be in the future/i);
    });

    it("should reject flash sale creation when end_time is before or equal to start_time", async () => {
        const futureStart = new Date(Date.now() + 7200000).toISOString();
        const earlierEnd = new Date(Date.now() + 3600000).toISOString();

        const res = await fetch(`${baseUrl}/api/v1/admin/flash-sales`, {
            method: "POST",
            headers: adminHeaders,
            body: JSON.stringify({
                title: "Inverted Time Sale",
                start_time: futureStart,
                end_time: earlierEnd
            })
        });

        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error.message, /end_time must be strictly after start_time/i);
    });
});
