import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pool from "../src/configs/postgres.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMA_ROOT = path.resolve(__dirname, "../src/schema");

/**
 * Dependency-ordered list of relational DDL migrations for FlashCart.
 * Optional seed files (e.g. products/product.seed.sql) are excluded from core migrations.
 */
export const MIGRATION_ORDER = [
  "users/users.sql",
  "users/002_user_roles.sql",
  "users/003_security_events.sql",
  "users/004_oauth_identities.sql",
  "auth/auth.schema.sql",
  "products/product.schema.sql",
  "flash-sales/flash_sale.schema.sql",
  "reservations/reservation.schema.sql",
  "reservations/002_user_claim_quotas.sql",
  "reservations/003_reservation_idempotency.sql",
  "orders/order.schema.sql",
  "payments/payment.schema.sql",
  "payments/webhook.schema.sql",
  "payments/002_webhook_processing_state.sql",
  "payments/refund.schema.sql",
  "payments/003_razorpay_provider_fields.sql",
  "outbox/outbox.schema.sql",
];

/**
 * Ensure schema_migrations tracking table exists and run pending migrations idempotently.
 */
export async function runMigrations({
  dbPool = pool,
  schemaRoot = SCHEMA_ROOT,
  files = MIGRATION_ORDER,
  logger = console,
} = {}) {
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedRes = await dbPool.query(`SELECT filename FROM schema_migrations;`);
  const appliedSet = new Set(appliedRes.rows.map((r) => r.filename));

  const applied = [];
  const skipped = [];

  for (const relPath of files) {
    if (appliedSet.has(relPath)) {
      skipped.push(relPath);
      continue;
    }

    const fullPath = path.join(schemaRoot, relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Migration file not found: ${fullPath}`);
    }

    const rawSql = fs.readFileSync(fullPath, "utf8");
    const sql = rawSql.replace(/^\s*BEGIN;\s*/i, "").replace(/\s*COMMIT;\s*$/i, "");
    const client = await dbPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;`,
        [relPath]
      );
      await client.query("COMMIT");
      applied.push(relPath);
      logger.log?.(`[Migrate] Applied ${relPath}`);
    } catch (err) {
      await client.query("ROLLBACK");
      // Handle pre-existing non-IF-NOT-EXISTS baseline tables if --baseline flag is set
      if (process.argv.includes("--baseline") && (err.code === "42P07" || err.code === "42710")) {
        await dbPool.query(
          `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;`,
          [relPath]
        );
        skipped.push(relPath);
        logger.log?.(`[Migrate] Baselined existing schema ${relPath}`);
      } else {
        throw err;
      }
    } finally {
      client.release();
    }
  }

  return { applied, skipped };
}

const isMainModule =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("migrate.js");

if (isMainModule) {
  runMigrations()
    .then((summary) => {
      console.log("[Migrate] Complete:", summary);
      return pool.end();
    })
    .catch(async (err) => {
      console.error("[Migrate] Failed:", err);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}
