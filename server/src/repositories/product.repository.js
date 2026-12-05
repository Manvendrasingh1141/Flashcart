
import pool from "../configs/postgres.js";

/*
|--------------------------------------------------------------------------
| Product Repository
|--------------------------------------------------------------------------
| Responsible only for PostgreSQL queries related to products.
| All queries use parameterized SQL to prevent SQL injection.
|--------------------------------------------------------------------------
*/

const PRODUCT_COLUMNS = `
    p.id,
    p.category_id,
    p.sku,
    p.name,
    p.description,
    p.price,
    p.currency,
    p.status,
    p.created_at,
    p.updated_at
`;

const PRODUCT_IMAGES_QUERY = `
    COALESCE(
        (
            SELECT json_agg(
                json_build_object(
                    'id', pi.id,
                    'image_url', pi.image_url,
                    'alt_text', pi.alt_text,
                    'display_order', pi.display_order,
                    'is_primary', pi.is_primary
                )
                ORDER BY pi.display_order ASC, pi.id ASC
            )
            FROM product_images pi
            WHERE pi.product_id = p.id
        ),
        '[]'::json
    ) AS images
`;

// Allowed sort columns. Never interpolate user-provided SQL identifiers.
const SORT_OPTIONS = {
    newest: "p.created_at DESC, p.id DESC",
    oldest: "p.created_at ASC, p.id ASC",
    price_low: "p.price ASC, p.id ASC",
    price_high: "p.price DESC, p.id DESC",
    name_asc: "p.name ASC, p.id ASC",
    name_desc: "p.name DESC, p.id DESC"
};

class ProductRepository {

    // 1. Create a product
    async createProduct(productData) {
        const {
            category_id,
            sku,
            name,
            description,
            price,
            currency = "INR",
            status = "draft"
        } = productData;

        const query = `
            INSERT INTO products (
                category_id,
                sku,
                name,
                description,
                price,
                currency,
                status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
        `;

        const values = [
            category_id ?? null,
            sku,
            name,
            description ?? null,
            price,
            currency,
            status
        ];

        const result = await pool.query(query, values);

        return result.rows[0];
    }


    // 2. Find a product by its ID, including images
    async findProductById(productId) {
        const query = `
            SELECT
                ${PRODUCT_COLUMNS},
                ${PRODUCT_IMAGES_QUERY}
            FROM products p
            WHERE p.id = $1
        `;

        const result = await pool.query(query, [productId]);

        return result.rows[0] ?? null;
    }


    // 3. Find a product by SKU
    async findProductBySKU(sku) {
        const query = `
            SELECT
                ${PRODUCT_COLUMNS},
                ${PRODUCT_IMAGES_QUERY}
            FROM products p
            WHERE LOWER(p.sku) = LOWER($1)
        `;

        const result = await pool.query(query, [sku]);

        return result.rows[0] ?? null;
    }


    // 4. Get products with filtering, searching and pagination
    async getProducts({
        page = 1,
        limit = 20,
        search,
        categoryId,
        status = "active",
        minPrice,
        maxPrice,
        sortBy = "newest"
    } = {}) {

        // Validate and normalize pagination values
        const currentPage = Math.max(1, Number(page) || 1);
        const pageSize = Math.min(
            100,
            Math.max(1, Number(limit) || 20)
        );

        const offset = (currentPage - 1) * pageSize;

        const conditions = [];
        const values = [];

        const addCondition = (sql, value) => {
            values.push(value);
            conditions.push(sql.replace("?", `$${values.length}`));
        };

        // Status filter
        if (status) {
            addCondition("p.status = ?", status);
        }

        // Category filter
        if (categoryId !== undefined && categoryId !== null) {
            addCondition("p.category_id = ?", categoryId);
        }

        // Search by product name, description or SKU
        if (search?.trim()) {
            const pattern = `%${search.trim()}%`;

            values.push(pattern, pattern, pattern);

            const start = values.length - 2;

            conditions.push(`
                (
                    p.name ILIKE $${start}
                    OR p.description ILIKE $${start + 1}
                    OR p.sku ILIKE $${start + 2}
                )
            `);
        }

        // Minimum price
        if (minPrice !== undefined && minPrice !== null) {
            addCondition("p.price >= ?", minPrice);
        }

        // Maximum price
        if (maxPrice !== undefined && maxPrice !== null) {
            addCondition("p.price <= ?", maxPrice);
        }

        const whereClause = conditions.length
            ? `WHERE ${conditions.join(" AND ")}`
            : "";

        // Only predefined sort expressions are allowed.
        const orderBy = SORT_OPTIONS[sortBy] ?? SORT_OPTIONS.newest;

        // Total matching records
        const countQuery = `
            SELECT COUNT(*)::INTEGER AS total
            FROM products p
            ${whereClause}
        `;

        const countResult = await pool.query(
            countQuery,
            values
        );

        const total = countResult.rows[0].total;

        // Fetch paginated products
        const dataQuery = `
            SELECT
                ${PRODUCT_COLUMNS},
                ${PRODUCT_IMAGES_QUERY}
            FROM products p
            ${whereClause}
            ORDER BY ${orderBy}
            LIMIT $${values.length + 1}
            OFFSET $${values.length + 2}
        `;

        const dataResult = await pool.query(
            dataQuery,
            [...values, pageSize, offset]
        );

        return {
            products: dataResult.rows,
            pagination: {
                page: currentPage,
                limit: pageSize,
                total,
                totalPages: Math.ceil(total / pageSize),
                hasNextPage: currentPage * pageSize < total,
                hasPreviousPage: currentPage > 1
            }
        };
    }


    // 5. Update product details
    async updateProduct(productId, updates) {

        const allowedFields = {
            category_id: "category_id",
            sku: "sku",
            name: "name",
            description: "description",
            price: "price",
            currency: "currency",
            status: "status"
        };

        const setClauses = [];
        const values = [];

        for (const [field, value] of Object.entries(updates)) {

            const column = allowedFields[field];

            if (!column) {
                continue;
            }

            values.push(value);
            setClauses.push(`${column} = $${values.length}`);
        }

        if (setClauses.length === 0) {
            return this.findProductById(productId);
        }

        // Update timestamp only when an actual update occurs.
        setClauses.push("updated_at = CURRENT_TIMESTAMP");

        values.push(productId);

        const query = `
            UPDATE products
            SET ${setClauses.join(", ")}
            WHERE id = $${values.length}
            RETURNING *
        `;

        const result = await pool.query(query, values);

        return result.rows[0] ?? null;
    }


    // 6. Delete a product
    async deleteProduct(productId) {
        const query = `
            DELETE FROM products
            WHERE id = $1
            RETURNING *
        `;

        const result = await pool.query(query, [productId]);

        return result.rows[0] ?? null;
    }
}

export default new ProductRepository();
