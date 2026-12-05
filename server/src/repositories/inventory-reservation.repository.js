import pool from "../configs/postgres.js";
import { withTransaction, withDeadlockRetry } from "../utils/db-transaction.js";

/**
 * Inventory Reservation Repository
 * PostgreSQL durable persistence and reconciliation for flash sale reservations
 */
export class InventoryReservationRepository {
  /**
   * Look up an unexpired durable reservation idempotency record for (userId, idempotencyKey).
   */
  static async findIdempotencyRecord(userId, idempotencyKey, client = pool) {
    if (!userId || !idempotencyKey) return null;
    const result = await client.query(
      `
      SELECT
        id,
        user_id,
        idempotency_key,
        flash_sale_id,
        flash_sale_item_id,
        request_hash,
        reservation_id,
        response_status,
        response_body,
        expires_at
      FROM reservation_idempotency_keys
      WHERE user_id = $1
        AND idempotency_key = $2
        AND expires_at > CURRENT_TIMESTAMP
      LIMIT 1;
      `,
      [userId, idempotencyKey]
    );
    return result.rows[0] || null;
  }
  /**
   * Fetch flash sale item with its parent sale status
   */
  static async getFlashSaleItemDetails(flashSaleItemId, client = pool) {
    const query = `
      SELECT 
        fsi.id,
        fsi.flash_sale_id,
        fsi.product_id,
        fsi.flash_price,
        fsi.allocated_quantity,
        fsi.reserved_quantity,
        fsi.sold_quantity,
        fsi.max_per_user,
        fsi.status AS item_status,
        fs.status AS sale_status,
        fs.start_time,
        fs.end_time,
        CURRENT_TIMESTAMP AS db_now
      FROM flash_sale_items fsi
      JOIN flash_sales fs ON fsi.flash_sale_id = fs.id
      WHERE fsi.id = $1;
    `;
    const result = await client.query(query, [flashSaleItemId]);
    return result.rows[0] || null;
  }

  /**
   * Read durable per-user claimed quantity (pending + confirmed) from PostgreSQL.
   * Used to rehydrate Redis after restart/eviction and reconcile safely without dropping confirmed quotas.
   */
  static async getAuthoritativeUserClaim(userId, flashSaleItemId, client = pool) {
    const query = `
      SELECT
        COALESCE((
          SELECT claimed_quantity
          FROM flash_sale_user_claims
          WHERE flash_sale_item_id = $1 AND user_id = $2
        ), 0)::int AS ledger_claimed,
        COALESCE((
          SELECT SUM(quantity)::int
          FROM inventory_reservations
          WHERE flash_sale_item_id = $1
            AND user_id = $2
            AND status IN ('pending', 'confirmed')
        ), 0)::int AS reservation_claimed;
    `;
    const result = await client.query(query, [flashSaleItemId, userId]);
    const row = result.rows[0];
    if (!row) return 0;
    return Math.max(Number(row.ledger_claimed || 0), Number(row.reservation_claimed || 0));
  }

  /**
   * Single-RTT cold-start warm seed: returns item stock/window metadata alongside all
   * existing non-zero per-user claim totals for Redis pipeline hydration.
   */
  static async getWarmSeed(flashSaleItemId, client = pool) {
    const query = `
      WITH item_state AS (
        SELECT
          fsi.id,
          fsi.allocated_quantity,
          fsi.reserved_quantity,
          fsi.sold_quantity,
          GREATEST(0, fsi.allocated_quantity - fsi.reserved_quantity - fsi.sold_quantity)::int AS available_quantity,
          fs.end_time,
          CURRENT_TIMESTAMP AS db_now
        FROM flash_sale_items fsi
        JOIN flash_sales fs ON fsi.flash_sale_id = fs.id
        WHERE fsi.id = $1
      ),
      active_claims AS (
        SELECT user_id, MAX(claimed_qty)::int AS claimed_quantity
        FROM (
          SELECT user_id, claimed_quantity AS claimed_qty
          FROM flash_sale_user_claims
          WHERE flash_sale_item_id = $1 AND claimed_quantity > 0
          UNION ALL
          SELECT user_id, SUM(quantity)::int AS claimed_qty
          FROM inventory_reservations
          WHERE flash_sale_item_id = $1 AND status IN ('pending', 'confirmed')
          GROUP BY user_id
        ) combined
        GROUP BY user_id
      )
      SELECT
        (SELECT row_to_json(item_state.*) FROM item_state) AS item_state,
        COALESCE((SELECT json_agg(row_to_json(active_claims.*)) FROM active_claims), '[]'::json) AS claims;
    `;
    const result = await client.query(query, [flashSaleItemId]);
    return result.rows[0] || { item_state: null, claims: [] };
  }

