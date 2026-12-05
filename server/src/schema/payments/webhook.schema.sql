BEGIN;

-- ==========================================
-- PROCESSED WEBHOOKS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id VARCHAR(120) PRIMARY KEY,
    provider VARCHAR(40) NOT NULL DEFAULT 'mock',
    event_type VARCHAR(80) NOT NULL,
    payload JSONB,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_processed_webhooks_processed_at
ON processed_webhooks (processed_at);

COMMIT;
