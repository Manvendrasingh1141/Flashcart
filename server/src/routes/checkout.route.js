import { Router } from "express";
import { CheckoutController } from "../controllers/checkout/checkout.controller.js";
import { requireIdempotency } from "../middlewares/idempotency.middleware.js";
import { authMiddleware } from "../middlewares/access.middleware.js";

const router = Router();

// All checkout & order operations require an authenticated customer session
router.use(authMiddleware);

// POST /api/v1/checkout with Idempotency verification
router.post("/", requireIdempotency(), CheckoutController.checkout);

// POST /api/v1/checkout/orders/:orderId/cancel
router.post("/orders/:orderId/cancel", CheckoutController.cancelOrder);

// GET /api/v1/checkout/:orderId
router.get("/:orderId", CheckoutController.getOrder);

export default router;
