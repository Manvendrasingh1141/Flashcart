BEGIN;

-- Durable reservation idempotency ledger scoped per (user_id, idempotency_key).
-- Stores the request fingerprint and exact replay payload while remaining decoupled from
-- inventory_reservations lifecycle so expired idempotency cleanup never removes reservation history.
CREATE TABLE IF NOT EXISTS reservation_idempotency_keys (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE CASCADE,

    idempotency_key VARCHAR(255) NOT NULL,

    flash_sale_id BIGINT NOT NULL
        REFERENCES flash_sales(id)
        ON DELETE CASCADE,

    flash_sale_item_id BIGINT NOT NULL
        REFERENCES flash_sale_items(id)
        ON DELETE CASCADE,

    request_hash CHAR(64) NOT NULL,

    reservation_id UUID NULL
        REFERENCES inventory_reservations(id)
        ON DELETE SET NULL,

    response_status INTEGER NOT NULL DEFAULT 201,
    response_body JSONB NOT NULL DEFAULT '{}'::jsonb,

    expires_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '24 hours'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_reservation_idempotency_user_key
        UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_reservation_idempotency_expires_at
ON reservation_idempotency_keys (expires_at);

CREATE INDEX IF NOT EXISTS idx_reservation_idempotency_reservation_id
ON reservation_idempotency_keys (reservation_id);

-- Associate reservations directly with their originating idempotency key for auditability.
ALTER TABLE inventory_reservations
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);

CREATE INDEX IF NOT EXISTS idx_inventory_reservations_user_idempotency
ON inventory_reservations (user_id, idempotency_key)
WHERE idempotency_key IS NOT NULL;

COMMIT;
