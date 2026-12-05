import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../../src/configs/postgres.js";

describe("Inventory Reservation Schema & Database Invariants (Integration Tests)", () => {
    let testCategoryId;
    let testProductId;
    let testSaleId;
    let testSaleItemId;
    let testUserId1;
    let testUserId2;

    before(async () => {
        // 1. Seed category & product
        const catRes = await pool.query(`
            INSERT INTO categories (name, slug, description)
            VALUES ('Reservation Test Category', 'res-cat-slug-${Date.now()}', 'For reservation schema testing')
            RETURNING id
        `);
        testCategoryId = catRes.rows[0].id;

        const prodRes = await pool.query(`
            INSERT INTO products (category_id, sku, name, description, price, status)
            VALUES ($1, 'RES-SKU-${Date.now()}', 'Reservation Product', 'Flagship product', 49999.00, 'active')
            RETURNING id
        `, [testCategoryId]);
        testProductId = prodRes.rows[0].id;

        // 2. Seed flash sale and enrolled item
        const startTime = new Date(Date.now() + 3600000);
        const endTime = new Date(Date.now() + 7200000);
        const saleRes = await pool.query(`
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ('Reservation Flash Sale', 'Testing reservations', $1, $2, 'active')
            RETURNING id
        `, [startTime, endTime]);
        testSaleId = saleRes.rows[0].id;

        const itemRes = await pool.query(`
            INSERT INTO flash_sale_items (flash_sale_id, product_id, flash_price, allocated_quantity, max_per_user)
            VALUES ($1, $2, 29999.00, 50, 2)
            RETURNING id
        `, [testSaleId, testProductId]);
        testSaleItemId = itemRes.rows[0].id;

        // 3. Seed two test users
        const user1Res = await pool.query(`
            INSERT INTO users.users (full_name, email, password_hash, account_status)
            VALUES ('Reservation User 1', 'res-user1-${Date.now()}@test.com', 'dummyhash1', 'active')
            RETURNING id
        `);
        testUserId1 = user1Res.rows[0].id;

        const user2Res = await pool.query(`
            INSERT INTO users.users (full_name, email, password_hash, account_status)
            VALUES ('Reservation User 2', 'res-user2-${Date.now()}@test.com', 'dummyhash2', 'active')
            RETURNING id
        `);
        testUserId2 = user2Res.rows[0].id;
    });

    after(async () => {
        // Clean up test data in reverse foreign key order
        if (testSaleId) {
            await pool.query("DELETE FROM inventory_reservations WHERE flash_sale_id = $1", [testSaleId]);
            await pool.query("DELETE FROM flash_sale_items WHERE flash_sale_id = $1", [testSaleId]);
            await pool.query("DELETE FROM flash_sales WHERE id = $1", [testSaleId]);
        }
        if (testUserId1) {
            await pool.query("DELETE FROM users.users WHERE id = $1", [testUserId1]);
        }
        if (testUserId2) {
            await pool.query("DELETE FROM users.users WHERE id = $1", [testUserId2]);
        }
        if (testProductId) {
            await pool.query("DELETE FROM products WHERE id = $1", [testProductId]);
        }
        if (testCategoryId) {
            await pool.query("DELETE FROM categories WHERE id = $1", [testCategoryId]);
        }
        await pool.end();
    });

    it("should successfully create a pending reservation with a 5-minute lease", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000); // +5 minutes

        const res = await pool.query(`
            INSERT INTO inventory_reservations (
                flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
            )
            VALUES ($1, $2, $3, 1, 'pending', $4)
            RETURNING id, flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at, created_at
        `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);

        assert.equal(res.rowCount, 1);
        const row = res.rows[0];
        assert.ok(row.id, "Reservation should have generated UUID primary key");
        assert.equal(row.status, "pending");
        assert.equal(row.quantity, 1);
        assert.equal(row.user_id, testUserId1);
        assert.ok(new Date(row.expires_at) > new Date(row.created_at));

        // Clean up this reservation so subsequent tests have a fresh state
        await pool.query("DELETE FROM inventory_reservations WHERE id = $1", [row.id]);
    });

    it("should reject reservations with non-positive quantity", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000);

        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO inventory_reservations (
                        flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
                    )
                    VALUES ($1, $2, $3, 0, 'pending', $4)
                `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
            },
            (err) => {
                assert.match(err.message, /check_quantity|quantity/i);
                return true;
            }
        );
    });

    it("should reject reservations where expires_at is not in the future", async () => {
        const pastExpiry = new Date(Date.now() - 10000); // in the past

        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO inventory_reservations (
                        flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
                    )
                    VALUES ($1, $2, $3, 1, 'pending', $4)
                `, [testSaleId, testSaleItemId, testUserId1, pastExpiry]);
            },
            (err) => {
                assert.match(err.message, /check_reservation_expiry_window/i);
                return true;
            }
        );
    });

    it("should reject invalid reservation status values", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000);

        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO inventory_reservations (
                        flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
                    )
                    VALUES ($1, $2, $3, 1, 'fraudulent_status', $4)
                `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
            },
            (err) => {
                assert.match(err.message, /check/i);
                return true;
            }
        );
    });

    it("should enforce the anti-hoarding partial unique index: exactly one pending reservation per user per item", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000);

        // 1. First pending reservation for user1 succeeds
        const firstRes = await pool.query(`
            INSERT INTO inventory_reservations (
                flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
            )
            VALUES ($1, $2, $3, 1, 'pending', $4)
            RETURNING id
        `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
        const firstResId = firstRes.rows[0].id;

        // 2. Concurrent duplicate pending reservation for same user & item must fail with 23505 unique violation
        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO inventory_reservations (
                        flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
                    )
                    VALUES ($1, $2, $3, 1, 'pending', $4)
                `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
            },
            (err) => {
                assert.equal(err.code, "23505", "Should violate unique constraint code 23505");
                assert.match(err.message, /uq_user_pending_item_reservation/);
                return true;
            }
        );

        // 3. User 2 reserving the same item concurrently must succeed (isolation between users)
        const user2Res = await pool.query(`
            INSERT INTO inventory_reservations (
                flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
            )
            VALUES ($1, $2, $3, 1, 'pending', $4)
            RETURNING id
        `, [testSaleId, testSaleItemId, testUserId2, leaseExpiry]);
        assert.ok(user2Res.rows[0].id);

        // 4. Once User 1's pending reservation transitions to 'confirmed' or 'expired', user1 can reserve again
        await pool.query(`
            UPDATE inventory_reservations
            SET status = 'confirmed', confirmed_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `, [firstResId]);

        const secondRes = await pool.query(`
            INSERT INTO inventory_reservations (
                flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
            )
            VALUES ($1, $2, $3, 1, 'pending', $4)
            RETURNING id
        `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
        assert.ok(secondRes.rows[0].id);

        // Clean up reservations for this test
        await pool.query("DELETE FROM inventory_reservations WHERE id IN ($1, $2, $3)", [
            firstResId,
            user2Res.rows[0].id,
            secondRes.rows[0].id
        ]);
    });

    it("should prevent deletion of flash sale while reservations reference it (ON DELETE RESTRICT)", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000);

        const res = await pool.query(`
            INSERT INTO inventory_reservations (
                flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
            )
            VALUES ($1, $2, $3, 1, 'pending', $4)
            RETURNING id
        `, [testSaleId, testSaleItemId, testUserId1, leaseExpiry]);
        const resId = res.rows[0].id;

        await assert.rejects(
            async () => {
                await pool.query("DELETE FROM flash_sales WHERE id = $1", [testSaleId]);
            },
            (err) => {
                // In Postgres, ON DELETE RESTRICT raises 23001 (restrict_violation)
                assert.ok(
                    err.code === "23001" || err.code === "23503",
                    `Expected 23001 or 23503, got ${err.code}`
                );
                return true;
            }
        );

        // Clean up reservation
        await pool.query("DELETE FROM inventory_reservations WHERE id = $1", [resId]);
    });

    it("should reject reservation referencing non-existent user or item (foreign key violation)", async () => {
        const leaseExpiry = new Date(Date.now() + 5 * 60 * 1000);
        const nonExistentUserId = "00000000-0000-0000-0000-000000000000";

        await assert.rejects(
            async () => {
                await pool.query(`
                    INSERT INTO inventory_reservations (
                        flash_sale_id, flash_sale_item_id, user_id, quantity, status, expires_at
                    )
                    VALUES ($1, $2, $3, 1, 'pending', $4)
                `, [testSaleId, testSaleItemId, nonExistentUserId, leaseExpiry]);
            },
            (err) => {
                assert.equal(err.code, "23503", "Foreign key constraint violation code should be 23503");
                return true;
            }
        );
    });
});
