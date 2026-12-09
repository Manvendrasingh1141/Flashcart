BEGIN;

-- 1. Allow passwordless external-identity accounts safely while keeping non-empty check when set
ALTER TABLE users.users
    ALTER COLUMN password_hash DROP NOT NULL;

ALTER TABLE users.users
    DROP CONSTRAINT IF EXISTS users_password_hash_not_empty;

ALTER TABLE users.users
    ADD CONSTRAINT users_password_hash_not_empty
    CHECK (password_hash IS NULL OR length(password_hash) > 0);

-- 2. Durable external OpenID Connect / OAuth identity mapping keyed by immutable provider subject (sub)
CREATE TABLE IF NOT EXISTS users.oauth_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE CASCADE,
    provider VARCHAR(32) NOT NULL
        CHECK (provider IN ('google')),
    provider_subject VARCHAR(255) NOT NULL,
    provider_email VARCHAR(254),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_oauth_provider_subject UNIQUE (provider, provider_subject),
    CONSTRAINT uq_oauth_user_provider UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_oauth_identities_user_id
ON users.oauth_identities (user_id);

COMMIT;
