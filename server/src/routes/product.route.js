
import { Router } from "express";

import {
    createProduct,
    getProductById,
    getProductBySKU,
    getProducts,
    updateProduct,
    deleteProduct
} from "../controllers/products/product.controllers.js";


/*
|--------------------------------------------------------------------------
| Product Router
|--------------------------------------------------------------------------
| Middleware dependencies are injected from the existing project.
|
| Public:
|   GET  /
|   GET  /sku/:sku
|   GET  /:productId
|
| Admin only:
|   POST   /
|   PATCH  /:productId
|   DELETE /:productId
|--------------------------------------------------------------------------
*/

export const createProductRouter = ({
    authenticate,
    authorizeAdmin,

    validateCreateProduct,
    validateUpdateProduct,
    validateProductQuery,
    validateProductId,
    validateProductSKU
}) => {

    // Make sure all required middleware is supplied.
    const middlewareDependencies = {
        authenticate,
        authorizeAdmin,
        validateCreateProduct,
        validateUpdateProduct,
        validateProductQuery,
        validateProductId,
        validateProductSKU
    };

    for (const [name, middleware] of Object.entries(
        middlewareDependencies
    )) {
        if (typeof middleware !== "function") {
            throw new Error(
                `Product router requires a valid ${name} middleware.`
            );
        }
    }

    const router = Router();


    // ==========================================
    // PUBLIC ROUTES
    // ==========================================

    // GET /api/v1/products
    // List products with filters and pagination.
    router.get(
        "/",
        validateProductQuery,
        getProducts
    );


    // GET /api/v1/products/sku/:sku
    // Find product using SKU.
    router.get(
        "/sku/:sku",
        validateProductSKU,
        getProductBySKU
    );


    // GET /api/v1/products/:productId
    // Find product using ID.
    router.get(
        "/:productId",
        validateProductId,
        getProductById
    );


    // ==========================================
    // ADMIN-ONLY ROUTES
    // ==========================================

    // POST /api/v1/products
    // Create a new product.
    router.post(
        "/",
        authenticate,
        authorizeAdmin,
        validateCreateProduct,
        createProduct
    );


    // PATCH /api/v1/products/:productId
    // Update an existing product.
    router.patch(
        "/:productId",
        authenticate,
        authorizeAdmin,
        validateProductId,
        validateUpdateProduct,
        updateProduct
    );


    // DELETE /api/v1/products/:productId
    // Delete an existing product.
    router.delete(
        "/:productId",
        authenticate,
        authorizeAdmin,
        validateProductId,
        deleteProduct
    );


    return router;
};
