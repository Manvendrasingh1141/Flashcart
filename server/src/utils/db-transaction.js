import pool from "../configs/postgres.js";

export const POSTGRES_DEADLOCK_SQLSTATE = "40P01";

/**
 * Execute an arbitrary DB operation (e.g. a single-RTT atomic SQL statement) with
 * bounded exponential backoff + jitter retry on PostgreSQL deadlock errors (SQLSTATE 40P01).
 */
export async function withDeadlockRetry(
  fn,
  {
    maxDeadlockRetries = 3,
    baseDelayMs = 15,
    maxJitterMs = 25,
    onDeadlockRetry = null,
  } = {}
) {
  let attempt = 0;

  while (true) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (err?.code === POSTGRES_DEADLOCK_SQLSTATE && attempt < maxDeadlockRetries) {
        attempt += 1;
        if (typeof onDeadlockRetry === "function") {
          onDeadlockRetry(err, attempt);
        }
        const delayMs =
          baseDelayMs * Math.pow(2, attempt - 1) +
          Math.floor(Math.random() * maxJitterMs);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Execute an atomic PostgreSQL transaction with bounded exponential backoff + jitter
 * retry on transient deadlock errors (SQLSTATE 40P01).
 *
 * Canonical lock ordering must still be maintained across all transactions; retry is
 * strictly a defense-in-depth safeguard for transient lock contention.
 */
export async function withTransaction(
  fn,
  {
    dbPool = pool,
    maxDeadlockRetries = 3,
    baseDelayMs = 15,
    maxJitterMs = 25,
    onDeadlockRetry = null,
  } = {}
) {
  let attempt = 0;

  while (true) {
    const client = await dbPool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client, attempt);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});

      if (err?.code === POSTGRES_DEADLOCK_SQLSTATE && attempt < maxDeadlockRetries) {
        attempt += 1;
        if (typeof onDeadlockRetry === "function") {
          onDeadlockRetry(err, attempt);
        }
        const delayMs =
          baseDelayMs * Math.pow(2, attempt - 1) +
          Math.floor(Math.random() * maxJitterMs);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      throw err;
    } finally {
      client.release();
    }
  }
}
