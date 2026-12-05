import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { recordHttpRequest } from "../services/metrics.service.js";

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

/**
 * Parse W3C traceparent header or generate a fresh traceId + spanId
 */
export const extractOrCreateTraceContext = (headers = {}) => {
  const incoming = headers["traceparent"];
  const match = typeof incoming === "string" ? TRACEPARENT_REGEX.exec(incoming.trim()) : null;

  const traceId = match ? match[1].toLowerCase() : crypto.randomBytes(16).toString("hex");
  const parentSpanId = match ? match[2].toLowerCase() : null;
  const spanId = crypto.randomBytes(8).toString("hex");
  const traceFlags = match ? match[3].toLowerCase() : "01";
  const traceparent = `00-${traceId}-${spanId}-${traceFlags}`;

  return {
    traceId,
    spanId,
    parentSpanId,
    traceparent,
  };
};

/**
 * Express middleware attaching W3C trace correlation headers & recording Prometheus HTTP metrics
 */
export const observabilityMiddleware = (req, res, next) => {
  const startTime = performance.now();
  const traceContext = extractOrCreateTraceContext(req.headers);

  req.traceContext = traceContext;
  res.setHeader("X-Request-Id", traceContext.traceId);
  res.setHeader("traceparent", traceContext.traceparent);

  res.on("finish", () => {
    const durationSeconds = (performance.now() - startTime) / 1000;
    const normalizedRoute = req.route?.path
      ? `${req.baseUrl || ""}${req.route.path}`
      : res.statusCode === 404
        ? "__not_found__"
        : req.path || "/";

    // Skip self-scrape metric inflation noise if desired, or record cleanly
    recordHttpRequest({
      method: req.method,
      route: normalizedRoute,
      statusCode: res.statusCode,
      durationSeconds,
    });
  });

  next();
};