  /**
   * Persist a reservation record, enforce authoritative DB time-window & max_per_user quota,
   * bind durable idempotency records, and increment reserved_quantity on flash_sale_items
   * using a single-RTT writable CTE inside canonical lock order:
   * reservation_idempotency_keys -> inventory_reservations -> flash_sale_user_claims -> flash_sale_items.
   */
  static async createReservation(
    {
      reservationId,
      flashSaleId,
      flashSaleItemId,
      userId,
      quantity,
      leaseSeconds = 300,
      idempotencyKey = null,
      requestHash = null,
      remainingStock = null,
    },
    client = null
  ) {
    const expiresInterval = `${Math.floor(leaseSeconds)} seconds`;

    // Fast 1-RTT single-statement ACID CTE path when no external TX client or idempotency claim is needed.
    // Eliminates separate BEGIN/COMMIT network round-trips while keeping full PostgreSQL atomicity
    // (check_quantity_balance CHECK rolls back all CTE writes if allocation is exceeded).
    if (!client && !idempotencyKey) {
      return await withDeadlockRetry(async () => {
        const singleStatementSql = `
          WITH elig AS (
            SELECT
              fs.status AS sale_status,
              fsi.status AS item_status,
              fsi.max_per_user,
              (fs.start_time <= CURRENT_TIMESTAMP) AS has_started,
              (CURRENT_TIMESTAMP < fs.end_time) AS not_ended
            FROM flash_sale_items fsi
            JOIN flash_sales fs ON fsi.flash_sale_id = fs.id
            WHERE fsi.id = $3
          ),
          pending_lock AS MATERIALIZED (
            SELECT ir.id
            FROM inventory_reservations ir
            CROSS JOIN elig
            WHERE elig.sale_status = 'active'
              AND elig.item_status = 'active'
              AND elig.has_started
              AND elig.not_ended
              AND $5::integer <= elig.max_per_user
              AND ir.user_id = $4
              AND ir.flash_sale_item_id = $3
              AND ir.status = 'pending'
            FOR UPDATE OF ir
          ),
          claim_upsert AS (
            INSERT INTO flash_sale_user_claims (
              flash_sale_id,
              flash_sale_item_id,
              user_id,
              claimed_quantity,
              created_at,
              updated_at
            )
            SELECT $2, $3, $4, $5::integer, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            FROM elig
            WHERE elig.sale_status = 'active'
              AND elig.item_status = 'active'
              AND elig.has_started
              AND elig.not_ended
              AND $5::integer <= elig.max_per_user
              AND COALESCE((SELECT COUNT(*) FROM pending_lock), 0) >= 0
            ON CONFLICT (flash_sale_item_id, user_id)
            DO UPDATE SET
              claimed_quantity = flash_sale_user_claims.claimed_quantity + EXCLUDED.claimed_quantity,
              updated_at = CURRENT_TIMESTAMP
            WHERE flash_sale_user_claims.claimed_quantity + EXCLUDED.claimed_quantity
              <= (SELECT max_per_user FROM elig LIMIT 1)
            RETURNING claimed_quantity
          ),
          ins_resv AS (
            INSERT INTO inventory_reservations (
              id,
              flash_sale_id,
              flash_sale_item_id,
              user_id,
              quantity,
              status,
              expires_at,
              idempotency_key,
              created_at,
              updated_at
            )
            SELECT
              $1,
              $2,
              $3,
              $4,
              $5::integer,
              'pending',
              CURRENT_TIMESTAMP + $6::interval,
              NULL,
              CURRENT_TIMESTAMP,
              CURRENT_TIMESTAMP
            FROM claim_upsert
            RETURNING *
          ),
          upd_item AS (
            UPDATE flash_sale_items
            SET reserved_quantity = flash_sale_items.reserved_quantity + $5::integer,
                updated_at = CURRENT_TIMESTAMP
            FROM ins_resv
            WHERE flash_sale_items.id = ins_resv.flash_sale_item_id
            RETURNING flash_sale_items.*
          )
          SELECT
            (SELECT row_to_json(elig.*) FROM elig) AS elig,
            (SELECT claimed_quantity FROM claim_upsert LIMIT 1) AS claimed_quantity,
            (SELECT row_to_json(ins_resv.*) FROM ins_resv) AS reservation,
            (SELECT row_to_json(upd_item.*) FROM upd_item) AS item;
        `;

        let cteRes;
        try {
          cteRes = await pool.query(singleStatementSql, [
            reservationId,
            flashSaleId,
            flashSaleItemId,
            userId,
            quantity,
            expiresInterval,
          ]);
        } catch (err) {
          if (err?.code === "23514" && err?.constraint === "check_quantity_balance") {
            throw new Error("RESERVED_QUANTITY_EXCEEDS_ALLOCATION");
          }
          throw err;
        }

        const out = cteRes.rows[0] || {};
        const elig = out.elig;

        if (!elig) {
          const err = new Error("Flash sale item not found");
          err.code = "ITEM_NOT_FOUND";
          throw err;
        }
        if (elig.sale_status !== "active") {
          const err = new Error(`Flash sale is not currently active (status: ${elig.sale_status})`);
          err.code = "SALE_NOT_ACTIVE";
          throw err;
        }
        if (elig.item_status !== "active") {
          const err = new Error("Item is not active in this flash sale");
          err.code = "ITEM_NOT_ACTIVE";
          throw err;
        }
        if (!elig.has_started) {
          const err = new Error("Flash sale has not started yet");
          err.code = "SALE_NOT_STARTED";
          throw err;
        }
        if (!elig.not_ended) {
          const err = new Error("Flash sale window has ended");
          err.code = "SALE_ENDED";
          throw err;
        }
        if (quantity > Number(elig.max_per_user) || out.claimed_quantity === null || out.claimed_quantity === undefined) {
          const err = new Error(`Purchase limit exceeded. Maximum allowed per customer: ${elig.max_per_user}`);
          err.code = "USER_LIMIT_EXCEEDED";
          err.maxPerUser = Number(elig.max_per_user);
          throw err;
        }
        if (!out.reservation || !out.item) {
          throw new Error("RESERVED_QUANTITY_EXCEEDS_ALLOCATION");
        }

        return {
          replayed: false,
          reservation: {
            ...out.reservation,
            expires_at: out.reservation.expires_at ? new Date(out.reservation.expires_at) : null,
            confirmed_at: out.reservation.confirmed_at ? new Date(out.reservation.confirmed_at) : null,
            cancelled_at: out.reservation.cancelled_at ? new Date(out.reservation.cancelled_at) : null,
            created_at: out.reservation.created_at ? new Date(out.reservation.created_at) : null,
            updated_at: out.reservation.updated_at ? new Date(out.reservation.updated_at) : null,
          },
          item: {
            ...out.item,
            created_at: out.item.created_at ? new Date(out.item.created_at) : null,
            updated_at: out.item.updated_at ? new Date(out.item.updated_at) : null,
          },
          claimed_quantity: Number(out.claimed_quantity),
        };
      });
    }

    // 1. Optional durable idempotency acquisition (single RTT upsert; overwrites only expired keys)
    let idempotencyRowId = null;
    if (idempotencyKey && requestHash) {
      const idempClaimRes = await client.query(
        `
        INSERT INTO reservation_idempotency_keys (
          user_id,
          idempotency_key,
          flash_sale_id,
          flash_sale_item_id,
          request_hash,
          reservation_id,
          response_status,
          response_body,
          expires_at
        ) VALUES (
          $1,
          $2,
          $3,
          $4,
          $5,
          NULL,
          201,
          '{}'::jsonb,
          CURRENT_TIMESTAMP + INTERVAL '24 hours'
        )
        ON CONFLICT (user_id, idempotency_key)
        DO UPDATE SET
          flash_sale_id = EXCLUDED.flash_sale_id,
          flash_sale_item_id = EXCLUDED.flash_sale_item_id,
          request_hash = EXCLUDED.request_hash,
          reservation_id = NULL,
          response_status = 201,
          response_body = '{}'::jsonb,
          expires_at = CURRENT_TIMESTAMP + INTERVAL '24 hours',
          updated_at = CURRENT_TIMESTAMP
        WHERE reservation_idempotency_keys.expires_at <= CURRENT_TIMESTAMP
        RETURNING id;
        `,
        [userId, idempotencyKey, flashSaleId, flashSaleItemId, requestHash]
      );

      if (idempClaimRes.rowCount === 0) {
        const existingRes = await client.query(
          `
          SELECT *
          FROM reservation_idempotency_keys
          WHERE user_id = $1 AND idempotency_key = $2
          FOR UPDATE;
          `,
          [userId, idempotencyKey]
        );
        const existing = existingRes.rows[0];
        if (existing) {
          if (existing.request_hash !== requestHash) {
            const err = new Error("Idempotency key was previously used with a different request payload");
            err.code = "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH";
            err.statusCode = 422;
            throw err;
          }
          if (existing.reservation_id) {
            return {
              replayed: true,
              idempotencyRecord: existing,
            };
          }
        }
      } else {
        idempotencyRowId = idempClaimRes.rows[0].id;
      }
    }

    // 2. Single-RTT Writable CTE:
    //    elig -> pending_lock (FOR UPDATE) -> claim_upsert -> ins_resv -> upd_item -> upd_idemp.
    //    Hot row on flash_sale_items is locked only at the very end of the single command.
    const singleRttQuery = `
      WITH elig AS (
        SELECT
          fs.status AS sale_status,
          fsi.status AS item_status,
          fsi.max_per_user,
          (fs.start_time <= CURRENT_TIMESTAMP) AS has_started,
          (CURRENT_TIMESTAMP < fs.end_time) AS not_ended
        FROM flash_sale_items fsi
        JOIN flash_sales fs ON fsi.flash_sale_id = fs.id
        WHERE fsi.id = $3
      ),
      pending_lock AS MATERIALIZED (
        SELECT ir.id
        FROM inventory_reservations ir
        CROSS JOIN elig
        WHERE elig.sale_status = 'active'
          AND elig.item_status = 'active'
          AND elig.has_started
          AND elig.not_ended
          AND $5::integer <= elig.max_per_user
          AND ir.user_id = $4
          AND ir.flash_sale_item_id = $3
          AND ir.status = 'pending'
        FOR UPDATE OF ir
      ),
      claim_upsert AS (
        INSERT INTO flash_sale_user_claims (
          flash_sale_id,
          flash_sale_item_id,
          user_id,
          claimed_quantity,
          created_at,
          updated_at
        )
        SELECT $2, $3, $4, $5::integer, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        FROM elig
        WHERE elig.sale_status = 'active'
          AND elig.item_status = 'active'
          AND elig.has_started
          AND elig.not_ended
          AND $5::integer <= elig.max_per_user
          AND COALESCE((SELECT COUNT(*) FROM pending_lock), 0) >= 0
        ON CONFLICT (flash_sale_item_id, user_id)
        DO UPDATE SET
          claimed_quantity = flash_sale_user_claims.claimed_quantity + EXCLUDED.claimed_quantity,
          updated_at = CURRENT_TIMESTAMP
        WHERE flash_sale_user_claims.claimed_quantity + EXCLUDED.claimed_quantity
          <= (SELECT max_per_user FROM elig LIMIT 1)
        RETURNING claimed_quantity
      ),
      ins_resv AS (
        INSERT INTO inventory_reservations (
          id,
          flash_sale_id,
          flash_sale_item_id,
          user_id,
          quantity,
          status,
          expires_at,
          idempotency_key,
          created_at,
          updated_at
        )
        SELECT
          $1,
          $2,
          $3,
          $4,
          $5::integer,
          'pending',
          CURRENT_TIMESTAMP + $6::interval,
          $7,
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        FROM claim_upsert
        RETURNING *
      ),
      upd_item AS (
        UPDATE flash_sale_items
        SET reserved_quantity = flash_sale_items.reserved_quantity + $5::integer,
            updated_at = CURRENT_TIMESTAMP
        FROM ins_resv
        WHERE flash_sale_items.id = ins_resv.flash_sale_item_id
          AND flash_sale_items.reserved_quantity + flash_sale_items.sold_quantity + $5::integer
              <= flash_sale_items.allocated_quantity
        RETURNING flash_sale_items.*
      ),
      upd_idemp AS (
        UPDATE reservation_idempotency_keys rik
        SET reservation_id = ins_resv.id,
            response_status = 201,
            response_body = jsonb_build_object(
              'success', true,
              'data', jsonb_build_object(
                'reservation', jsonb_build_object(
                  'reservation_id', ins_resv.id,
                  'flash_sale_id', ins_resv.flash_sale_id,
                  'flash_sale_item_id', ins_resv.flash_sale_item_id,
                  'user_id', ins_resv.user_id,
                  'quantity', ins_resv.quantity,
                  'status', ins_resv.status,
                  'expires_at', ins_resv.expires_at,
                  'created_at', ins_resv.created_at,
                  'remaining_stock', $9::integer
                )
              )
            ),
            updated_at = CURRENT_TIMESTAMP
        FROM ins_resv, upd_item
        WHERE $8::bigint IS NOT NULL
          AND rik.id = $8::bigint
        RETURNING rik.id
      )
      SELECT
        (SELECT row_to_json(elig.*) FROM elig) AS elig,
        (SELECT claimed_quantity FROM claim_upsert LIMIT 1) AS claimed_quantity,
        (SELECT row_to_json(ins_resv.*) FROM ins_resv) AS reservation,
        (SELECT row_to_json(upd_item.*) FROM upd_item) AS item,
        (SELECT id FROM upd_idemp LIMIT 1) AS idemp_updated_id;
    `;

    const cteRes = await client.query(singleRttQuery, [
      reservationId,
      flashSaleId,
      flashSaleItemId,
      userId,
      quantity,
      expiresInterval,
      idempotencyKey,
      idempotencyRowId,
      remainingStock,
    ]);

    const out = cteRes.rows[0] || {};
    const elig = out.elig;

    if (!elig) {
      const err = new Error("Flash sale item not found");
      err.code = "ITEM_NOT_FOUND";
      throw err;
    }
    if (elig.sale_status !== "active") {
      const err = new Error(`Flash sale is not currently active (status: ${elig.sale_status})`);
      err.code = "SALE_NOT_ACTIVE";
      throw err;
    }
    if (elig.item_status !== "active") {
      const err = new Error("Item is not active in this flash sale");
      err.code = "ITEM_NOT_ACTIVE";
      throw err;
    }
    if (!elig.has_started) {
      const err = new Error("Flash sale has not started yet");
      err.code = "SALE_NOT_STARTED";
      throw err;
    }
    if (!elig.not_ended) {
      const err = new Error("Flash sale window has ended");
      err.code = "SALE_ENDED";
      throw err;
    }
    if (quantity > Number(elig.max_per_user) || out.claimed_quantity === null || out.claimed_quantity === undefined) {
      const err = new Error(`Purchase limit exceeded. Maximum allowed per customer: ${elig.max_per_user}`);
      err.code = "USER_LIMIT_EXCEEDED";
      err.maxPerUser = Number(elig.max_per_user);
      throw err;
    }
    if (!out.reservation || !out.item) {
      throw new Error("RESERVED_QUANTITY_EXCEEDS_ALLOCATION");
    }

    const reservationRow = {
      ...out.reservation,
      expires_at: out.reservation.expires_at ? new Date(out.reservation.expires_at) : null,
      confirmed_at: out.reservation.confirmed_at ? new Date(out.reservation.confirmed_at) : null,
      cancelled_at: out.reservation.cancelled_at ? new Date(out.reservation.cancelled_at) : null,
      created_at: out.reservation.created_at ? new Date(out.reservation.created_at) : null,
      updated_at: out.reservation.updated_at ? new Date(out.reservation.updated_at) : null,
    };

    const itemRow = {
      ...out.item,
      created_at: out.item.created_at ? new Date(out.item.created_at) : null,
      updated_at: out.item.updated_at ? new Date(out.item.updated_at) : null,
    };

    return {
      replayed: false,
      reservation: reservationRow,
      item: itemRow,
      claimed_quantity: Number(out.claimed_quantity),
    };
  }

