import { Router } from "express";
import pool from "../configs/postgres.js";

const router = Router();

/**
 * GET /api/v1/categories
 * Public list of active product categories
 */
router.get("/", async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, parent_id, name, slug, description, status
       FROM categories
       WHERE status = 'active'
       ORDER BY name ASC, id ASC`
    );

    return res.status(200).json({
      success: true,
      data: {
        categories: result.rows,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
