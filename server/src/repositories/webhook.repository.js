import pool from "../configs/postgres.js";

export class WebhookRepository {
  /**
   * Atomically claim a webhook event for processing (supports safe retry on 'failed' or stale 'processing').
   * Returns { outcome: 'claimed' | 'reclaimed' | 'duplicate_processed' | 'in_progress', isNew: boolean, event }
   */
  static async claimEventForProcessing(
    { eventId, provider = "mock", eventType, payload, staleSeconds = 30 },
    client = pool
  ) {
    const insertRes = await client.query(
      `
      INSERT INTO processed_webhooks (
        event_id,
        provider,
        event_type,
        payload,
        status,
        attempts,
        processed_at,
        updated_at
      ) VALUES (
        $1,
        $2,
        $3,
        $4::jsonb,
        'processing',
        1,
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING *;
      `,
      [eventId, provider, eventType, JSON.stringify(payload)]
    );

    if (insertRes.rowCount === 1) {
      return {
        outcome: "claimed",
        isNew: true,
        event: insertRes.rows[0],
      };
    }

    const existingRes = await client.query(
      `SELECT * FROM processed_webhooks WHERE event_id = $1;`,
      [eventId]
    );
    const existing = existingRes.rows[0];

    if (existing?.status === "processed") {
      return {
        outcome: "duplicate_processed",
        isNew: false,
        event: existing,
      };
    }

    const intervalStr = `${Math.max(1, Math.floor(staleSeconds))} seconds`;
    const reclaimRes = await client.query(
      `
      UPDATE processed_webhooks
      SET status = 'processing',
          attempts = attempts + 1,
          last_error = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE event_id = $1
        AND (
          status = 'failed'
          OR (status = 'processing' AND updated_at <= CURRENT_TIMESTAMP - $2::interval)
        )
      RETURNING *;
      `,
      [eventId, intervalStr]
    );

    if (reclaimRes.rowCount === 1) {
      return {
        outcome: "reclaimed",
        isNew: true,
        event: reclaimRes.rows[0],
      };
    }

    const latestRes = await client.query(
      `SELECT * FROM processed_webhooks WHERE event_id = $1;`,
      [eventId]
    );
    const latest = latestRes.rows[0] || existing;

    if (latest?.status === "processed") {
      return {
        outcome: "duplicate_processed",
        isNew: false,
        event: latest,
      };
    }

    return {
      outcome: "in_progress",
      isNew: false,
      event: latest,
    };
  }

  /**
   * Transition a claimed webhook event from 'processing' -> 'processed'
   */
  static async markEventProcessed(eventId, client = pool) {
    const result = await client.query(
      `
      UPDATE processed_webhooks
      SET status = 'processed',
          last_error = NULL,
          completed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE event_id = $1
        AND status = 'processing'
      RETURNING *;
      `,
      [eventId]
    );
    return result.rows[0] || null;
  }

  /**
   * Transition a claimed webhook event from 'processing' -> 'failed' so gateway retries can recover safely
   */
  static async markEventFailed(eventId, errorMessage, client = pool) {
    const result = await client.query(
      `
      UPDATE processed_webhooks
      SET status = 'failed',
          last_error = $2,
          updated_at = CURRENT_TIMESTAMP
      WHERE event_id = $1
        AND status = 'processing'
      RETURNING *;
      `,
      [eventId, String(errorMessage || "Unknown webhook error").slice(0, 1000)]
    );
    return result.rows[0] || null;
  }

  /**
   * Backward-compatible idempotent webhook insert (marks 'processed' immediately)
   */
  static async recordEvent({ eventId, provider = "mock", eventType, payload }, client = pool) {
    const query = `
      INSERT INTO processed_webhooks (
        event_id,
        provider,
        event_type,
        payload,
        status,
        attempts,
        processed_at,
        completed_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        'processed',
        1,
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING *;
    `;
    const result = await client.query(query, [eventId, provider, eventType, JSON.stringify(payload)]);

    if (result.rowCount === 0) {
      return { isNew: false, eventId };
    }

    return { isNew: true, event: result.rows[0] };
  }

  /**
   * Fetch webhook processing record by ID
   */
  static async getEventById(eventId, client = pool) {
    const result = await client.query(
      `SELECT * FROM processed_webhooks WHERE event_id = $1;`,
      [eventId]
    );
    return result.rows[0] || null;
  }

  /**
   * Check if event has already completed processing
   */
  static async hasEvent(eventId, client = pool) {
    const query = `
      SELECT 1 FROM processed_webhooks WHERE event_id = $1 AND status = 'processed';
    `;
    const result = await client.query(query, [eventId]);
    return result.rowCount > 0;
  }
}
