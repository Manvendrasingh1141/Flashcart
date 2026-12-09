BEGIN;

-- ==========================================
-- ADD DURABLE PROCESSING STATE TO WEBHOOKS
-- ==========================================

ALTER TABLE processed_webhooks
    ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'processing',
    ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_error TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Historical rows recorded prior to Step 69 without status had completed processing
UPDATE processed_webhooks
SET status = 'processed',
    completed_at = COALESCE(completed_at, processed_at),
    updated_at = COALESCE(updated_at, processed_at)
WHERE status = 'processing'
  AND completed_at IS NULL
  AND last_error IS NULL
  AND attempts = 1
  AND processed_at < CURRENT_TIMESTAMP - INTERVAL '1 second';

ALTER TABLE processed_webhooks
    DROP CONSTRAINT IF EXISTS processed_webhooks_status_check;

ALTER TABLE processed_webhooks
    ADD CONSTRAINT processed_webhooks_status_check
        CHECK (status IN ('processing', 'processed', 'failed'));

ALTER TABLE processed_webhooks
    DROP CONSTRAINT IF EXISTS processed_webhooks_attempts_check;

ALTER TABLE processed_webhooks
    ADD CONSTRAINT processed_webhooks_attempts_check
        CHECK (attempts >= 1);

CREATE INDEX IF NOT EXISTS idx_processed_webhooks_status_updated
ON processed_webhooks (status, updated_at);

COMMIT;
