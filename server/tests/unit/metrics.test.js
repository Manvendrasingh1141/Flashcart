import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    recordCacheRequest,
    measureRedisOperation,
    measureDatabaseFallback,
    getMetrics,
    getMetricsContentType
} from "../../src/services/cache.metrics.js";

describe("Cache Metrics Service (Unit Tests)", () => {
    it("should record valid cache outcomes without throwing", () => {
        assert.doesNotThrow(() => recordCacheRequest("hit"));
        assert.doesNotThrow(() => recordCacheRequest("miss"));
        assert.doesNotThrow(() => recordCacheRequest("error"));
    });

    it("should reject invalid cache outcomes", () => {
        assert.throws(() => recordCacheRequest("invalid_outcome"), {
            message: "Invalid cache outcome."
        });
    });

    it("should measure synchronous/asynchronous Redis operations", async () => {
        const result = await measureRedisOperation("get", async () => {
            return "simulated_cache_val";
        });
        assert.equal(result, "simulated_cache_val");
    });

    it("should measure database fallback execution", async () => {
        const result = await measureDatabaseFallback("cache_miss", async () => {
            return { id: 1, name: "Sample DB Row" };
        });
        assert.equal(result.name, "Sample DB Row");
    });

    it("should export Prometheus metrics text with proper content type", async () => {
        const metrics = await getMetrics();
        const contentType = getMetricsContentType();

        assert.ok(typeof metrics === "string");
        assert.ok(metrics.includes("flashcart_cache_requests_total"));
        assert.ok(contentType.includes("text/plain"));
    });
});
