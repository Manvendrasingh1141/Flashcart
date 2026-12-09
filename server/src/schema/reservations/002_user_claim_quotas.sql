BEGIN;

-- Durable per-user, per-flash-sale-item claim counter enforcing max_per_user across
-- both pending holds and confirmed purchases for the lifetime of the campaign item.
CREATE TABLE IF NOT EXISTS flash_sale_user_claims (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    flash_sale_id BIGINT NOT NULL
        REFERENCES flash_sales(id)
        ON DELETE CASCADE,

    flash_sale_item_id BIGINT NOT NULL
        REFERENCES flash_sale_items(id)
        ON DELETE CASCADE,

    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE CASCADE,

    claimed_quantity INTEGER NOT NULL DEFAULT 0
        CHECK (claimed_quantity >= 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT uq_flash_sale_user_claim
        UNIQUE (flash_sale_item_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_user_claims_lookup
ON flash_sale_user_claims (flash_sale_item_id, user_id);

CREATE INDEX IF NOT EXISTS idx_reservations_user_item_active_confirmed
ON inventory_reservations (user_id, flash_sale_item_id, status)
WHERE status IN ('pending', 'confirmed');

-- Backfill existing pending and confirmed holds into durable user claim ledger
INSERT INTO flash_sale_user_claims (
    flash_sale_id,
    flash_sale_item_id,
    user_id,
    claimed_quantity
)
SELECT
    flash_sale_id,
    flash_sale_item_id,
    user_id,
    COALESCE(SUM(quantity), 0)::int AS claimed_quantity
FROM inventory_reservations
WHERE status IN ('pending', 'confirmed')
GROUP BY flash_sale_id, flash_sale_item_id, user_id
ON CONFLICT (flash_sale_item_id, user_id)
DO UPDATE SET
    claimed_quantity = GREATEST(flash_sale_user_claims.claimed_quantity, EXCLUDED.claimed_quantity),
    updated_at = CURRENT_TIMESTAMP;

COMMIT;
