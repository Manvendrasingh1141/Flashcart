import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    validateProductId,
    validateProductSKU,
    validateCreateProduct,
    validateProductQuery
} from "../../src/validators/product.validator.js";

describe("Product Validators (Unit Tests)", () => {
    describe("validateProductId", () => {
        it("should accept a valid numeric product ID", () => {
            const req = { params: { productId: "123" } };
            let calledNext = false;
            let errorReceived = null;

            validateProductId(req, {}, (err) => {
                calledNext = true;
                errorReceived = err;
            });

            assert.equal(calledNext, true);
            assert.equal(errorReceived, undefined);
        });

        it("should reject non-numeric product ID", () => {
            const req = { params: { productId: "abc-invalid" } };
            let errorReceived = null;

            validateProductId(req, {}, (err) => {
                errorReceived = err;
            });

            assert.ok(errorReceived instanceof Error);
            assert.equal(errorReceived.statusCode, 400);
            assert.equal(errorReceived.code, "VALIDATION_ERROR");
        });

        it("should reject negative or zero product ID", () => {
            const req = { params: { productId: "-5" } };
            let errorReceived = null;

            validateProductId(req, {}, (err) => {
                errorReceived = err;
            });

            assert.ok(errorReceived instanceof Error);
            assert.equal(errorReceived.statusCode, 400);
        });
    });

    describe("validateProductSKU", () => {
        it("should accept a valid alphanumeric SKU", () => {
            const req = { params: { sku: "IPHONE-15-PRO" } };
            let calledNext = false;

            validateProductSKU(req, {}, (err) => {
                calledNext = true;
            });

            assert.equal(calledNext, true);
        });

        it("should reject an empty SKU", () => {
            const req = { params: { sku: "   " } };
            let errorReceived = null;

            validateProductSKU(req, {}, (err) => {
                errorReceived = err;
            });

            assert.ok(errorReceived instanceof Error);
            assert.equal(errorReceived.statusCode, 400);
        });
    });

    describe("validateCreateProduct", () => {
        it("should accept valid product creation payload", () => {
            const req = {
                body: {
                    category_id: "1",
                    sku: "VALID-SKU-100",
                    name: "Valid Product Name",
                    description: "Detailed product description.",
                    price: 199.99,
                    currency: "INR",
                    status: "active"
                }
            };

            let calledNext = false;
            validateCreateProduct(req, {}, (err) => {
                if (!err) calledNext = true;
            });

            assert.equal(calledNext, true);
        });

        it("should reject negative prices", () => {
            const req = {
                body: {
                    category_id: "1",
                    sku: "NEGATIVE-PRICE",
                    name: "Negative Price Item",
                    price: "-50.00"
                }
            };

            let errorReceived = null;
            validateCreateProduct(req, {}, (err) => {
                errorReceived = err;
            });

            assert.ok(errorReceived instanceof Error);
            assert.equal(errorReceived.statusCode, 400);
        });

        it("should reject unknown extraneous payload fields", () => {
            const req = {
                body: {
                    category_id: "1",
                    sku: "EXTRA-FIELD-SKU",
                    name: "Product With Hack",
                    price: "50.00",
                    is_admin_flag: true
                }
            };

            let errorReceived = null;
            validateCreateProduct(req, {}, (err) => {
                errorReceived = err;
            });

            assert.ok(errorReceived instanceof Error);
            assert.equal(errorReceived.statusCode, 400);
        });
    });
});