  /**
   * Fetch reservation by ID
   */
  static async getReservationById(reservationId, client = pool) {
    const query = `
      SELECT *
      FROM inventory_reservations
      WHERE id = $1;
    `;
    const result = await client.query(query, [reservationId]);
    return result.rows[0] || null;
  }

  /**
   * Fetch active pending reservation for a user on a given item
   */
  static async getPendingUserReservation(userId, flashSaleItemId, client = pool) {
    const query = `
      SELECT *
      FROM inventory_reservations
      WHERE user_id = $1
        AND flash_sale_item_id = $2
        AND status = 'pending'
        AND expires_at > CURRENT_TIMESTAMP;
    `;
    const result = await client.query(query, [userId, flashSaleItemId]);
    return result.rows[0] || null;
  }

  /**
   * Atomically expire reservation and associated pending order in PostgreSQL
   * Canonical lock order: inventory_reservations -> orders -> flash_sale_user_claims -> flash_sale_items.
   * Returns { expired: boolean, reservation: object | null }
   */
  static async expireReservationAndOrder({ reservationId, flashSaleItemId, quantity, onDeadlockRetry = null }) {
    return withTransaction(
      async (client) => {
        // 1. Lock inventory_reservations first & transition only if 'pending'
        const expireResvQuery = `
          UPDATE inventory_reservations
          SET status = 'expired',
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
            AND status = 'pending'
          RETURNING *;
        `;
        const resvResult = await client.query(expireResvQuery, [reservationId]);

        if (resvResult.rowCount === 0) {
          // Reservation is not pending (already confirmed by payment or cancelled) -> no writes made
          return { expired: false, reservation: null };
        }

        const expiredReservation = resvResult.rows[0];

        // 2. Lock & expire associated order in 'pending_payment' BEFORE payment_intents / user_claims / items
        const expireOrderQuery = `
          UPDATE orders
          SET status = 'expired',
              updated_at = CURRENT_TIMESTAMP
          WHERE reservation_id = $1
            AND status = 'pending_payment'
          RETURNING id;
        `;
        const expiredOrderRes = await client.query(expireOrderQuery, [reservationId]);

        // 2b. Cancel any open payment intents for the expired order in canonical lock order
        if (expiredOrderRes.rowCount > 0) {
          await client.query(
            `
            UPDATE payment_intents
            SET status = 'cancelled',
                updated_at = CURRENT_TIMESTAMP
            WHERE order_id = $1
              AND status IN ('requires_payment_method', 'processing');
            `,
            [expiredOrderRes.rows[0].id]
          );
        }

        // 3. Decrement durable user claim quota atomically (exact-once because reservation transitioned from 'pending')
        await client.query(
          `
          UPDATE flash_sale_user_claims
          SET claimed_quantity = GREATEST(0, claimed_quantity - $1),
              updated_at = CURRENT_TIMESTAMP
          WHERE flash_sale_item_id = $2
            AND user_id = $3;
          `,
          [expiredReservation.quantity, expiredReservation.flash_sale_item_id, expiredReservation.user_id]
        );

        // 4. Decrement reserved_quantity on flash_sale_items LAST
        const decrementReservedQuery = `
          UPDATE flash_sale_items
          SET reserved_quantity = GREATEST(0, reserved_quantity - $1),
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $2;
        `;
        await client.query(decrementReservedQuery, [
          expiredReservation.quantity ?? quantity,
          expiredReservation.flash_sale_item_id ?? flashSaleItemId,
        ]);

        return { expired: true, reservation: expiredReservation };
      },
      { onDeadlockRetry }
    );
  }

