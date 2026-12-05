
import productService from "../../services/product.service.js";

/*
|--------------------------------------------------------------------------
| Async Handler
|--------------------------------------------------------------------------
| Forwards asynchronous errors to Express error middleware.
| This also works with Express 4.
|--------------------------------------------------------------------------
*/

const asyncHandler = (handler) => {
    return (req, res, next) => {
        Promise.resolve(handler(req, res, next)).catch(next);
    };
};


/*
|--------------------------------------------------------------------------
| 1. Create Product
|--------------------------------------------------------------------------
| POST /api/v1/products
|--------------------------------------------------------------------------
*/

export const createProduct = asyncHandler(async (req, res) => {

    const product = await productService.createProduct(req.body);

    return res.status(201).json({
        success: true,
        message: "Product created successfully.",
        data: {
            product
        }
    });
});


/*
|--------------------------------------------------------------------------
| 2. Get Product By ID
|--------------------------------------------------------------------------
| GET /api/v1/products/:productId
|--------------------------------------------------------------------------
*/

export const getProductById = asyncHandler(async (req, res) => {

    const { productId } = req.params;

    const product = await productService.getProductById(productId);

    return res.status(200).json({
        success: true,
        message: "Product fetched successfully.",
        data: {
            product
        }
    });
});


/*
|--------------------------------------------------------------------------
| 3. Get Product By SKU
|--------------------------------------------------------------------------
| GET /api/v1/products/sku/:sku
|--------------------------------------------------------------------------
*/

export const getProductBySKU = asyncHandler(async (req, res) => {

    const { sku } = req.params;

    const product = await productService.getProductBySKU(sku);

    return res.status(200).json({
        success: true,
        message: "Product fetched successfully.",
        data: {
            product
        }
    });
});


/*
|--------------------------------------------------------------------------
| 4. Get Products
|--------------------------------------------------------------------------
| GET /api/v1/products
|--------------------------------------------------------------------------
*/

export const getProducts = asyncHandler(async (req, res) => {

    const {
        page,
        limit,
        search,
        categoryId,
        status,
        minPrice,
        maxPrice,
        sortBy
    } = req.query;

    const result = await productService.getProducts({
        page,
        limit,
        search,
        categoryId,
        status,
        minPrice,
        maxPrice,
        sortBy
    });

    return res.status(200).json({
        success: true,
        message: "Products fetched successfully.",
        data: result.products,
        pagination: result.pagination
    });
});


/*
|--------------------------------------------------------------------------
| 5. Update Product
|--------------------------------------------------------------------------
| PATCH /api/v1/products/:productId
|--------------------------------------------------------------------------
*/

export const updateProduct = asyncHandler(async (req, res) => {

    const { productId } = req.params;

    const updatedProduct = await productService.updateProduct(
        productId,
        req.body
    );

    return res.status(200).json({
        success: true,
        message: "Product updated successfully.",
        data: {
            product: updatedProduct
        }
    });
});


/*
|--------------------------------------------------------------------------
| 6. Delete Product
|--------------------------------------------------------------------------
| DELETE /api/v1/products/:productId
|--------------------------------------------------------------------------
*/

export const deleteProduct = asyncHandler(async (req, res) => {

    const { productId } = req.params;

    const deletedProduct = await productService.deleteProduct(
        productId
    );

    return res.status(200).json({
        success: true,
        message: "Product deleted successfully.",
        data: {
            product: deletedProduct
        }
    });
});
