import pool from "../configs/postgres.js";

/*
|--------------------------------------------------------------------------
| Flash Sale Repository
|--------------------------------------------------------------------------
| Provides durable PostgreSQL data access for flash sales and sale items.
| All queries are parameterized ($1, $2, ...) to prevent SQL injection.
|--------------------------------------------------------------------------
*/

class FlashSaleRepository {
    constructor(dbPool = pool) {
        this.pool = dbPool;
    }

    /**
     * Get authoritative database timestamp
     */
    async getCurrentDatabaseTime(client = null) {
        const executor = client || this.pool;
        const result = await executor.query("SELECT CURRENT_TIMESTAMP AS current_time");
        return new Date(result.rows[0].current_time);
    }

    /**
     * Create a flash sale campaign record
     */
    async createFlashSale({ title, description, start_time, end_time, status = "scheduled" }, client = null) {
        const executor = client || this.pool;
        const query = `
            INSERT INTO flash_sales (title, description, start_time, end_time, status)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, title, description, start_time, end_time, status, created_at, updated_at
        `;
        const values = [title, description || null, start_time, end_time, status];
        const result = await executor.query(query, values);
        return result.rows[0];
    }

    /**
     * Enroll a product item into a flash sale
     */
    async enrollFlashSaleItem({
        flash_sale_id,
        product_id,
        flash_price,
        allocated_quantity,
        max_per_user = 1,
        status = "active"
    }, client = null) {
        const executor = client || this.pool;
        const query = `
            INSERT INTO flash_sale_items (
                flash_sale_id,
                product_id,
                flash_price,
                allocated_quantity,
                max_per_user,
                status
            )
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, flash_sale_id, product_id, flash_price, allocated_quantity,
                      reserved_quantity, sold_quantity, max_per_user, status, created_at, updated_at
        `;
        const values = [
            flash_sale_id,
            product_id,
            flash_price,
            allocated_quantity,
            max_per_user,
            status
        ];
        const result = await executor.query(query, values);
        return result.rows[0];
    }

    /**
     * Atomically create a flash sale and enroll items in a single transaction
     */
    async createFlashSaleWithItems(saleData, items = []) {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");

            const sale = await this.createFlashSale(saleData, client);

            const enrolledItems = [];
            for (const item of items) {
                const enrolled = await this.enrollFlashSaleItem({
                    ...item,
                    flash_sale_id: sale.id
                }, client);
                enrolledItems.push(enrolled);
            }

            await client.query("COMMIT");
            return {
                ...sale,
                items: enrolledItems
            };
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }

    /**
     * Find a flash sale by ID, including aggregated enrolled items and product info
     */
    async findFlashSaleById(id, client = null) {
        const executor = client || this.pool;
        const query = `
            SELECT 
                fs.id,
                fs.title,
                fs.description,
                fs.start_time,
                fs.end_time,
                fs.status,
                fs.created_at,
                fs.updated_at,
                COALESCE(
                    json_agg(
                        json_build_object(
                            'id', fsi.id,
                            'product_id', fsi.product_id,
                            'product_name', p.name,
                            'product_sku', p.sku,
                            'regular_price', p.price,
                            'flash_price', fsi.flash_price,
                            'allocated_quantity', fsi.allocated_quantity,
                            'reserved_quantity', fsi.reserved_quantity,
                            'sold_quantity', fsi.sold_quantity,
                            'max_per_user', fsi.max_per_user,
                            'status', fsi.status
                        ) ORDER BY fsi.id ASC
                    ) FILTER (WHERE fsi.id IS NOT NULL),
                    '[]'::json
                ) AS items
            FROM flash_sales fs
            LEFT JOIN flash_sale_items fsi ON fs.id = fsi.flash_sale_id
            LEFT JOIN products p ON fsi.product_id = p.id
            WHERE fs.id = $1
            GROUP BY fs.id;
        `;
        const result = await executor.query(query, [id]);
        return result.rows[0] || null;
    }

    /**
     * Check if a product is enrolled in an overlapping active or scheduled flash sale
     */
    async findOverlappingSaleForProduct(productId, startTime, endTime, excludeSaleId = null, client = null) {
        const executor = client || this.pool;
        const query = `
            SELECT fs.id, fs.title, fs.status, fs.start_time, fs.end_time
            FROM flash_sales fs
            JOIN flash_sale_items fsi ON fs.id = fsi.flash_sale_id
            WHERE fsi.product_id = $1
              AND fs.status IN ('scheduled', 'active', 'paused')
              AND (fs.start_time, fs.end_time) OVERLAPS ($2::timestamptz, $3::timestamptz)
              AND ($4::bigint IS NULL OR fs.id <> $4)
            LIMIT 1;
        `;
        const values = [productId, startTime, endTime, excludeSaleId];
        const result = await executor.query(query, values);
        return result.rows[0] || null;
    }

