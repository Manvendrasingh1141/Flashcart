import express, { Router } from "express";
import { PaymentController } from "../controllers/payments/payment.controller.js";
import { authMiddleware } from "../middlewares/access.middleware.js";

const router = Router();

// Webhook endpoint requires raw body parsing for accurate HMAC signature evaluation
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  PaymentController.handleWebhook
);

// POST /api/v1/payments/orders/:orderId/payment-intent
router.post("/orders/:orderId/payment-intent", authMiddleware, PaymentController.createIntent);

// POST /api/v1/payments/orders/:orderId/verify (Razorpay Standard Checkout verification)
router.post("/orders/:orderId/verify", authMiddleware, PaymentController.verifyCheckout);

// POST /api/v1/payments/orders/:orderId/sandbox-complete (non-production mock sandbox trigger)
router.post("/orders/:orderId/sandbox-complete", authMiddleware, PaymentController.sandboxComplete);

export default router;
