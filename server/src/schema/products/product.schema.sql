
BEGIN;

-- ==========================================
-- 1. CATEGORIES
-- ==========================================

CREATE TABLE categories (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    parent_id BIGINT REFERENCES categories(id)
        ON DELETE SET NULL,

    name VARCHAR(120) NOT NULL,
    slug VARCHAR(140) NOT NULL,
    description TEXT,

    status VARCHAR(20) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT categories_name_not_empty
        CHECK (LENGTH(BTRIM(name)) > 0),

    CONSTRAINT categories_slug_not_empty
        CHECK (LENGTH(BTRIM(slug)) > 0)
);

CREATE UNIQUE INDEX idx_categories_slug_unique
ON categories (LOWER(slug));

CREATE INDEX idx_categories_parent_id
ON categories(parent_id);


-- ==========================================
-- 2. PRODUCTS
-- ==========================================

CREATE TABLE products (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    category_id BIGINT REFERENCES categories(id)
        ON DELETE SET NULL,

    sku VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,

    price NUMERIC(12, 2) NOT NULL
        CHECK (price >= 0),

    currency CHAR(3) NOT NULL DEFAULT 'INR'
        CHECK (currency ~ '^[A-Z]{3}$'),

    status VARCHAR(20) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'archived')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT products_name_not_empty
        CHECK (LENGTH(BTRIM(name)) > 0),

    CONSTRAINT products_sku_not_empty
        CHECK (LENGTH(BTRIM(sku)) > 0)
);

CREATE UNIQUE INDEX idx_products_sku_unique
ON products (LOWER(sku));

CREATE INDEX idx_products_category_status
ON products(category_id, status);

CREATE INDEX idx_products_active_listing
ON products(created_at DESC, id DESC)
WHERE status = 'active';


-- ==========================================
-- 3. PRODUCT IMAGES
-- ==========================================

CREATE TABLE product_images (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    product_id BIGINT NOT NULL
        REFERENCES products(id)
        ON DELETE CASCADE,

    image_url TEXT NOT NULL,
    alt_text VARCHAR(255),

    display_order INTEGER NOT NULL DEFAULT 0
        CHECK (display_order >= 0),

    is_primary BOOLEAN NOT NULL DEFAULT FALSE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT product_images_url_not_empty
        CHECK (LENGTH(BTRIM(image_url)) > 0)
);

CREATE INDEX idx_product_images_product_id
ON product_images(product_id, display_order, id);

CREATE UNIQUE INDEX idx_product_images_primary
ON product_images(product_id)
WHERE is_primary = TRUE;

COMMIT;