    /**
     * Check if an item exists within a specific flash sale
     */
    async findFlashSaleItem(flashSaleId, productId, client = null) {
        const executor = client || this.pool;
        const query = `
            SELECT * FROM flash_sale_items
            WHERE flash_sale_id = $1 AND product_id = $2
            LIMIT 1;
        `;
        const result = await executor.query(query, [flashSaleId, productId]);
        return result.rows[0] || null;
    }

    /**
     * List flash sales with optional status filter and pagination
     */
    async listFlashSales({ status, page = 1, limit = 20 }, client = null) {
        const executor = client || this.pool;
        const offset = (page - 1) * limit;

        const whereClauses = [];
        const countValues = [];

        if (status) {
            countValues.push(status);
            whereClauses.push(`fs.status = $${countValues.length}`);
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

        // Count total matching
        const countQuery = `
            SELECT COUNT(*)::int AS total
            FROM flash_sales fs
            ${whereSql}
        `;
        const countRes = await executor.query(countQuery, countValues);
        const total = countRes.rows[0].total;

        // Query sales with item_count
        const dataValues = [...countValues];
        dataValues.push(limit);
        const limitParam = `$${dataValues.length}`;
        dataValues.push(offset);
        const offsetParam = `$${dataValues.length}`;

        const dataQuery = `
            SELECT 
                fs.id,
                fs.title,
                fs.description,
                fs.start_time,
                fs.end_time,
                fs.status,
                fs.created_at,
                fs.updated_at,
                COUNT(fsi.id)::int AS item_count
            FROM flash_sales fs
            LEFT JOIN flash_sale_items fsi ON fs.id = fsi.flash_sale_id
            ${whereSql}
            GROUP BY fs.id
            ORDER BY fs.start_time ASC, fs.id ASC
            LIMIT ${limitParam} OFFSET ${offsetParam}
        `;

        const dataRes = await executor.query(dataQuery, dataValues);

        return {
            flash_sales: dataRes.rows,
            pagination: {
                page,
                limit,
                total,
                total_pages: Math.ceil(total / limit) || 1
            }
        };
    }

    /**
     * Atomically transition a flash sale's status if its current status is in allowedSources.
     * Activating early updates start_time to CURRENT_TIMESTAMP so authoritative window checks hold.
     */
    async updateFlashSaleStatus(id, newStatus, allowedSources, client = null) {
        const executor = client || this.pool;
        const query = `
            UPDATE flash_sales
            SET status = $1,
                start_time = CASE
                    WHEN $1 = 'active' AND start_time > CURRENT_TIMESTAMP THEN CURRENT_TIMESTAMP
                    ELSE start_time
                END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
              AND status = ANY($3::varchar[])
              AND ($1 <> 'active' OR end_time > CURRENT_TIMESTAMP)
            RETURNING id, title, description, start_time, end_time, status, created_at, updated_at;
        `;
        const result = await executor.query(query, [newStatus, id, allowedSources]);
        return result.rows[0] || null;
    }

    /**
     * Try to acquire cluster-wide advisory lock for scheduler tick
     * Returns boolean true if lock acquired, false if busy
     */
    async acquireSchedulerLock(client, lockId = 10042) {
        const result = await client.query("SELECT pg_try_advisory_lock($1) AS acquired", [lockId]);
        return Boolean(result.rows[0]?.acquired);
    }

    /**
     * Release cluster-wide advisory lock for scheduler tick
     */
    async releaseSchedulerLock(client, lockId = 10042) {
        await client.query("SELECT pg_advisory_unlock($1)", [lockId]);
    }

    /**
     * Auto-activate scheduled sales whose start_time <= CURRENT_TIMESTAMP
     */
    async autoActivateScheduledSales(client) {
        const query = `
            UPDATE flash_sales
            SET status = 'active',
                updated_at = CURRENT_TIMESTAMP
            WHERE status = 'scheduled'
              AND start_time <= CURRENT_TIMESTAMP
            RETURNING id, title;
        `;
        const result = await client.query(query);
        return result.rows;
    }

    /**
     * Auto-complete active or paused sales whose end_time <= CURRENT_TIMESTAMP
     */
    async autoEndExpiredSales(client) {
        const query = `
            UPDATE flash_sales
            SET status = 'ended',
                updated_at = CURRENT_TIMESTAMP
            WHERE status IN ('active', 'paused')
              AND end_time <= CURRENT_TIMESTAMP
            RETURNING id, title;
        `;
        const result = await client.query(query);
        return result.rows;
    }
}

export default new FlashSaleRepository();
