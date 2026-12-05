import pool from "../configs/postgres.js";
import { OutboxRepository } from "./outbox.repository.js";
import { withTransaction } from "../utils/db-transaction.js";

/**
 * Order Repository
 * Handles transactional creation and queries for orders and order items
 */
export class OrderRepository {
  /**
   * Lock a pending reservation row in canonical order and fetch joined item/product metadata
   * for transactional order creation.
   */
  static async lockReservationWithDetails(reservationId, client) {
    const lockResvRes = await client.query(
      `
      SELECT *, CURRENT_TIMESTAMP AS db_now
      FROM inventory_reservations
      WHERE id = $1
      FOR UPDATE;
      `,
      [reservationId]
    );
    if (lockResvRes.rowCount === 0) return null;
    const lockedResv = lockResvRes.rows[0];

    const detailRes = await client.query(
      `
      SELECT
        fsi.flash_price,
        fsi.status AS item_status,
        p.id AS product_id,
        p.name AS product_name,
        p.sku AS product_sku,
        p.currency
      FROM flash_sale_items fsi
      JOIN products p ON fsi.product_id = p.id
      WHERE fsi.id = $1;
      `,
      [lockedResv.flash_sale_item_id]
    );
    if (detailRes.rowCount === 0) return null;

    return {
      reservation_id: lockedResv.id,
      flash_sale_id: lockedResv.flash_sale_id,
      flash_sale_item_id: lockedResv.flash_sale_item_id,
      user_id: lockedResv.user_id,
      quantity: lockedResv.quantity,
      reservation_status: lockedResv.status,
      expires_at: lockedResv.expires_at,
      db_now: lockedResv.db_now,
      ...detailRes.rows[0],
    };
  }

  /**
   * Fetch reservation with linked product, flash sale item, and user details
   */
  static async getReservationWithDetails(reservationId, client = pool) {
    const query = `
      SELECT 
        ir.id AS reservation_id,
        ir.flash_sale_id,
        ir.flash_sale_item_id,
        ir.user_id,
        ir.quantity,
        ir.status AS reservation_status,
        ir.expires_at,
        fsi.flash_price,
        fsi.status AS item_status,
        p.id AS product_id,
        p.name AS product_name,
        p.sku AS product_sku,
        p.currency
      FROM inventory_reservations ir
      JOIN flash_sale_items fsi ON ir.flash_sale_item_id = fsi.id
      JOIN products p ON fsi.product_id = p.id
      WHERE ir.id = $1;
    `;
    const result = await client.query(query, [reservationId]);
    return result.rows[0] || null;
  }

  /**
   * Create order and order_items atomically within a transaction
   */
  static async createOrderWithItems({ orderId, userId, reservationId, totalAmount, currency, expiresAt, items }, client) {
    // 1. Insert order record
    const insertOrderQuery = `
      INSERT INTO orders (
        id,
        user_id,
        reservation_id,
        total_amount,
        currency,
        status,
        expires_at,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'pending_payment', $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      RETURNING *;
    `;
    const orderResult = await client.query(insertOrderQuery, [
      orderId,
      userId,
      reservationId,
      totalAmount,
      currency,
      expiresAt,
    ]);

    const createdOrder = orderResult.rows[0];

    // 2. Insert order items
    const createdItems = [];
    for (const item of items) {
      const insertItemQuery = `
        INSERT INTO order_items (
          order_id,
          flash_sale_item_id,
          product_id,
          product_name,
          product_sku,
          unit_price,
          quantity,
          total_price,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
        RETURNING *;
      `;
      const itemResult = await client.query(insertItemQuery, [
        createdOrder.id,
        item.flashSaleItemId,
        item.productId,
        item.productName,
        item.productSku,
        item.unitPrice,
        item.quantity,
        item.totalPrice,
      ]);
      createdItems.push(itemResult.rows[0]);
    }

    return {
      ...createdOrder,
      items: createdItems,
    };
  }

  /**
   * Fetch order by ID with its order items, latest payment intent summary, and refund status
   */
  static async getOrderById(orderId, client = pool) {
    const orderQuery = `
      SELECT
        o.*,
        pi.id AS payment_intent_id,
        pi.status AS payment_status,
        pi.provider AS payment_provider,
        pi.provider_order_id,
        pi.provider_payment_id,
        pi.provider_status AS payment_provider_status,
        pi.amount_subunits,
        r.id AS refund_id,
        r.status AS refund_status,
        r.provider_refund_id,
        r.provider_status AS refund_provider_status,
        r.reason AS refund_reason
      FROM orders o
      LEFT JOIN LATERAL (
        SELECT id, status, provider, provider_order_id, provider_payment_id, provider_status, amount_subunits
        FROM payment_intents
        WHERE order_id = o.id
        ORDER BY created_at DESC
        LIMIT 1
      ) pi ON TRUE
      LEFT JOIN LATERAL (
        SELECT id, status, provider_refund_id, provider_status, reason
        FROM payment_refunds
        WHERE order_id = o.id
        ORDER BY created_at DESC
        LIMIT 1
      ) r ON TRUE
      WHERE o.id = $1;
    `;
    const orderResult = await client.query(orderQuery, [orderId]);
    if (orderResult.rowCount === 0) return null;

    const itemsQuery = `
      SELECT *
      FROM order_items
      WHERE order_id = $1;
    `;
    const itemsResult = await client.query(itemsQuery, [orderId]);

    return {
      ...orderResult.rows[0],
      items: itemsResult.rows,
    };
  }

