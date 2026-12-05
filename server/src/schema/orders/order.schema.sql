BEGIN;

-- ==========================================
-- ORDERS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE RESTRICT,

    reservation_id UUID NOT NULL
        REFERENCES inventory_reservations(id)
        ON DELETE RESTRICT,

    total_amount NUMERIC(12, 2) NOT NULL
        CHECK (total_amount >= 0),

    currency CHAR(3) NOT NULL DEFAULT 'INR'
        CHECK (currency ~ '^[A-Z]{3}$'),

    status VARCHAR(30) NOT NULL DEFAULT 'pending_payment'
        CHECK (status IN ('pending_payment', 'paid', 'cancelled', 'expired')),

    expires_at TIMESTAMPTZ NOT NULL,
    paid_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Invariant 1: Exactly one order can be linked to a reservation
    CONSTRAINT uq_order_reservation
        UNIQUE (reservation_id)
);

-- Index for user's order history lookups
CREATE INDEX IF NOT EXISTS idx_orders_user_status
ON orders (user_id, status);

-- Index for expiry queries
CREATE INDEX IF NOT EXISTS idx_orders_status_expires_at
ON orders (status, expires_at);


-- ==========================================
-- ORDER ITEMS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL
        REFERENCES orders(id)
        ON DELETE CASCADE,

    flash_sale_item_id BIGINT NOT NULL
        REFERENCES flash_sale_items(id)
        ON DELETE RESTRICT,

    product_id BIGINT NOT NULL
        REFERENCES products(id)
        ON DELETE RESTRICT,

    product_name VARCHAR(255) NOT NULL,
    product_sku VARCHAR(64) NOT NULL,

    unit_price NUMERIC(12, 2) NOT NULL
        CHECK (unit_price >= 0),

    quantity INTEGER NOT NULL
        CHECK (quantity > 0),

    total_price NUMERIC(12, 2) NOT NULL
        CHECK (total_price >= 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id
ON order_items (order_id);

COMMIT;
