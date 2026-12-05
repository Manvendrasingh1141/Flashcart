/**
 * Centralized Error Handling Middleware for FlashCart
 * 
 * Complies with Express error handling standards:
 * - 4-parameter error handler (err, req, res, next)
 * - Safe error response serialization (no stack trace exposure in production)
 * - Standardized error envelopes
 * - 404 Not Found fallback handler
 */

export const notFoundHandler = (req, res, _next) => {
    return res.status(404).json({
        success: false,
        error: {
            code: "ROUTE_NOT_FOUND",
            message: `Route ${req.method} ${req.originalUrl} not found.`
        }
    });
};

export const errorHandler = (err, req, res, _next) => {
    const statusCode = Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;

    const errorCode = err.code || (statusCode === 500 ? "INTERNAL_SERVER_ERROR" : "BAD_REQUEST");
    const message = err.message || "An unexpected error occurred.";

    // Log all 5xx server errors or unexpected exceptions with full stack trace & trace correlation
    if (statusCode >= 500) {
        const tracePrefix = req.traceContext?.traceId ? `[traceId=${req.traceContext.traceId}] ` : "";
        console.error(`[Server Error] ${tracePrefix}${req.method} ${req.originalUrl}:`, err);
    }

    return res.status(statusCode).json({
        success: false,
        error: {
            code: errorCode,
            message: statusCode >= 500 && process.env.NODE_ENV === "production"
                ? "An internal server error occurred."
                : message
        }
    });
};