  /**
   * Fetch order by reservation ID
   */
  static async getOrderByReservationId(reservationId, client = pool) {
    const query = `
      SELECT *
      FROM orders
      WHERE reservation_id = $1;
    `;
    const result = await client.query(query, [reservationId]);
    return result.rows[0] || null;
  }

  /**
   * Atomically cancel order and associated reservation in PostgreSQL
   * Canonical lock order:
   * inventory_reservations -> orders -> (payment_intents) -> flash_sale_user_claims -> flash_sale_items -> outbox_events
   * Returns { cancelled: boolean, order: object | null, reservation: object | null }
   */
  static async cancelOrderAndReservation({
    orderId,
    userId = null,
    failedPaymentIntentId = null,
    onDeadlockRetry = null,
  }) {
    // Unlocked lookup to discover reservation_id before acquiring locks in canonical order
    const lookupRes = await pool.query(
      `SELECT id, user_id, reservation_id, status FROM orders WHERE id = $1;`,
      [orderId]
    );
    if (lookupRes.rowCount === 0) {
      return { cancelled: false, reason: "ORDER_NOT_FOUND" };
    }
    const orderLookup = lookupRes.rows[0];
    if (userId && orderLookup.user_id !== userId) {
      return { cancelled: false, reason: "UNAUTHORIZED_ORDER" };
    }

    return withTransaction(
      async (client) => {
        // 1. Canonical lock step 1: lock inventory_reservations BEFORE orders
        let lockedResv = null;
        if (orderLookup.reservation_id) {
          const resvLock = await client.query(
            `SELECT * FROM inventory_reservations WHERE id = $1 FOR UPDATE;`,
            [orderLookup.reservation_id]
          );
          lockedResv = resvLock.rows[0] || null;
        }

        // 2. Canonical lock step 2: lock orders row
        const orderRes = await client.query(
          `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
          [orderId]
        );
        if (orderRes.rowCount === 0) {
          return { cancelled: false, reason: "ORDER_NOT_FOUND" };
        }
        const order = orderRes.rows[0];

        // Re-validate ownership under lock
        if (userId && order.user_id !== userId) {
          return { cancelled: false, reason: "UNAUTHORIZED_ORDER" };
        }

        // Must be 'pending_payment' and reservation (if present) still 'pending'
        if (order.status !== "pending_payment") {
          return {
            cancelled: false,
            reason: "ORDER_NOT_CANCELLABLE",
            currentStatus: order.status,
          };
        }

        // 3. Transition reservation and order cleanly while holding locks
        let cancelledResv = null;
        if (lockedResv && lockedResv.status === "pending") {
          const cancelResvRes = await client.query(
            `
            UPDATE inventory_reservations
            SET status = 'cancelled',
                cancelled_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status = 'pending'
            RETURNING *;
            `,
            [lockedResv.id]
          );
          cancelledResv = cancelResvRes.rows[0] || null;
        }

        const updateOrderRes = await client.query(
          `
          UPDATE orders
          SET status = 'cancelled',
              cancelled_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
            AND status = 'pending_payment'
          RETURNING *;
          `,
          [orderId]
        );
        if (updateOrderRes.rowCount === 0) {
          return { cancelled: false, reason: "ORDER_NOT_CANCELLABLE", currentStatus: order.status };
        }
        const cancelledOrder = updateOrderRes.rows[0];

        // 4. Canonical lock step 3: transition open payment_intents ('failed' on gateway decline, 'cancelled' on user cancel)
        if (failedPaymentIntentId) {
          await client.query(
            `
            UPDATE payment_intents
            SET status = 'failed',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status IN ('requires_payment_method', 'processing');
            `,
            [failedPaymentIntentId]
          );
        } else {
          await client.query(
            `
            UPDATE payment_intents
            SET status = 'cancelled',
                updated_at = CURRENT_TIMESTAMP
            WHERE order_id = $1
              AND status IN ('requires_payment_method', 'processing');
            `,
            [orderId]
          );
        }

        // 5. Canonical lock steps 4 & 5: flash_sale_user_claims -> flash_sale_items
        if (cancelledResv) {
          await client.query(
            `
            UPDATE flash_sale_user_claims
            SET claimed_quantity = GREATEST(0, claimed_quantity - $1),
                updated_at = CURRENT_TIMESTAMP
            WHERE flash_sale_item_id = $2
              AND user_id = $3;
            `,
            [cancelledResv.quantity, cancelledResv.flash_sale_item_id, cancelledResv.user_id]
          );

          await client.query(
            `
            UPDATE flash_sale_items
            SET reserved_quantity = GREATEST(0, reserved_quantity - $1),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2;
            `,
            [cancelledResv.quantity, cancelledResv.flash_sale_item_id]
          );
        }

        // 6. Atomically record 'order.cancelled' domain event in Transactional Outbox
        await OutboxRepository.enqueueEvent(
          {
            aggregateType: "order",
            aggregateId: cancelledOrder.id,
            eventType: "order.cancelled",
            payload: {
              orderId: cancelledOrder.id,
              userId: cancelledOrder.user_id,
              reservationId: cancelledOrder.reservation_id,
              flashSaleItemId: cancelledResv?.flash_sale_item_id || null,
              quantity: cancelledResv?.quantity || null,
              cancelledAt: cancelledOrder.cancelled_at,
            },
          },
          client
        );

        return {
          cancelled: true,
          order: cancelledOrder,
          reservation: cancelledResv,
        };
      },
      { onDeadlockRetry }
    );
  }
}
