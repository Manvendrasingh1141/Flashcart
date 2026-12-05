import express from "express";
import cors from "cors";
import authRouter from "./routes/user.route.js";
import adminRouter from "./routes/admin.route.js";
import adminApiRouter from "./routes/admin-api.route.js";
import categoryRouter from "./routes/category.route.js";
import orderRouter from "./routes/order.route.js";
import cookieParser from "cookie-parser";
import config from "./configs/env.js";
import { createProductRouter } from "./routes/product.route.js";
import { createAdminFlashSaleRouter, createPublicFlashSaleRouter } from "./routes/flash-sale.route.js";
import checkoutRouter from "./routes/checkout.route.js";
import paymentRouter from "./routes/payment.route.js";
import { authMiddleware } from "./middlewares/access.middleware.js";
import { adminAuthMiddleware, authorizeAdmin } from "./middlewares/admin-auth.middleware.js";
import { errorHandler, notFoundHandler } from "./middlewares/error.middleware.js";
import { publicRateLimiter, authRateLimiter, adminRateLimiter } from "./middlewares/rate-limit.middleware.js";
import { getMetrics, getMetricsContentType } from "./services/cache.metrics.js";
import { setOutboxPendingGauge } from "./services/metrics.service.js";
import { observabilityMiddleware } from "./middlewares/observability.middleware.js";
import { OutboxRepository } from "./repositories/outbox.repository.js";
import { checkReadiness } from "./lifecycle/shutdown.js";

import {
    validateCreateProduct,
    validateUpdateProduct,
    validateProductQuery,
    validateProductId,
    validateProductSKU
} from "./validators/product.validator.js";


const app = express();
app.set("trust proxy", config.TRUST_PROXY);

export { adminAuthMiddleware, authorizeAdmin };

const allowedCorsOrigins = String(config.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

app.use(
    cors({
        origin(origin, callback) {
            if (!origin || allowedCorsOrigins.includes(origin)) {
                return callback(null, true);
            }
            const corsError = new Error("Origin not allowed by CORS policy");
            corsError.statusCode = 403;
            corsError.code = "CORS_ORIGIN_FORBIDDEN";
            return callback(corsError);
        },
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Admin-Key"],
    })
);

const productRouter = createProductRouter({
    authenticate: authMiddleware,
    authorizeAdmin,

    validateCreateProduct,
    validateUpdateProduct,
    validateProductQuery,
    validateProductId,
    validateProductSKU
});

const adminFlashSaleRouter = createAdminFlashSaleRouter({
    authenticate: adminAuthMiddleware,
    authorizeAdmin
});

const publicFlashSaleRouter = createPublicFlashSaleRouter();


app.use(observabilityMiddleware);
const jsonBodyParser = express.json({
    verify: (req, _res, buf) => {
        if (Buffer.isBuffer(buf)) {
            req.rawBody = buf;
        }
    }
});
app.use((req, res, next) => {
    // Keep /api/v1/payments/webhook untouched for route-level express.raw() HMAC verification
    if (req.path === "/api/v1/payments/webhook") {
        return next();
    }
    return jsonBodyParser(req, res, next);
});
app.use(cookieParser());

// Kubernetes / load-balancer liveness & readiness probes (exempt from rate limiters)
app.get("/health/live", (_req, res) => {
    return res.status(200).json({
        status: "alive",
        uptime_seconds: Number(process.uptime().toFixed(2))
    });
});

app.get("/health/ready", async (_req, res) => {
    const result = await checkReadiness({
        dbPool: app.locals.readinessDbPool,
        redis: app.locals.readinessRedis
    });
    return res.status(result.ready ? 200 : 503).json(result);
});

// Expose Prometheus metrics endpoint
app.get("/metrics", async (_req, res, next) => {
    try {
        try {
            const pendingCount = await OutboxRepository.getPendingCount();
            setOutboxPendingGauge(pendingCount);
        } catch {
            // Fail open if database is unreachable during scrape
        }
        res.setHeader("Content-Type", getMetricsContentType());
        const metrics = await getMetrics();
        return res.send(metrics);
    } catch (error) {
        return next(error);
    }
});

// app.use("/api/products", productRouter);
app.use("/api/auth", authRateLimiter, authRouter);
app.use("/admin", adminAuthMiddleware, authorizeAdmin, adminRouter);
app.use("/api/v1/categories", publicRateLimiter, categoryRouter);
app.use("/api/v1/products", publicRateLimiter, productRouter);
app.use("/api/v1/flash-sales", publicRateLimiter, publicFlashSaleRouter);
app.use("/api/v1/admin/flash-sales", adminRateLimiter, adminFlashSaleRouter);
app.use("/api/v1/admin", adminRateLimiter, adminApiRouter);
app.use("/api/v1/orders", publicRateLimiter, orderRouter);
app.use("/api/v1/checkout", publicRateLimiter, checkoutRouter);
app.use("/api/v1/payments", publicRateLimiter, paymentRouter);

// 404 and Centralized Error Handling Middlewares
app.use(notFoundHandler);
app.use(errorHandler);

export default app;