BEGIN;

-- ==========================================
-- PAYMENT INTENTS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS payment_intents (
    id VARCHAR(120) PRIMARY KEY,

    order_id UUID NOT NULL
        REFERENCES orders(id)
        ON DELETE RESTRICT,

    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE RESTRICT,

    amount NUMERIC(12, 2) NOT NULL
        CHECK (amount > 0),

    currency CHAR(3) NOT NULL
        CHECK (currency ~ '^[A-Z]{3}$'),

    status VARCHAR(40) NOT NULL DEFAULT 'requires_payment_method'
        CHECK (status IN ('requires_payment_method', 'processing', 'succeeded', 'failed', 'cancelled')),

    client_secret TEXT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payment_intents_order_id
ON payment_intents (order_id);

CREATE INDEX IF NOT EXISTS idx_payment_intents_user_status
ON payment_intents (user_id, status);

COMMIT;
