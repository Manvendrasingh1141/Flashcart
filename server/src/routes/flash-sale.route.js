import { Router } from "express";
import {
    createFlashSale,
    enrollFlashSaleItem,
    getAdminFlashSaleById,
    listAdminFlashSales,
    listPublicFlashSales,
    getPublicFlashSaleById,
    updateFlashSaleStatus,
    reserveFlashSaleItem
} from "../controllers/flash-sales/flash-sale.controller.js";
import { authMiddleware } from "../middlewares/access.middleware.js";
import { requireIdempotency } from "../middlewares/idempotency.middleware.js";
import { flashSalePurchaseRateLimiter } from "../middlewares/rate-limit.middleware.js";
import { InventoryReservationRepository } from "../repositories/inventory-reservation.repository.js";
import {
    validateCreateFlashSale,
    validateEnrollItem,
    validateFlashSaleId,
    validatePublicFlashSaleQuery,
    validateUpdateFlashSaleStatus
} from "../validators/flash-sale.validator.js";

/*
|--------------------------------------------------------------------------
| Admin Flash Sale Router
|--------------------------------------------------------------------------
| Handles campaign creation, product enrollment, and administrative queries.
| Guarded by authentication and admin authorization middlewares.
|--------------------------------------------------------------------------
*/
export const createAdminFlashSaleRouter = ({
    authenticate,
    authorizeAdmin
} = {}) => {
    const router = Router();

    const auth = authenticate || ((req, res, next) => next());
    const admin = authorizeAdmin || ((req, res, next) => next());

    // GET /api/v1/admin/flash-sales
    // List all flash sales across all statuses for Admin UI
    router.get(
        "/",
        auth,
        admin,
        listAdminFlashSales
    );

    // POST /api/v1/admin/flash-sales
    // Create a new flash sale campaign (optionally with initial items)
    router.post(
        "/",
        auth,
        admin,
        validateCreateFlashSale,
        createFlashSale
    );

    // POST /api/v1/admin/flash-sales/:id/items
    // Enroll a product item into an existing flash sale
    router.post(
        "/:id/items",
        auth,
        admin,
        validateFlashSaleId,
        validateEnrollItem,
        enrollFlashSaleItem
    );

    // GET /api/v1/admin/flash-sales/:id
    // Inspect a flash sale by ID with enrolled items and product data
    router.get(
        "/:id",
        auth,
        admin,
        validateFlashSaleId,
        getAdminFlashSaleById
    );

    // PATCH /api/v1/admin/flash-sales/:id/status
    // Atomically transition lifecycle status (active, paused, ended, cancelled)
    router.patch(
        "/:id/status",
        auth,
        admin,
        validateFlashSaleId,
        validateUpdateFlashSaleStatus,
        updateFlashSaleStatus
    );

    return router;
};

/*
|--------------------------------------------------------------------------
| Public Flash Sale Discovery Router
|--------------------------------------------------------------------------
| High-throughput cached catalog endpoints for client browsing.
|--------------------------------------------------------------------------
*/
export const createPublicFlashSaleRouter = () => {
    const router = Router();

    // GET /api/v1/flash-sales
    // Paginated list of active/scheduled/ended flash sales
    router.get(
        "/",
        validatePublicFlashSaleQuery,
        listPublicFlashSales
    );

    // GET /api/v1/flash-sales/:id
    // Detailed view with enrolled items, prices, discounts & remaining stock
    router.get(
        "/:id",
        validateFlashSaleId,
        getPublicFlashSaleById
    );

    // POST /api/v1/flash-sales/:saleId/items/:itemId/reserve
    // Reserve flash-sale inventory atomically for authenticated customer with Idempotency-Key enforcement
    const reserveIdempotencyMiddleware = requireIdempotency({
        scope: "reserve",
        cacheClientErrors: false,
        fingerprintFn: (req) => ({
            endpoint: "flash_sale_reserve",
            saleId: String(req.params?.saleId || ""),
            itemId: String(req.params?.itemId || ""),
            body: req.body || {},
        }),
        durableLookupFn: async (_req, { userId, idempotencyKey, bodyHash }) => {
            const existing = await InventoryReservationRepository.findIdempotencyRecord(
                userId,
                idempotencyKey
            );
            if (!existing || !existing.reservation_id) {
                return null;
            }
            if (existing.request_hash !== bodyHash) {
                return { payloadMismatch: true };
            }
            return {
                statusCode: existing.response_status || 201,
                body: existing.response_body,
            };
        },
    });

    router.post(
        "/:saleId/items/:itemId/reserve",
        authMiddleware,
        reserveIdempotencyMiddleware,
        ...flashSalePurchaseRateLimiter,
        reserveFlashSaleItem
    );

    return router;
};

export default createAdminFlashSaleRouter();
