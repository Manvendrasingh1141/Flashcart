BEGIN;

-- ==========================================
-- TRANSACTIONAL OUTBOX EVENTS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    aggregate_type VARCHAR(50) NOT NULL,
    aggregate_id VARCHAR(120) NOT NULL,
    event_type VARCHAR(80) NOT NULL,
    payload JSONB NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'published', 'failed')),

    retry_count INTEGER NOT NULL DEFAULT 0
        CHECK (retry_count >= 0),

    last_error TEXT,
    available_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- Prevents duplicate emission of identical lifecycle events for the same aggregate
    CONSTRAINT uq_outbox_aggregate_event
        UNIQUE (aggregate_type, aggregate_id, event_type)
);

-- Partial index keeps pending relay polling fast regardless of historical table size
CREATE INDEX IF NOT EXISTS idx_outbox_pending_available
ON outbox_events (available_at, created_at)
WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_outbox_aggregate_lookup
ON outbox_events (aggregate_type, aggregate_id);

COMMIT;
