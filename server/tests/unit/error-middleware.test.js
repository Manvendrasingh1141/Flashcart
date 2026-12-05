import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { errorHandler, notFoundHandler } from "../../src/middlewares/error.middleware.js";

describe("Error Handling Middleware (Unit Tests)", () => {
    it("should handle 404 for unknown routes cleanly", () => {
        const req = { method: "POST", originalUrl: "/api/unknown" };
        let responseStatus = null;
        let responseJson = null;

        const res = {
            status(code) {
                responseStatus = code;
                return this;
            },
            json(data) {
                responseJson = data;
                return this;
            }
        };

        notFoundHandler(req, res, () => {});

        assert.equal(responseStatus, 404);
        assert.equal(responseJson.success, false);
        assert.equal(responseJson.error.code, "ROUTE_NOT_FOUND");
    });

    it("should format operational errors correctly", () => {
        const customError = new Error("Product with this SKU exists");
        customError.statusCode = 409;
        customError.code = "PRODUCT_SKU_ALREADY_EXISTS";

        const req = { method: "POST", originalUrl: "/api/v1/products" };
        let responseStatus = null;
        let responseJson = null;

        const res = {
            status(code) {
                responseStatus = code;
                return this;
            },
            json(data) {
                responseJson = data;
                return this;
            }
        };

        errorHandler(customError, req, res, () => {});

        assert.equal(responseStatus, 409);
        assert.equal(responseJson.success, false);
        assert.equal(responseJson.error.code, "PRODUCT_SKU_ALREADY_EXISTS");
        assert.equal(responseJson.error.message, "Product with this SKU exists");
    });

    it("should sanitize unexpected 500 errors in production", () => {
        const previousEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";

        const internalError = new Error("Database password leaked in connection string");
        // No statusCode set -> defaults to 500

        const req = { method: "GET", originalUrl: "/api/v1/products" };
        let responseStatus = null;
        let responseJson = null;

        const res = {
            status(code) {
                responseStatus = code;
                return this;
            },
            json(data) {
                responseJson = data;
                return this;
            }
        };

        errorHandler(internalError, req, res, () => {});

        process.env.NODE_ENV = previousEnv;

        assert.equal(responseStatus, 500);
        assert.equal(responseJson.success, false);
        assert.equal(responseJson.error.code, "INTERNAL_SERVER_ERROR");
        assert.equal(responseJson.error.message, "An internal server error occurred.");
    });
});
