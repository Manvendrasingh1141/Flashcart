BEGIN;

-- ==========================================
-- 1. FLASH SALES TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS flash_sales (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    title VARCHAR(200) NOT NULL,
    description TEXT,

    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'active', 'paused', 'ended', 'cancelled')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT flash_sales_title_not_empty
        CHECK (LENGTH(BTRIM(title)) > 0),

    CONSTRAINT flash_sales_time_window_valid
        CHECK (end_time > start_time)
);

CREATE INDEX IF NOT EXISTS idx_flash_sales_status_window
ON flash_sales (status, start_time, end_time);


-- ==========================================
-- 2. FLASH SALE ITEMS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS flash_sale_items (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    flash_sale_id BIGINT NOT NULL
        REFERENCES flash_sales(id)
        ON DELETE CASCADE,

    product_id BIGINT NOT NULL
        REFERENCES products(id)
        ON DELETE RESTRICT,

    flash_price NUMERIC(12, 2) NOT NULL
        CHECK (flash_price >= 0),

    allocated_quantity INTEGER NOT NULL
        CHECK (allocated_quantity > 0),

    reserved_quantity INTEGER NOT NULL DEFAULT 0
        CHECK (reserved_quantity >= 0),

    sold_quantity INTEGER NOT NULL DEFAULT 0
        CHECK (sold_quantity >= 0),

    max_per_user INTEGER NOT NULL DEFAULT 1
        CHECK (max_per_user > 0),

    status VARCHAR(20) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'out_of_stock', 'cancelled')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_flash_sale_product
        UNIQUE (flash_sale_id, product_id),

    -- Durable invariant: reserved + sold cannot exceed allocated inventory!
    CONSTRAINT check_quantity_balance
        CHECK (reserved_quantity + sold_quantity <= allocated_quantity)
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_items_sale_status
ON flash_sale_items (flash_sale_id, status);

CREATE INDEX IF NOT EXISTS idx_flash_sale_items_product
ON flash_sale_items (product_id);

COMMIT;
