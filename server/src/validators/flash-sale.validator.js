/*
|--------------------------------------------------------------------------
| Flash Sale Validators
|--------------------------------------------------------------------------
| Validates request payloads and parameters for flash sale administration.
| Forwards errors to Express centralized error middleware with HTTP 400.
|--------------------------------------------------------------------------
*/

const ALLOWED_CREATE_SALE_FIELDS = [
    "title",
    "description",
    "start_time",
    "end_time",
    "status",
    "items"
];

const ALLOWED_ITEM_FIELDS = [
    "product_id",
    "flash_price",
    "allocated_quantity",
    "max_per_user",
    "status"
];

const createValidationError = (message, details = null) => {
    const error = new Error(message);
    error.statusCode = 400;
    error.code = "VALIDATION_ERROR";
    error.details = details;
    return error;
};

const validationMiddleware = (validator) => {
    return (req, _res, next) => {
        try {
            validator(req);
            next();
        } catch (error) {
            next(error);
        }
    };
};

const assertObject = (value, fieldName = "Request body") => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw createValidationError(`${fieldName} must be a valid JSON object.`);
    }
};

const rejectUnknownFields = (object, allowedFields, objectName = "Request") => {
    const unknown = Object.keys(object).filter((f) => !allowedFields.includes(f));
    if (unknown.length > 0) {
        throw createValidationError(
            `${objectName} contains unsupported fields: ${unknown.join(", ")}.`
        );
    }
};

export const validateCreateFlashSale = validationMiddleware((req) => {
    assertObject(req.body);
    rejectUnknownFields(req.body, ALLOWED_CREATE_SALE_FIELDS);

    const { title, description, start_time, end_time, status, items } = req.body;

    if (typeof title !== "string" || title.trim().length === 0) {
        throw createValidationError("title is required and must be a non-empty string.");
    }
    if (title.trim().length > 200) {
        throw createValidationError("title must not exceed 200 characters.");
    }

    if (description !== undefined && description !== null) {
        if (typeof description !== "string") {
            throw createValidationError("description must be a string.");
        }
        if (description.length > 2000) {
            throw createValidationError("description must not exceed 2000 characters.");
        }
    }

    if (!start_time || typeof start_time !== "string" || isNaN(Date.parse(start_time))) {
        throw createValidationError("start_time is required and must be a valid ISO-8601 date string.");
    }

    if (!end_time || typeof end_time !== "string" || isNaN(Date.parse(end_time))) {
        throw createValidationError("end_time is required and must be a valid ISO-8601 date string.");
    }

    if (new Date(end_time) <= new Date(start_time)) {
        throw createValidationError("end_time must be strictly after start_time.");
    }

    if (status !== undefined) {
        const allowedStatuses = ["scheduled", "active"];
        if (!allowedStatuses.includes(status)) {
            throw createValidationError(`Initial status must be one of: ${allowedStatuses.join(", ")}.`);
        }
    }

    if (items !== undefined) {
        if (!Array.isArray(items)) {
            throw createValidationError("items must be an array of promotional items.");
        }
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            assertObject(item, `items[${i}]`);
            rejectUnknownFields(item, ALLOWED_ITEM_FIELDS, `items[${i}]`);

            if (item.product_id === undefined || !/^\d+$/.test(String(item.product_id))) {
                throw createValidationError(`items[${i}].product_id must be a positive integer.`);
            }
            if (typeof item.flash_price !== "number" || item.flash_price <= 0) {
                throw createValidationError(`items[${i}].flash_price must be a positive number.`);
            }
            if (!Number.isInteger(item.allocated_quantity) || item.allocated_quantity <= 0) {
                throw createValidationError(`items[${i}].allocated_quantity must be a positive integer.`);
            }
            if (item.max_per_user !== undefined) {
                if (!Number.isInteger(item.max_per_user) || item.max_per_user <= 0) {
                    throw createValidationError(`items[${i}].max_per_user must be a positive integer.`);
                }
            }
        }
    }
});

export const validateEnrollItem = validationMiddleware((req) => {
    assertObject(req.body);
    rejectUnknownFields(req.body, ALLOWED_ITEM_FIELDS);

    const { product_id, flash_price, allocated_quantity, max_per_user } = req.body;

    if (product_id === undefined || !/^\d+$/.test(String(product_id))) {
        throw createValidationError("product_id is required and must be a positive integer.");
    }

    if (typeof flash_price !== "number" || flash_price <= 0) {
        throw createValidationError("flash_price is required and must be a positive number.");
    }

    if (!Number.isInteger(allocated_quantity) || allocated_quantity <= 0) {
        throw createValidationError("allocated_quantity is required and must be a positive integer.");
    }

    if (max_per_user !== undefined) {
        if (!Number.isInteger(max_per_user) || max_per_user <= 0) {
            throw createValidationError("max_per_user must be a positive integer.");
        }
    }
});

export const validateFlashSaleId = validationMiddleware((req) => {
    const { id } = req.params;
    if (!id || !/^\d+$/.test(String(id)) || BigInt(id) <= 0n) {
        throw createValidationError("Flash sale ID must be a valid positive integer.");
    }
});

const ALLOWED_QUERY_FIELDS = ["status", "page", "limit"];

export const validatePublicFlashSaleQuery = validationMiddleware((req) => {
    rejectUnknownFields(req.query, ALLOWED_QUERY_FIELDS, "Query parameters");

    const { status, page, limit } = req.query;

    if (status !== undefined) {
        const allowedStatuses = ["active", "scheduled", "ended", "paused"];
        if (!allowedStatuses.includes(status)) {
            throw createValidationError(
                `status must be one of: ${allowedStatuses.join(", ")}.`
            );
        }
    }

    if (page !== undefined) {
        if (!/^\d+$/.test(String(page)) || parseInt(page, 10) < 1) {
            throw createValidationError("page must be an integer greater than or equal to 1.");
        }
    }

    if (limit !== undefined) {
        if (!/^\d+$/.test(String(limit)) || parseInt(limit, 10) < 1 || parseInt(limit, 10) > 50) {
            throw createValidationError("limit must be an integer between 1 and 50.");
        }
    }
});

const ALLOWED_UPDATE_STATUS_FIELDS = ["status"];

export const validateUpdateFlashSaleStatus = validationMiddleware((req) => {
    assertObject(req.body);
    rejectUnknownFields(req.body, ALLOWED_UPDATE_STATUS_FIELDS);

    const { status } = req.body;
    const allowedStatuses = ["active", "paused", "ended", "cancelled"];

    if (!status || typeof status !== "string" || !allowedStatuses.includes(status)) {
        throw createValidationError(
            `status is required and must be one of: ${allowedStatuses.join(", ")}.`
        );
    }
});
