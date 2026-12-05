import {
    Registry,
    Counter,
    Histogram,
    collectDefaultMetrics
} from "prom-client";

import { performance } from "node:perf_hooks";


/*
|--------------------------------------------------------------------------
| Prometheus Registry
|--------------------------------------------------------------------------
*/

export const metricsRegistry = new Registry();

metricsRegistry.setDefaultLabels({
    application: "flashcart"
});

// Collect Node.js metrics such as memory and event-loop statistics.
collectDefaultMetrics({
    register: metricsRegistry
});


/*
|--------------------------------------------------------------------------
| 1. Cache Request Counter
|--------------------------------------------------------------------------
| Tracks successful cache hits, misses and Redis read errors.
|--------------------------------------------------------------------------
*/

const cacheRequests = new Counter({
    name: "flashcart_cache_requests_total",
    help: "Total number of product cache requests.",
    labelNames: ["outcome"],
    registers: [metricsRegistry]
});


/*
|--------------------------------------------------------------------------
| 2. Redis Operation Duration
|--------------------------------------------------------------------------
| Measures Redis GET, SET and DEL latency.
| Values are recorded in seconds.
|--------------------------------------------------------------------------
*/

const redisOperationDuration = new Histogram({
    name: "flashcart_redis_operation_duration_seconds",
    help: "Duration of Redis operations in seconds.",
    labelNames: ["operation"],
    buckets: [
        0.001,
        0.005,
        0.01,
        0.025,
        0.05,
        0.1,
        0.25,
        0.5,
        1,
        2.5,
        5
    ],
    registers: [metricsRegistry]
});


/*
|--------------------------------------------------------------------------
| 3. Redis Error Counter
|--------------------------------------------------------------------------
| Tracks Redis failures by operation.
|--------------------------------------------------------------------------
*/

const redisErrors = new Counter({
    name: "flashcart_redis_errors_total",
    help: "Total number of failed Redis operations.",
    labelNames: ["operation"],
    registers: [metricsRegistry]
});


/*
|--------------------------------------------------------------------------
| 4. PostgreSQL Fallback Counter
|--------------------------------------------------------------------------
| Tracks requests served from PostgreSQL because of:
| - Redis cache miss
| - Redis read failure
|--------------------------------------------------------------------------
*/

const databaseFallbacks = new Counter({
    name: "flashcart_product_database_fallbacks_total",
    help: "Total number of product reads falling back to PostgreSQL.",
    labelNames: ["reason"],
    registers: [metricsRegistry]
});


/*
|--------------------------------------------------------------------------
| 5. PostgreSQL Fallback Duration
|--------------------------------------------------------------------------
| Measures database read latency during cache fallback.
|--------------------------------------------------------------------------
*/

const databaseFallbackDuration = new Histogram({
    name: "flashcart_product_database_fallback_duration_seconds",
    help: "Duration of PostgreSQL product fallback queries.",
    labelNames: ["reason"],
    buckets: [
        0.005,
        0.01,
        0.025,
        0.05,
        0.1,
        0.25,
        0.5,
        1,
        2.5,
        5
    ],
    registers: [metricsRegistry]
});


/*
|--------------------------------------------------------------------------
| Metric Recording Functions
|--------------------------------------------------------------------------
*/

// Record cache hit, miss or error.
export const recordCacheRequest = (outcome) => {

    const allowedOutcomes = [
        "hit",
        "miss",
        "error"
    ];

    if (!allowedOutcomes.includes(outcome)) {
        throw new Error("Invalid cache outcome.");
    }

    cacheRequests.inc({ outcome });
};


/*
|--------------------------------------------------------------------------
| Measure Redis Operation
|--------------------------------------------------------------------------
| Example:
|
| await measureRedisOperation(
|     "get",
|     () => redis.get(cacheKey)
| );
|--------------------------------------------------------------------------
*/

export const measureRedisOperation = async (
    operation,
    callback
) => {

    const allowedOperations = [
        "get",
        "set",
        "del"
    ];

    if (!allowedOperations.includes(operation)) {
        throw new Error("Invalid Redis operation.");
    }

    const endTimer = redisOperationDuration.startTimer({
        operation
    });

    try {
        return await callback();

    } catch (error) {

        redisErrors.inc({ operation });

        throw error;

    } finally {

        endTimer();
    }
};


/*
|--------------------------------------------------------------------------
| Measure PostgreSQL Fallback
|--------------------------------------------------------------------------
*/

export const measureDatabaseFallback = async (
    reason,
    callback
) => {

    const allowedReasons = [
        "cache_miss",
        "redis_error"
    ];

    if (!allowedReasons.includes(reason)) {
        throw new Error("Invalid fallback reason.");
    }

    databaseFallbacks.inc({ reason });

    const startTime = performance.now();

    try {
        return await callback();

    } finally {

        const duration =
            (performance.now() - startTime) / 1000;

        databaseFallbackDuration.observe(
            { reason },
            duration
        );
    }
};


/*
|--------------------------------------------------------------------------
| Expose Prometheus Metrics
|--------------------------------------------------------------------------
*/

export const getMetrics = async () => {
    return metricsRegistry.metrics();
};

export const getMetricsContentType = () => {
    return metricsRegistry.contentType;
};
