BEGIN;

-- ==========================================
-- ADD PROVIDER METADATA FOR RAZORPAY TEST MODE
-- ==========================================

ALTER TABLE payment_intents
    ADD COLUMN IF NOT EXISTS provider VARCHAR(40) NOT NULL DEFAULT 'mock',
    ADD COLUMN IF NOT EXISTS provider_order_id VARCHAR(120),
    ADD COLUMN IF NOT EXISTS provider_payment_id VARCHAR(120),
    ADD COLUMN IF NOT EXISTS provider_status VARCHAR(60),
    ADD COLUMN IF NOT EXISTS amount_subunits BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_provider_order
ON payment_intents (provider, provider_order_id)
WHERE provider_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_provider_payment
ON payment_intents (provider, provider_payment_id)
WHERE provider_payment_id IS NOT NULL;

ALTER TABLE payment_refunds
    ADD COLUMN IF NOT EXISTS provider VARCHAR(40) NOT NULL DEFAULT 'mock',
    ADD COLUMN IF NOT EXISTS provider_refund_id VARCHAR(120),
    ADD COLUMN IF NOT EXISTS provider_status VARCHAR(60),
    ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_refunds_status
ON payment_refunds (status, updated_at);

COMMIT;
