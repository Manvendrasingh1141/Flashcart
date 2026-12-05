import { Router } from "express";
import pool from "../configs/postgres.js";
import { authMiddleware } from "../middlewares/access.middleware.js";
import { AppError } from "../utils/app-error.js";

const router = Router();
router.use(authMiddleware);

const ALLOWED_ORDER_STATUSES = [
  "pending_payment",
  "paid",
  "cancelled",
  "expired",
  "refunded",
];

/**
 * GET /api/v1/orders
 * List authenticated customer's orders with line items and payment summary
 */
router.get("/", async (req, res, next) => {
  try {
    const userId = req.user?.user_id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const offset = (page - 1) * limit;
    const status = req.query.status ? String(req.query.status).trim() : null;

    if (status && !ALLOWED_ORDER_STATUSES.includes(status)) {
      throw new AppError(
        `status must be one of: ${ALLOWED_ORDER_STATUSES.join(", ")}`,
        400,
        "VALIDATION_ERROR"
      );
    }

    const conditions = ["o.user_id = $1"];
    const values = [userId];
    if (status) {
      values.push(status);
      conditions.push(`o.status = $${values.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM orders o ${whereClause}`,
      values
    );
    const total = countResult.rows[0]?.total || 0;

    const ordersQuery = `
      SELECT
        o.*,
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
      LEFT JOIN LATERAL (
        SELECT id, status
        FROM payment_intents
        WHERE order_id = o.id
        ORDER BY created_at DESC
        LIMIT 1
      ) pi ON TRUE
      LEFT JOIN LATERAL (
        SELECT id, status
        FROM payment_refunds
        WHERE order_id = o.id
        ORDER BY created_at DESC
        LIMIT 1
      ) r ON TRUE
      ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}
    `;

    const dataResult = await pool.query(ordersQuery, [...values, limit, offset]);

    return res.status(200).json({
      success: true,
      data: {
        orders: dataResult.rows,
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
