
/*
|--------------------------------------------------------------------------
| Product Validators
|--------------------------------------------------------------------------
| Validates product request bodies, route parameters and query parameters.
|
| Errors are forwarded to the centralized Express error middleware.
|--------------------------------------------------------------------------
*/

const VALID_PRODUCT_STATUSES = [
    "draft",
    "active",
    "archived"
];

const VALID_SORT_OPTIONS = [
    "newest",
    "oldest",
    "price_low",
    "price_high",
    "name_asc",
    "name_desc"
];

const ALLOWED_CREATE_FIELDS = [
    "category_id",
    "sku",
    "name",
    "description",
    "price",
    "currency",
    "status"
];

const ALLOWED_UPDATE_FIELDS = [
    "category_id",
    "sku",
    "name",
    "description",
    "price",
    "currency",
    "status"
];

const MAX_BIGINT = 9223372036854775807n;
const MAX_PRODUCT_PRICE = "9999999999.99";


/*
|--------------------------------------------------------------------------
| Common Validation Helpers
|--------------------------------------------------------------------------
*/

const createValidationError = (message, details = null) => {
    const error = new Error(message);

    error.statusCode = 400;
    error.code = "VALIDATION_ERROR";
    error.details = details;

    return error;
};


const validationMiddleware = (validator) => {
    return (req, res, next) => {
        try {
            validator(req);
            next();
        } catch (error) {
            next(error);
        }
    };
};


const assertObject = (value, fieldName) => {
    if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        throw createValidationError(
            `${fieldName} must be a valid object.`
        );
    }
};


const rejectUnknownFields = (object, allowedFields) => {
    const unknownFields = Object.keys(object).filter(
        (field) => !allowedFields.includes(field)
    );

    if (unknownFields.length > 0) {
        throw createValidationError(
            "Request contains unsupported fields.",
            { unknownFields }
        );
    }
};


const validateString = (
    value,
    fieldName,
    {
        required = false,
        minLength = 1,
        maxLength = 255
    } = {}
) => {
    if (value === undefined && !required) {
        return undefined;
    }

    if (typeof value !== "string") {
        throw createValidationError(
            `${fieldName} must be a string.`
        );
    }

    const trimmedValue = value.trim();

    if (trimmedValue.length < minLength) {
        throw createValidationError(
            `${fieldName} must contain at least ${minLength} characters.`
        );
    }

    if (trimmedValue.length > maxLength) {
        throw createValidationError(
            `${fieldName} cannot exceed ${maxLength} characters.`
        );
    }

    if (/[\u0000-\u001F\u007F]/.test(trimmedValue)) {
        throw createValidationError(
            `${fieldName} contains invalid control characters.`
        );
    }

    return trimmedValue;
};


/*
|--------------------------------------------------------------------------
| BIGINT Validation
|--------------------------------------------------------------------------
| PostgreSQL BIGINT supports signed 64-bit integers.
| Keep IDs as strings to avoid JavaScript precision loss.
|--------------------------------------------------------------------------
*/

const validateBigIntId = (value, fieldName) => {

    const normalizedValue =
        typeof value === "number" && Number.isSafeInteger(value)
            ? String(value)
            : value;

    if (
        typeof normalizedValue !== "string" ||
        !/^[1-9]\d*$/.test(normalizedValue)
    ) {
        throw createValidationError(
            `${fieldName} must be a positive integer.`
        );
    }

    try {
        const parsedValue = BigInt(normalizedValue);

        if (parsedValue > MAX_BIGINT) {
            throw createValidationError(
                `${fieldName} exceeds the supported database range.`
            );
        }

    } catch (error) {
        if (error.statusCode === 400) {
            throw error;
        }

        throw createValidationError(
            `${fieldName} must be a valid integer.`
        );
    }

    return normalizedValue;
};


/*
|--------------------------------------------------------------------------
| Price Validation
|--------------------------------------------------------------------------
| Matches PostgreSQL NUMERIC(12,2).
|--------------------------------------------------------------------------
*/

