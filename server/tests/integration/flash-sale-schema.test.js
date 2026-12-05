import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../../src/configs/postgres.js";

describe("Flash Sale Schema & Database Invariants (Integration Tests)", () => {
    let testCategoryId;
    let testProductId;
    let createdSaleId;

    before(async () => {
        // Seed category and product for flash sale item testing
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Flash Sale Category', 'flash-sale-slug-${Date.now()}', 'For flash sale schema testing')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'FS-PROD-${Date.now()}', 'Flash Sale Phone', 'Flagship phone for sale', 69999.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId = prodRes.rows[0].id;
    });

    after(async () => {
        if (createdSaleId) {
            await pool.query("DELETE FROM flash_sales WHERE id = $1", [createdSaleId]);
        }
        if (testProductId) {
            await pool.query("DELETE FROM products WHERE id = $1", [testProductId]);
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }
        await pool.end();
    });

    it("should create a valid flash sale and enroll product items", async () => {
        const startTime = new Date(Date.now() + 3600000); // +1 hour
        const endTime = new Date(Date.now() + 7200000);   // +2 hours

        const saleRes = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Diwali Super Flash Sale', 'Exclusive festival discounts', $1, $2, 'scheduled')
            RETURNING id, title, status
        `, [startTime, endTime]);

        assert.equal(saleRes.rowCount, 1);
        createdSaleId = saleRes.rows[0].id;
        assert.equal(saleRes.rows[0].title, 'Diwali Super Flash Sale');
        assert.equal(saleRes.rows[0].status, 'scheduled');

        // Enroll item
        const itemRes = await pool.query(`
            INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, max_per_user)
            VALUES ($1, $2, 39999.00, 100, 1)
            RETURNING id, flash_price, allocated_quantity, max_per_user
        `, [createdSaleId, testProductId]);

        assert.equal(itemRes.rowCount, 1);
        assert.equal(Number(itemRes.rows[0].flash_price), 39999);
        assert.equal(itemRes.rows[0].allocated_quantity, 100);
        assert.equal(itemRes.rows[0].max_per_user, 1);
    });

    it("should reject flash sales with invalid time windows (end_time <= start_time)", async () => {
        const startTime = new Date(Date.now() + 7200000);
        const invalidEndTime = new Date(Date.now() + 3600000); // Before start_time!

        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO flash_sales (title, start_time, end_time)
                    VALUES ('Invalid Time Window Sale', $1, $2)
                `, [startTime, invalidEndTime]);
            },
            (err) => {
                assert.equal(err.code, '23514'); // check_violation
                assert.ok(err.message.includes('flash_sales_time_window_valid'));
                return true;
            }
        );
    });

    it("should reject duplicate product enrollment in the same flash sale", async () => {
        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity)
                    VALUES ($1, $2, 29999.00, 50)
                `, [createdSaleId, testProductId]);
            },
            (err) => {
                assert.equal(err.code, '23505'); // unique_violation
                assert.ok(err.message.includes('uq_flash_sale_product'));
                return true;
            }
        );
    });

    it("should enforce the check_quantity_balance invariant (reserved + sold <= allocated)", async () => {
        await assert.rejects(
            async () => {
                // Try to update reserved_quantity + sold_quantity beyond allocated (100)
                await pool.query(`
                    UPDATE flash_sale_items
                    SET reserved_quantity = 60, sold_quantity = 50
                    WHERE flash_sale_id = $1 AND product_id = $2
                `, [createdSaleId, testProductId]);
            },
            (err) => {
                assert.equal(err.code, '23514'); // check_violation
                assert.ok(err.message.includes('check_quantity_balance'));
                return true;
            }
        );
    });
});
