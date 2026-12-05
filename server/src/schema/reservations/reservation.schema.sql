BEGIN;

-- ==========================================
-- INVENTORY RESERVATIONS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS inventory_reservations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    flash_sale_id BIGINT NOT NULL
        REFERENCES flash_sales(id)
        ON DELETE RESTRICT,

    flash_sale_item_id BIGINT NOT NULL
        REFERENCES flash_sale_items(id)
        ON DELETE RESTRICT,

    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE RESTRICT,

    quantity INTEGER NOT NULL
        CHECK (quantity > 0),

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'expired', 'cancelled')),

    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Guardrail: Expiration must be strictly in the future relative to creation
    CONSTRAINT check_reservation_expiry_window
        CHECK (expires_at > created_at)
);

-- 1. Anti-hoarding Partial Unique Index:
-- A user can have at most ONE 'pending' reservation per flash sale item at any given time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_pending_item_reservation
ON inventory_reservations (user_id, flash_sale_item_id)
WHERE status = 'pending';

-- 2. Fast User Query Index:
CREATE INDEX IF NOT EXISTS idx_reservations_user_status
ON inventory_reservations (user_id, status);

-- 3. Expiry & Reconciliation Index (for BullMQ / cron reaper queries):
CREATE INDEX IF NOT EXISTS idx_reservations_pending_reaper
ON inventory_reservations (status, expires_at)
WHERE status = 'pending';

-- 4. Item Stock Aggregation Index:
CREATE INDEX IF NOT EXISTS idx_reservations_item_status
ON inventory_reservations (flash_sale_item_id, status);

COMMIT;