const validatePrice = (value, fieldName = "price") => {

    if (
        typeof value !== "number" ||
        !Number.isFinite(value)
    ) {
        throw createValidationError(
            `${fieldName} must be a valid number.`
        );
    }

    const priceString = String(value);

    if (
        !/^\d+(\.\d{1,2})?$/.test(priceString) ||
        priceString.length > MAX_PRODUCT_PRICE.length ||
        compareDecimalStrings(priceString, MAX_PRODUCT_PRICE) > 0
    ) {
        throw createValidationError(
            `${fieldName} must be between 0 and ${MAX_PRODUCT_PRICE}, with at most two decimal places.`
        );
    }

    return value;
};


// Compare non-negative decimal strings without floating-point arithmetic.
const decimalToMinorUnits = (value) => {
    const [whole, fraction = ""] = String(value).split(".");

    return (
        BigInt(whole) * 100n +
        BigInt(fraction.padEnd(2, "0"))
    );
};


const compareDecimalStrings = (first, second) => {
    const firstValue = decimalToMinorUnits(first);
    const secondValue = decimalToMinorUnits(second);

    if (firstValue < secondValue) return -1;
    if (firstValue > secondValue) return 1;

    return 0;
};


/*
|--------------------------------------------------------------------------
| Optional Field Validators
|--------------------------------------------------------------------------
*/

const validateCategoryId = (value) => {

    if (value === null) {
        return null;
    }

    return validateBigIntId(value, "category_id");
};


const validateDescription = (value) => {

    if (value === null) {
        return null;
    }

    const description = validateString(
        value,
        "description",
        {
            minLength: 0,
            maxLength: 10000
        }
    );

    return description || null;
};


const validateCurrency = (value) => {

    const currency = validateString(
        value,
        "currency",
        {
            minLength: 3,
            maxLength: 3
        }
    ).toUpperCase();

    if (!/^[A-Z]{3}$/.test(currency)) {
        throw createValidationError(
            "Currency must be a valid three-letter currency code."
        );
    }

    return currency;
};


const validateStatus = (value) => {

    const status = validateString(
        value,
        "status"
    ).toLowerCase();

    if (!VALID_PRODUCT_STATUSES.includes(status)) {
        throw createValidationError(
            `Status must be one of: ${VALID_PRODUCT_STATUSES.join(", ")}.`
        );
    }

    return status;
};


const validateSKU = (value) => {

    const sku = validateString(
        value,
        "sku",
        {
            required: true,
            minLength: 1,
            maxLength: 64
        }
    );

    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sku)) {
        throw createValidationError(
            "SKU contains unsupported characters."
        );
    }

    return sku.toUpperCase();
};


const validateProductName = (value) => {
    return validateString(
        value,
        "name",
        {
            required: true,
            minLength: 1,
            maxLength: 255
        }
    );
};


/*
|--------------------------------------------------------------------------
| 1. Create Product Validator
|--------------------------------------------------------------------------
*/

export const validateCreateProduct = validationMiddleware((req) => {

    assertObject(req.body, "Request body");

    rejectUnknownFields(
        req.body,
        ALLOWED_CREATE_FIELDS
    );

    const body = req.body;

    // Required fields
    body.sku = validateSKU(body.sku);
    body.name = validateProductName(body.name);
    body.price = validatePrice(body.price);

    // Optional fields
    if (body.category_id !== undefined) {
        body.category_id = validateCategoryId(body.category_id);
    }

    if (body.description !== undefined) {
        body.description = validateDescription(body.description);
    }

    if (body.currency !== undefined) {
        body.currency = validateCurrency(body.currency);
    }

    if (body.status !== undefined) {
        body.status = validateStatus(body.status);
    }

});


/*
|--------------------------------------------------------------------------
| 2. Update Product Validator
|--------------------------------------------------------------------------
*/

export const validateUpdateProduct = validationMiddleware((req) => {

    assertObject(req.body, "Request body");

    rejectUnknownFields(
        req.body,
        ALLOWED_UPDATE_FIELDS
    );

    const body = req.body;

    if (Object.keys(body).length === 0) {
        throw createValidationError(
            "At least one product field must be provided."
        );
    }

    if (body.sku !== undefined) {
        body.sku = validateSKU(body.sku);
    }

    if (body.name !== undefined) {
        body.name = validateProductName(body.name);
    }

    if (body.price !== undefined) {
        body.price = validatePrice(body.price);
    }

    if (body.category_id !== undefined) {
        body.category_id = validateCategoryId(body.category_id);
    }

    if (body.description !== undefined) {
        body.description = validateDescription(body.description);
    }

    if (body.currency !== undefined) {
        body.currency = validateCurrency(body.currency);
    }

    if (body.status !== undefined) {
        body.status = validateStatus(body.status);
    }

});


