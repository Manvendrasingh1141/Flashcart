BEGIN;

-- Durable audit trail for sensitive authentication & credential lifecycle events.
-- Never stores raw passwords, plaintext OTPs, or reset grants.
CREATE TABLE IF NOT EXISTS users.security_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users.users(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_security_events_user_created
ON users.security_events (user_id, created_at DESC);

COMMIT;
