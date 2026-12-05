import flashSaleService from "../../services/flash-sale.service.js";
import flashSaleRepository from "../../repositories/flash-sale.repository.js";
import pool from "../../configs/postgres.js";
import { InventoryReservationService } from "../../services/inventory-reservation.service.js";
import { AppError } from "../../utils/app-error.js";

const asyncHandler = (handler) => {
    return (req, res, next) => {
        Promise.resolve(handler(req, res, next)).catch(next);
    };
};

/**
 * POST /api/v1/admin/flash-sales
 * Create a new flash sale campaign
 */
export const createFlashSale = asyncHandler(async (req, res) => {
    const flashSale = await flashSaleService.createFlashSale(req.body);

    return res.status(201).json({
        success: true,
        message: "Flash sale created successfully.",
        data: {
            flash_sale: flashSale
        }
    });
});

/**
 * POST /api/v1/admin/flash-sales/:id/items
 * Enroll a product item into an existing flash sale
 */
export const enrollFlashSaleItem = asyncHandler(async (req, res) => {
    const item = await flashSaleService.enrollItem(req.params.id, req.body);

    return res.status(201).json({
        success: true,
        message: "Product enrolled in flash sale successfully.",
        data: {
            item
        }
    });
});

/**
 * GET /api/v1/admin/flash-sales/:id
 * Retrieve a flash sale by ID with enrolled items
 */
export const getAdminFlashSaleById = asyncHandler(async (req, res) => {
    const flashSale = await flashSaleService.getFlashSaleById(req.params.id);

    return res.status(200).json({
        success: true,
        data: {
            flash_sale: flashSale
        }
    });
});

/**
 * GET /api/v1/flash-sales
 * Public listing of flash sales with Cache-Aside
 */
export const listPublicFlashSales = asyncHandler(async (req, res) => {
    const status = req.query.status || "active";
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;

    const result = await flashSaleService.listPublicFlashSales({ status, page, limit });

    return res.status(200).json({
        success: true,
        data: result
    });
});

/**
 * GET /api/v1/flash-sales/:id
 * Public detail view with Cache-Aside & stampede protection
 */
export const getPublicFlashSaleById = asyncHandler(async (req, res) => {
    const flashSale = await flashSaleService.getPublicFlashSaleById(req.params.id);

    return res.status(200).json({
        success: true,
        data: {
            flash_sale: flashSale
        }
    });
});

/**
 * PATCH /api/v1/admin/flash-sales/:id/status
 * Transition flash sale status (active, paused, ended, cancelled)
 */
export const updateFlashSaleStatus = asyncHandler(async (req, res) => {
    const updated = await flashSaleService.updateSaleStatus(req.params.id, req.body.status);

    return res.status(200).json({
        success: true,
        message: `Flash sale status transitioned to '${updated.status}' successfully.`,
        data: {
            flash_sale: updated
        }
    });
});

/**
 * GET /api/v1/admin/flash-sales
 * Admin listing of flash sales across all lifecycle statuses (including cancelled)
 */
export const listAdminFlashSales = asyncHandler(async (req, res) => {
    const status = req.query.status && req.query.status !== "all" ? req.query.status : undefined;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const allowed = ["scheduled", "active", "paused", "ended", "cancelled"];
    if (status && !allowed.includes(status)) {
        throw new AppError(
            `status must be one of: ${allowed.join(", ")}.`,
            400,
            "VALIDATION_ERROR"
        );
    }

    const result = await flashSaleRepository.listFlashSales({ status, page, limit });

    return res.status(200).json({
        success: true,
        data: result
    });
});

/**
 * POST /api/v1/flash-sales/:saleId/items/:itemId/reserve
 * Atomically reserve flash-sale inventory for the authenticated customer
 */
export const reserveFlashSaleItem = asyncHandler(async (req, res) => {
    const userId = req.user?.user_id || req.user?.id;
    const { saleId, itemId } = req.params;
    const rawQuantity = req.body?.quantity ?? 1;

    if (!userId) {
        throw new AppError("Unauthorized", 401, "UNAUTHORIZED");
    }

    if (!/^\d+$/.test(String(saleId)) || !/^\d+$/.test(String(itemId))) {
        throw new AppError(
            "Flash sale ID and item ID must be positive integers.",
            400,
            "VALIDATION_ERROR"
        );
    }

    const quantity = Number(rawQuantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
        throw new AppError(
            "quantity must be an integer between 1 and 10.",
            400,
            "VALIDATION_ERROR"
        );
    }

    // Verify item belongs to the target flash sale before hitting Redis Lua reservation
    const itemCheck = await pool.query(
        `SELECT id, flash_sale_id
         FROM flash_sale_items
         WHERE id = $1
         LIMIT 1`,
        [itemId]
    );

    if (!itemCheck.rows.length || String(itemCheck.rows[0].flash_sale_id) !== String(saleId)) {
        throw new AppError(
            "Flash sale item not found for the specified campaign.",
            404,
            "ITEM_NOT_FOUND"
        );
    }

    const reservation = await InventoryReservationService.reserve({
        userId,
        flashSaleItemId: itemId,
        quantity,
        idempotencyKey: req.idempotency?.key || null,
        requestHash: req.idempotency?.hash || null,
    });

    const { _idempotentReplay, ...cleanReservation } = reservation;
    if (_idempotentReplay) {
        res.setHeader("X-Cache-Idempotency", "HIT");
    }

    return res.status(201).json({
        success: true,
        data: {
            reservation: cleanReservation
        }
    });
});
