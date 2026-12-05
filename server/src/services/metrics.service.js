import { Counter, Histogram, Gauge } from "prom-client";
import { metricsRegistry } from "./cache.metrics.js";

/*
|--------------------------------------------------------------------------
| HTTP Golden Signals
|--------------------------------------------------------------------------
*/

export const httpRequestsTotal = new Counter({
  name: "flashcart_http_requests_total",
  help: "Total number of HTTP requests handled by FlashCart.",
  labelNames: ["method", "route", "status_code"],
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: "flashcart_http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds.",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

/*
|--------------------------------------------------------------------------
| Flash-Sale & Checkout Domain Metrics
|--------------------------------------------------------------------------
*/

export const inventoryReservationsTotal = new Counter({
  name: "flashcart_inventory_reservations_total",
  help: "Total inventory reservation outcomes across Redis Lua & PostgreSQL.",
  labelNames: ["outcome"],
  registers: [metricsRegistry],
});

export const orderTransitionsTotal = new Counter({
  name: "flashcart_orders_transitions_total",
  help: "Total order lifecycle transitions.",
  labelNames: ["status"],
  registers: [metricsRegistry],
});

export const paymentWebhooksTotal = new Counter({
  name: "flashcart_payment_webhooks_total",
  help: "Total payment webhook events processed by event type and outcome.",
  labelNames: ["event_type", "outcome"],
  registers: [metricsRegistry],
});

export const outboxEventsTotal = new Counter({
  name: "flashcart_outbox_events_total",
  help: "Total outbox relay outcomes.",
  labelNames: ["outcome"],
  registers: [metricsRegistry],
});

export const outboxPendingGauge = new Gauge({
  name: "flashcart_outbox_pending_events",
  help: "Current number of pending events awaiting relay in outbox_events.",
  registers: [metricsRegistry],
});

/*
|--------------------------------------------------------------------------
| Safe Recording Helpers
|--------------------------------------------------------------------------
*/

export const recordHttpRequest = ({ method, route, statusCode, durationSeconds }) => {
  const labels = {
    method: String(method || "UNKNOWN").toUpperCase(),
    route: String(route || "unknown"),
    status_code: String(statusCode || 500),
  };
  httpRequestsTotal.inc(labels);
  if (typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds >= 0) {
    httpRequestDurationSeconds.observe(labels, durationSeconds);
  }
};

export const recordReservationMetric = (outcome) => {
  inventoryReservationsTotal.inc({ outcome: String(outcome || "unknown") });
};

export const recordOrderTransitionMetric = (status) => {
  orderTransitionsTotal.inc({ status: String(status || "unknown") });
};

export const recordWebhookMetric = (eventType, outcome) => {
  paymentWebhooksTotal.inc({
    event_type: String(eventType || "unknown"),
    outcome: String(outcome || "unknown"),
  });
};

export const recordOutboxMetric = (outcome) => {
  outboxEventsTotal.inc({ outcome: String(outcome || "unknown") });
};

export const setOutboxPendingGauge = (count) => {
  if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
    outboxPendingGauge.set(count);
  }
};