  /**
   * Calculate durable stock state for cache-warming or cold-start recovery
   */
  static async calculateAvailableStock(flashSaleItemId, client = pool) {
    const query = `
      SELECT 
        fsi.id,
        fsi.allocated_quantity,
        fsi.reserved_quantity,
        fsi.sold_quantity,
        (fsi.allocated_quantity - fsi.reserved_quantity - fsi.sold_quantity) AS available_quantity
      FROM flash_sale_items fsi
      WHERE fsi.id = $1;
    `;
    const result = await client.query(query, [flashSaleItemId]);
    if (result.rowCount === 0) return null;
    return Math.max(0, parseInt(result.rows[0].available_quantity, 10));
  }

  /**
   * Find overdue pending reservations missed by delayed expiry jobs beyond a grace buffer
   */
  static async findOverduePendingReservations({
    graceSeconds = 15,
    limit = 100,
    itemIds = null,
  } = {}) {
    const intervalStr = `${Math.max(0, Math.floor(graceSeconds))} seconds`;
    const hasFilter = Array.isArray(itemIds) && itemIds.length > 0;
    const filterClause = hasFilter ? "AND flash_sale_item_id = ANY($3::bigint[])" : "";
    const params = hasFilter ? [intervalStr, limit, itemIds] : [intervalStr, limit];

    const query = `
      SELECT id, flash_sale_id, flash_sale_item_id, user_id, quantity, expires_at
      FROM inventory_reservations
      WHERE status = 'pending'
        AND expires_at <= CURRENT_TIMESTAMP - $1::interval
        ${filterClause}
      ORDER BY expires_at ASC
      LIMIT $2;
    `;
    const result = await pool.query(query, params);
    return result.rows;
  }