/*
|--------------------------------------------------------------------------
| 3. Product ID Validator
|--------------------------------------------------------------------------
*/

export const validateProductId = validationMiddleware((req) => {

    req.params.productId = validateBigIntId(
        req.params.productId,
        "productId"
    );

});


/*
|--------------------------------------------------------------------------
| 4. Product SKU Parameter Validator
|--------------------------------------------------------------------------
*/

export const validateProductSKU = validationMiddleware((req) => {

    req.params.sku = validateSKU(req.params.sku);

});


/*
|--------------------------------------------------------------------------
| 5. Product Query Validator
|--------------------------------------------------------------------------
| Public product listings only expose active products.
| Administrative listing of drafts/archived products should be separate.
|--------------------------------------------------------------------------
*/

export const validateProductQuery = validationMiddleware((req) => {

    const query = req.query;

    // Query parameters must be scalar strings.
    for (const [field, value] of Object.entries(query)) {
        if (typeof value !== "string") {
            throw createValidationError(
                `${field} must have a single string value.`
            );
        }
    }

    const allowedQueryFields = [
        "page",
        "limit",
        "search",
        "categoryId",
        "status",
        "minPrice",
        "maxPrice",
        "sortBy"
    ];

    rejectUnknownFields(query, allowedQueryFields);


    // Pagination
    if (query.page !== undefined) {

        if (!/^[1-9]\d*$/.test(query.page)) {
            throw createValidationError(
                "page must be a positive integer."
            );
        }

        const page = Number(query.page);

        if (!Number.isSafeInteger(page)) {
            throw createValidationError(
                "page is outside the supported range."
            );
        }

        query.page = page;
    }


    if (query.limit !== undefined) {

        if (!/^[1-9]\d*$/.test(query.limit)) {
            throw createValidationError(
                "limit must be a positive integer."
            );
        }

        const limit = Number(query.limit);

        if (
            !Number.isSafeInteger(limit) ||
            limit > 100
        ) {
            throw createValidationError(
                "limit must be between 1 and 100."
            );
        }

        query.limit = limit;
    }


    // Search
    if (query.search !== undefined) {

        query.search = validateString(
            query.search,
            "search",
            {
                minLength: 1,
                maxLength: 100
            }
        );
    }


    // Category filter
    if (query.categoryId !== undefined) {

        query.categoryId = validateBigIntId(
            query.categoryId,
            "categoryId"
        );
    }


    // Public route is restricted to active products.
    if (
        query.status !== undefined &&
        query.status !== "active"
    ) {
        throw createValidationError(
            "Public product listing only supports active products."
        );
    }


    // Minimum price
    if (query.minPrice !== undefined) {

        if (
            !/^\d+(\.\d{1,2})?$/.test(query.minPrice) ||
            compareDecimalStrings(
                query.minPrice,
                MAX_PRODUCT_PRICE
            ) > 0
        ) {
            throw createValidationError(
                "minPrice must be a valid non-negative price with at most two decimal places."
            );
        }
    }


    // Maximum price
    if (query.maxPrice !== undefined) {

        if (
            !/^\d+(\.\d{1,2})?$/.test(query.maxPrice) ||
            compareDecimalStrings(
                query.maxPrice,
                MAX_PRODUCT_PRICE
            ) > 0
        ) {
            throw createValidationError(
                "maxPrice must be a valid non-negative price with at most two decimal places."
            );
        }
    }


    // Ensure minimum price does not exceed maximum price.
    if (
        query.minPrice !== undefined &&
        query.maxPrice !== undefined &&
        compareDecimalStrings(
            query.minPrice,
            query.maxPrice
        ) > 0
    ) {
        throw createValidationError(
            "minPrice cannot be greater than maxPrice."
        );
    }


    // Sorting
    if (query.sortBy !== undefined) {

        if (!VALID_SORT_OPTIONS.includes(query.sortBy)) {
            throw createValidationError(
                `sortBy must be one of: ${VALID_SORT_OPTIONS.join(", ")}.`
            );
        }
    }

});
