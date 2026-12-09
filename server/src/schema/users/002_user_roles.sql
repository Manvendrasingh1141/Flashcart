BEGIN;

-- 1. Add authoritative database role column (safe default: 'customer')
ALTER TABLE users.users
    ADD COLUMN IF NOT EXISTS role VARCHAR(24) NOT NULL DEFAULT 'customer';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'users_role_check'
    ) THEN
        ALTER TABLE users.users
            ADD CONSTRAINT users_role_check
            CHECK (role IN ('customer', 'admin'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_role
ON users.users (role);

-- 2. Durable role-change audit log (records promotions/demotions without secrets)
CREATE TABLE IF NOT EXISTS users.role_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    target_user_id UUID NOT NULL
        REFERENCES users.users(id)
        ON DELETE CASCADE,

    previous_role VARCHAR(24) NOT NULL
        CHECK (previous_role IN ('customer', 'admin')),

    new_role VARCHAR(24) NOT NULL
        CHECK (new_role IN ('customer', 'admin')),

    actor VARCHAR(120) NOT NULL,
    reason TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_role_audit_logs_target
ON users.role_audit_logs (target_user_id, created_at DESC);

COMMIT;
