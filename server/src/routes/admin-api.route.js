import { Router } from "express";
import pool from "../configs/postgres.js";
import productService from "../services/product.service.js";
import { adminAuthMiddleware, authorizeAdmin } from "../middlewares/admin-auth.middleware.js";
import { AppError } from "../utils/app-error.js";

const router = Router();
router.use(adminAuthMiddleware, authorizeAdmin);

const ALLOWED_PRODUCT_STATUSES = ["draft", "active", "archived"];
const ALLOWED_ORDER_STATUSES = [
  "pending_payment",
  "paid",
  "cancelled",
  "expired",
  "refunded",
];

/**
 * GET /api/v1/admin/overview
 * Real PostgreSQL operational overview for Admin Dashboard
 */
router.get("/overview", async (_req, res, next) => {
  try {
    const [productsRes, salesRes, ordersRes, revenueRes, resvRes, outboxRes] =
      await Promise.all([
        pool.query(`SELECT status, COUNT(*)::int AS count FROM products GROUP BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM flash_sales GROUP BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
        pool.query(
          `SELECT currency, COALESCE(SUM(total_amount), 0)::numeric(14,2) AS gross_revenue, COUNT(*)::int AS paid_count
           FROM orders
           WHERE status = 'paid'
           GROUP BY currency`
        ),
        pool.query(
          `SELECT COUNT(*)::int AS active_reservations
           FROM inventory_reservations
           WHERE status = 'pending' AND expires_at > CURRENT_TIMESTAMP`
        ),
        pool.query(
          `SELECT status, COUNT(*)::int AS count
           FROM outbox_events
           GROUP BY status`
        ),
      ]);

    const toMap = (rows) =>
      rows.reduce((acc, row) => {
        acc[row.status] = row.count;
        return acc;
      }, {});

    return res.status(200).json({
      success: true,
      data: {
        products_by_status: toMap(productsRes.rows),
        flash_sales_by_status: toMap(salesRes.rows),
        orders_by_status: toMap(ordersRes.rows),
        paid_revenue_by_currency: revenueRes.rows,
        active_reservations: resvRes.rows[0]?.active_reservations || 0,
        outbox_by_status: toMap(outboxRes.rows),
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/admin/products
 * List catalog products across all statuses (draft, active, archived)
 */
router.get("/products", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const search = req.query.search ? String(req.query.search).trim() : undefined;
    const categoryId = req.query.categoryId ? String(req.query.categoryId).trim() : undefined;
    const sortBy = req.query.sortBy ? String(req.query.sortBy).trim() : "newest";
    const status = req.query.status && req.query.status !== "all" ? String(req.query.status).trim() : undefined;

    if (status && !ALLOWED_PRODUCT_STATUSES.includes(status)) {
      throw new AppError(
        `status must be one of: ${ALLOWED_PRODUCT_STATUSES.join(", ")}`,
        400,
        "VALIDATION_ERROR"
      );
    }

    const result = await productService.getProducts({
      page,
      limit,
      search,
      categoryId,
      status: status ?? null,
      sortBy,
    });

    return res.status(200).json({
      success: true,
      data: result.products,
      pagination: result.pagination,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/admin/orders
 * List orders for administrative inspection
 */
router.get("/orders", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const status = req.query.status && req.query.status !== "all" ? String(req.query.status).trim() : null;

    if (status && !ALLOWED_ORDER_STATUSES.includes(status)) {
      throw new AppError(
        `status must be one of: ${ALLOWED_ORDER_STATUSES.join(", ")}`,
        400,
        "VALIDATION_ERROR"
      );
    }

    const conditions = [];
    const values = [];
    if (status) {
      values.push(status);
      conditions.push(`o.status = $${values.length}`);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM orders o ${whereClause}`,
      values
    );
    const total = countRes.rows[0]?.total || 0;

    const query = `
      SELECT
        o.*,
        u.full_name AS customer_name,
        u.email AS customer_email,
        pi.id AS payment_intent_id,
        pi.status AS payment_status,
        r.id AS refund_id,
        r.status AS refund_status,
        COALESCE(
          (
            SELECT json_agg(oi ORDER BY oi.created_at ASC)
            FROM order_items oi
            WHERE oi.order_id = o.id
          ),
          '[]'::json
        ) AS items
      FROM orders o
      LEFT JOIN users.users u ON u.id = o.user_id
      LEFT JOIN LATERAL (
        SELECT id, status FROM payment_intents WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) pi ON TRUE
      LEFT JOIN LATERAL (
        SELECT id, status FROM payment_refunds WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) r ON TRUE
      ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}
    `;

    const ordersRes = await pool.query(query, [...values, limit, offset]);

    return res.status(200).json({
      success: true,
      data: {
        orders: ordersRes.rows,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
          hasNextPage: page * limit < total,
          hasPreviousPage: page > 1,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