  /**
   * Audit active flash sale items, repair any durable reserved_quantity drift against
   * pending inventory_reservations rows, and return authoritative available stock per item.
   */
  static async reconcileActiveItemsStockState({ itemIds = null } = {}) {
    const hasFilter = Array.isArray(itemIds) && itemIds.length > 0;
    const filterClause = hasFilter ? "AND fsi.id = ANY($1::bigint[])" : "";
    const params = hasFilter ? [itemIds] : [];

    const auditQuery = `
      SELECT
        fsi.id,
        fsi.flash_sale_id,
        fsi.allocated_quantity,
        fsi.reserved_quantity,
        fsi.sold_quantity,
        COALESCE(SUM(ir.quantity) FILTER (WHERE ir.status = 'pending'), 0)::int AS actual_pending_quantity
      FROM flash_sale_items fsi
      JOIN flash_sales fs ON fsi.flash_sale_id = fs.id
      LEFT JOIN inventory_reservations ir ON fsi.id = ir.flash_sale_item_id
      WHERE fs.status IN ('scheduled', 'active', 'paused')
        AND fsi.status = 'active'
        ${filterClause}
      GROUP BY fsi.id
      ORDER BY fsi.id ASC;
    `;
    const auditResult = await pool.query(auditQuery, params);

    const reconciledItems = [];

    for (const row of auditResult.rows) {
      let currentReserved = row.reserved_quantity;
      let dbRepaired = false;

      if (currentReserved !== row.actual_pending_quantity) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const lockedRes = await client.query(
            `SELECT allocated_quantity, reserved_quantity, sold_quantity FROM flash_sale_items WHERE id = $1 FOR UPDATE;`,
            [row.id]
          );
          if (lockedRes.rowCount === 1) {
            const lockedItem = lockedRes.rows[0];
            const pendingRes = await client.query(
              `SELECT COALESCE(SUM(quantity), 0)::int AS actual_pending FROM inventory_reservations WHERE flash_sale_item_id = $1 AND status = 'pending';`,
              [row.id]
            );
            const authoritativePending = pendingRes.rows[0].actual_pending;

            if (
              lockedItem.reserved_quantity !== authoritativePending &&
              authoritativePending + lockedItem.sold_quantity <= lockedItem.allocated_quantity
            ) {
              await client.query(
                `UPDATE flash_sale_items SET reserved_quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2;`,
                [authoritativePending, row.id]
              );
              currentReserved = authoritativePending;
              dbRepaired = true;
            }
          }
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      }

      const availableQuantity = Math.max(
        0,
        row.allocated_quantity - currentReserved - row.sold_quantity
      );

      reconciledItems.push({
        id: row.id,
        flash_sale_id: row.flash_sale_id,
        allocated_quantity: row.allocated_quantity,
        reserved_quantity: currentReserved,
        sold_quantity: row.sold_quantity,
        available_quantity: availableQuantity,
        dbRepaired,
      });
    }

    return reconciledItems;
  }
}
