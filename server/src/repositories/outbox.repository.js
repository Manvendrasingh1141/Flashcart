import pool from "../configs/postgres.js";

/**
 * Transactional Outbox Repository
 * Records domain events atomically within existing PostgreSQL ACID transactions.
 */
export class OutboxRepository {
  /**
   * Enqueue an outbox event inside the caller's database transaction client.
   * Uses ON CONFLICT DO NOTHING on (aggregate_type, aggregate_id, event_type) for idempotency.
   */
  static async enqueueEvent(
    { aggregateType, aggregateId, eventType, payload, availableAt = null },
    client = pool
  ) {
    const query = `
      INSERT INTO outbox_events (
        aggregate_type,
        aggregate_id,
        event_type,
        payload,
        status,
        available_at,
        created_at,
        updated_at
      ) VALUES (
        $1,
        $2,
        $3,
        $4::jsonb,
        'pending',
        COALESCE($5::timestamptz, CURRENT_TIMESTAMP),
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT (aggregate_type, aggregate_id, event_type) DO NOTHING
      RETURNING *;
    `;

    const result = await client.query(query, [
      aggregateType,
      String(aggregateId),
      eventType,
      JSON.stringify(payload || {}),
      availableAt,
    ]);

    return {
      enqueued: result.rowCount === 1,
      event: result.rows[0] || null,
    };
  }

  /**
   * Fetch all outbox events recorded for a given aggregate
   */
  static async getEventsByAggregate(aggregateType, aggregateId, client = pool) {
    const query = `
      SELECT *
      FROM outbox_events
      WHERE aggregate_type = $1
        AND aggregate_id = $2
      ORDER BY created_at ASC;
    `;
    const result = await client.query(query, [aggregateType, String(aggregateId)]);
    return result.rows;
  }

  /**
   * Count currently pending outbox events
   */
  static async getPendingCount(client = pool) {
    const query = `
      SELECT COUNT(*)::int AS pending_count
      FROM outbox_events
      WHERE status = 'pending';
    `;
    const result = await client.query(query);
    return result.rows[0]?.pending_count || 0;
  }

  /**
   * Fetch a single outbox event by ID
   */
  static async getEventById(eventId, client = pool) {
    const result = await client.query(`SELECT * FROM outbox_events WHERE id = $1;`, [eventId]);
    return result.rows[0] || null;
  }

  /**
   * Atomically claim a batch of eligible pending outbox events using FOR UPDATE SKIP LOCKED
   * so concurrent relay workers never contend on or double-claim the same rows.
   */
  static async claimPendingEvents({ batchSize = 50, aggregateIds = null } = {}) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const filterClause = Array.isArray(aggregateIds) && aggregateIds.length > 0
        ? "AND aggregate_id = ANY($2::varchar[])"
        : "";
      const params = Array.isArray(aggregateIds) && aggregateIds.length > 0
        ? [batchSize, aggregateIds.map(String)]
        : [batchSize];

      const selectQuery = `
        SELECT id
        FROM outbox_events
        WHERE status = 'pending'
          AND available_at <= CURRENT_TIMESTAMP
          ${filterClause}
        ORDER BY available_at ASC, created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED;
      `;
      const selected = await client.query(selectQuery, params);
      if (selected.rowCount === 0) {
        await client.query("COMMIT");
        return [];
      }

      const ids = selected.rows.map((r) => r.id);
      const updated = await client.query(
        `
        UPDATE outbox_events
        SET status = 'processing',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ANY($1::uuid[])
        RETURNING *;
        `,
        [ids]
      );

      await client.query("COMMIT");
      const orderMap = new Map(ids.map((id, idx) => [id, idx]));
      return updated.rows.sort((a, b) => orderMap.get(a.id) - orderMap.get(b.id));
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Mark an outbox event as successfully published
   */
  static async markPublished(eventId, client = pool) {
    const query = `
      UPDATE outbox_events
      SET status = 'published',
          published_at = CURRENT_TIMESTAMP,
          last_error = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND status = 'processing'
      RETURNING *;
    `;
    const result = await client.query(query, [eventId]);
    return result.rows[0] || null;
  }

  /**
   * Record a publish failure: schedule exponential backoff retry or mark dead-letter 'failed'
   */
  static async markRetryOrFailed(
    { eventId, errorMessage, maxRetries = 5, baseBackoffSeconds = 2 },
    client = pool
  ) {
    const query = `
      UPDATE outbox_events
      SET retry_count = retry_count + 1,
          last_error = $2,
          status = CASE
            WHEN retry_count + 1 >= $3 THEN 'failed'
            ELSE 'pending'
          END,
          available_at = CASE
            WHEN retry_count + 1 >= $3 THEN available_at
            ELSE CURRENT_TIMESTAMP + (LEAST(300, $4 * POWER(2, retry_count)) || ' seconds')::interval
          END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND status = 'processing'
      RETURNING *;
    `;
    const result = await client.query(query, [
      eventId,
      String(errorMessage || "Unknown publish error").slice(0, 1000),
      maxRetries,
      baseBackoffSeconds,
    ]);
    return result.rows[0] || null;
  }

  /**
   * Reclaim orphaned 'processing' events whose worker crashed or timed out
   */
  static async recoverStaleProcessingEvents(staleSeconds = 60, client = pool) {
    const intervalStr = `${Math.max(1, Math.floor(staleSeconds))} seconds`;
    const query = `
      UPDATE outbox_events
      SET status = 'pending',
          updated_at = CURRENT_TIMESTAMP
      WHERE status = 'processing'
        AND updated_at <= CURRENT_TIMESTAMP - $1::interval
      RETURNING *;
    `;
    const result = await client.query(query, [intervalStr]);
    return result.rows;
  }
}
