BEGIN;

-- ==========================================
-- 1. EXTEND ORDERS & PAYMENT INTENTS STATUSES FOR REFUNDS
-- ==========================================

ALTER TABLE orders
    DROP CONSTRAINT IF EXISTS orders_status_check;

ALTER TABLE orders
    ADD CONSTRAINT orders_status_check
        CHECK (status IN ('pending_payment', 'paid', 'cancelled', 'expired', 'refunded'));

ALTER TABLE payment_intents
    DROP CONSTRAINT IF EXISTS payment_intents_status_check;

ALTER TABLE payment_intents
    ADD CONSTRAINT payment_intents_status_check
        CHECK (status IN ('requires_payment_method', 'processing', 'succeeded', 'failed', 'cancelled', 'refunded'));


-- ==========================================
-- 2. PAYMENT REFUNDS AUDIT TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS payment_refunds (
    id VARCHAR(120) PRIMARY KEY,

    order_id UUID NOT NULL
        REFERENCES orders(id)
        ON DELETE RESTRICT,

    payment_intent_id VARCHAR(120) NOT NULL
        REFERENCES payment_intents(id)
        ON DELETE RESTRICT,

    amount NUMERIC(12, 2) NOT NULL
        CHECK (amount > 0),

    currency CHAR(3) NOT NULL
        CHECK (currency ~ '^[A-Z]{3}$'),

    reason VARCHAR(80) NOT NULL DEFAULT 'inventory_expired',

    status VARCHAR(40) NOT NULL DEFAULT 'succeeded'
        CHECK (status IN ('pending', 'succeeded', 'failed')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Prevent duplicate refunds for the same payment intent
    CONSTRAINT uq_payment_refunds_intent
        UNIQUE (payment_intent_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_refunds_order_id
ON payment_refunds (order_id);

COMMIT;
