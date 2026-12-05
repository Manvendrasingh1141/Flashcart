import pool from "../configs/postgres.js";
import { OutboxRepository } from "./outbox.repository.js";
import { withTransaction } from "../utils/db-transaction.js";

export class PaymentRepository {
  /**
   * Insert payment intent row
   */
  static async createPaymentIntent({
    id,
    orderId,
    userId,
    amount,
    currency,
    status = "requires_payment_method",
    clientSecret,
    provider = "mock",
    providerOrderId = null,
    providerStatus = null,
    amountSubunits = null,
  }, client = pool) {
    const query = `
      INSERT INTO payment_intents (
        id,
        order_id,
        user_id,
        amount,
        currency,
        status,
        client_secret,
        provider,
        provider_order_id,
        provider_status,
        amount_subunits,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      RETURNING *;
    `;
    const result = await client.query(query, [
      id,
      orderId,
      userId,
      amount,
      currency,
      status,
      clientSecret,
      provider,
      providerOrderId,
      providerStatus,
      amountSubunits,
    ]);
    return result.rows[0];
  }

  /**
   * Insert payment intent row inside a short transaction guarding that the parent order
   * is still 'pending_payment', unexpired, and has no open active intent (race-safe).
   */
  static async createPaymentIntentIfOrderPending({
    id,
    orderId,
    userId,
    amount,
    currency,
    status = "requires_payment_method",
    clientSecret,
    provider = "mock",
    providerOrderId = null,
    providerStatus = null,
    amountSubunits = null,
  }) {
    return withTransaction(async (client) => {
      const orderRes = await client.query(
        `
        SELECT id, user_id, status, expires_at, CURRENT_TIMESTAMP AS db_now
        FROM orders
        WHERE id = $1
        FOR UPDATE;
        `,
        [orderId]
      );
      if (orderRes.rowCount === 0) {
        return { created: false, reason: "ORDER_NOT_FOUND" };
      }
      const order = orderRes.rows[0];
      if (order.user_id !== userId) {
        return { created: false, reason: "UNAUTHORIZED_ORDER" };
      }
      if (order.status !== "pending_payment") {
        return { created: false, reason: "INVALID_ORDER_STATUS", orderStatus: order.status };
      }
      if (Date.parse(order.expires_at) <= Date.parse(order.db_now)) {
        return { created: false, reason: "ORDER_EXPIRED" };
      }

      const existingRes = await client.query(
        `
        SELECT *
        FROM payment_intents
        WHERE order_id = $1
          AND status IN ('requires_payment_method', 'processing')
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE;
        `,
        [orderId]
      );
      if (existingRes.rowCount > 0) {
        return { created: false, reused: true, intent: existingRes.rows[0] };
      }

      const insertRes = await client.query(
        `
        INSERT INTO payment_intents (
          id,
          order_id,
          user_id,
          amount,
          currency,
          status,
          client_secret,
          provider,
          provider_order_id,
          provider_status,
          amount_subunits,
          created_at,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        RETURNING *;
        `,
        [
          id,
          orderId,
          userId,
          amount,
          currency,
          status,
          clientSecret,
          provider,
          providerOrderId,
          providerStatus,
          amountSubunits,
        ]
      );

      return { created: true, reused: false, intent: insertRes.rows[0] };
    });
  }

  /**
   * Transition an open payment intent from 'requires_payment_method' -> 'processing'
   */
  static async markPaymentIntentProcessing(
    paymentIntentId,
    { providerPaymentId = null, providerStatus = "authorized" } = {},
    client = pool
  ) {
    const res = await client.query(
      `
      UPDATE payment_intents
      SET status = 'processing',
          provider_payment_id = COALESCE($2, provider_payment_id),
          provider_status = COALESCE($3, provider_status),
          updated_at = CURRENT_TIMESTAMP
      WHERE (id = $1 OR provider_order_id = $1)
        AND status IN ('requires_payment_method', 'processing')
      RETURNING *;
      `,
      [paymentIntentId, providerPaymentId, providerStatus]
    );
    return res.rows[0] || null;
  }

  /**
   * Persist provider payment reference without changing payable/terminal order status.
   */
  static async attachProviderPaymentReference(
    { paymentIntentId, providerPaymentId, providerStatus = null },
    client = pool
  ) {
    if (!paymentIntentId || !providerPaymentId) return null;
    const res = await client.query(
      `
      UPDATE payment_intents
      SET provider_payment_id = COALESCE($2, provider_payment_id),
          provider_status = COALESCE($3, provider_status),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 OR provider_order_id = $1
      RETURNING *;
      `,
      [paymentIntentId, providerPaymentId, providerStatus]
    );
    return res.rows[0] || null;
  }

  /**
   * Fetch payment intent by internal ID or provider order ID
   */
  static async getPaymentIntentById(paymentIntentId, client = pool) {
    const query = `
      SELECT *
      FROM payment_intents
      WHERE id = $1 OR provider_order_id = $1
      LIMIT 1;
    `;
    const result = await client.query(query, [paymentIntentId]);
    return result.rows[0] || null;
  }

  /**
   * Fetch payment intent by provider name + provider order ID
   */
  static async getPaymentIntentByProviderOrderId(provider, providerOrderId, client = pool) {
    const query = `
      SELECT *
      FROM payment_intents
      WHERE provider = $1 AND provider_order_id = $2
      LIMIT 1;
    `;
    const result = await client.query(query, [provider, providerOrderId]);
    return result.rows[0] || null;
  }

  /**
   * Fetch payment intent by provider payment ID (e.g. Razorpay pay_*)
   */
  static async getPaymentIntentByProviderPaymentId(providerPaymentId, client = pool) {
    const query = `
      SELECT *
      FROM payment_intents
      WHERE provider_payment_id = $1
      LIMIT 1;
    `;
    const result = await client.query(query, [providerPaymentId]);
    return result.rows[0] || null;
  }

  /**
   * Fetch payment intent by order ID
   */
  static async getPaymentIntentByOrderId(orderId, client = pool) {
    const query = `
      SELECT *
      FROM payment_intents
      WHERE order_id = $1
      ORDER BY created_at DESC
      LIMIT 1;
    `;
    const result = await client.query(query, [orderId]);
    return result.rows[0] || null;
  }

  /**
   * Settle successful payment: mark order paid, confirm reservation, update sold inventory
   * Canonical lock order:
   * inventory_reservations -> orders -> payment_intents -> flash_sale_items -> outbox_events.
   * Returns { settled: boolean, order?: object, reservationId?: string, orderStatus?: string, intent?: object }
   */
  static async settleSuccessfulPayment({
    paymentIntentId,
    expectedAmount,
    expectedAmountSubunits,
    expectedCurrency,
    providerPaymentId = null,
    providerStatus = null,
    onDeadlockRetry = null,
  }) {
    // Unlocked lookup to discover canonical intent_id, order_id & reservation_id before acquiring row locks
    const lookupRes = await pool.query(
      `
      SELECT pi.id AS intent_id, pi.order_id, o.reservation_id
      FROM payment_intents pi
      JOIN orders o ON pi.order_id = o.id
      WHERE pi.id = $1 OR pi.provider_order_id = $1
      LIMIT 1;
      `,
      [paymentIntentId]
    );
    if (lookupRes.rowCount === 0) {
      return { settled: false, reason: "INTENT_NOT_FOUND" };
    }
    const { intent_id: resolvedIntentId, order_id: orderId, reservation_id: reservationId } = lookupRes.rows[0];

    return withTransaction(
      async (client) => {
        // 1. Canonical lock step 1: lock inventory_reservations FIRST
        let reservation = null;
        if (reservationId) {
          const resvLock = await client.query(
            `SELECT * FROM inventory_reservations WHERE id = $1 FOR UPDATE;`,
            [reservationId]
          );
          reservation = resvLock.rows[0] || null;
        }

        // 2. Canonical lock step 2: lock orders SECOND
        const orderLock = await client.query(
          `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
          [orderId]
        );
        const order = orderLock.rows[0] || null;

        // 3. Canonical lock step 3: lock payment_intents THIRD
        const intentLock = await client.query(
          `SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE;`,
          [resolvedIntentId]
        );
        if (intentLock.rowCount === 0) {
          return { settled: false, reason: "INTENT_NOT_FOUND" };
        }
        let intent = intentLock.rows[0];

        if (providerPaymentId || providerStatus) {
          const attached = await client.query(
            `
            UPDATE payment_intents
            SET provider_payment_id = COALESCE($2, provider_payment_id),
                provider_status = COALESCE($3, provider_status),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING *;
            `,
            [resolvedIntentId, providerPaymentId, providerStatus]
          );
          intent = attached.rows[0] || intent;
        }

        // Server-side verification of amount (subunits or major string) and currency
        if (
          expectedAmountSubunits !== undefined &&
          intent.amount_subunits !== null &&
          intent.amount_subunits !== undefined &&
          Number(expectedAmountSubunits) !== Number(intent.amount_subunits)
        ) {
          return { settled: false, reason: "PAYMENT_AMOUNT_MISMATCH", intent };
        }
        if (
          expectedAmount !== undefined &&
          Number(expectedAmount).toFixed(2) !== Number(intent.amount).toFixed(2)
        ) {
          return { settled: false, reason: "PAYMENT_AMOUNT_MISMATCH", intent };
        }
        if (
          expectedCurrency !== undefined &&
          String(expectedCurrency).toUpperCase() !== String(intent.currency).toUpperCase()
        ) {
          return { settled: false, reason: "PAYMENT_CURRENCY_MISMATCH", intent };
        }

        // Reject settlement if order is no longer pending_payment (already paid, expired, cancelled, or refunded)
        if (!order || order.status !== "pending_payment") {
          return {
            settled: false,
            reason: "ORDER_NOT_PENDING",
            orderId: intent.order_id,
            orderStatus: order?.status || null,
            order,
            intent,
          };
        }

        // Reject settlement if payment intent itself is not in a payable state
        if (!["requires_payment_method", "processing"].includes(intent.status)) {
          return {
            settled: false,
            reason: "INTENT_NOT_PAYABLE",
            orderId: order.id,
            orderStatus: order.status,
            intentStatus: intent.status,
            order,
            intent,
          };
        }

        // Reject settlement if reservation is no longer pending (defense in depth)
        if (!reservation || reservation.status !== "pending") {
          return {
            settled: false,
            reason: "RESERVATION_NOT_PENDING",
            orderId: order.id,
            orderStatus: order.status,
            reservationStatus: reservation?.status || null,
            order,
            intent,
          };
        }

        // 4. Transition reservation & order & payment intent (locks already held in canonical order)
        const confirmResvRes = await client.query(
          `
          UPDATE inventory_reservations
          SET status = 'confirmed',
              confirmed_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
            AND status = 'pending'
          RETURNING *;
          `,
          [reservation.id]
        );
        const confirmedResv = confirmResvRes.rows[0];

        const updatedOrderRes = await client.query(
          `
          UPDATE orders
          SET status = 'paid',
              paid_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
            AND status = 'pending_payment'
          RETURNING *;
          `,
          [order.id]
        );
        const paidOrder = updatedOrderRes.rows[0];

        await client.query(
          `
          UPDATE payment_intents
          SET status = 'succeeded',
              provider_payment_id = COALESCE($2, provider_payment_id),
              provider_status = COALESCE($3, 'captured'),
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
            AND status IN ('requires_payment_method', 'processing');
          `,
          [resolvedIntentId, providerPaymentId, providerStatus]
        );

        // 5. Canonical lock step 4: flash_sale_items LAST (move reserved -> sold)
        await client.query(
          `
          UPDATE flash_sale_items
          SET reserved_quantity = GREATEST(0, reserved_quantity - $1),
              sold_quantity = sold_quantity + $1,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $2
          RETURNING *;
          `,
          [confirmedResv.quantity, confirmedResv.flash_sale_item_id]
        );

        // 6. Atomically record 'order.paid' domain event in Transactional Outbox
        await OutboxRepository.enqueueEvent(
          {
            aggregateType: "order",
            aggregateId: paidOrder.id,
            eventType: "order.paid",
            payload: {
              orderId: paidOrder.id,
              userId: paidOrder.user_id,
              reservationId: paidOrder.reservation_id,
              paymentIntentId: resolvedIntentId,
              providerPaymentId: intent.provider_payment_id || providerPaymentId || null,
              flashSaleItemId: confirmedResv.flash_sale_item_id,
              quantity: confirmedResv.quantity,
              totalAmount: paidOrder.total_amount,
              currency: paidOrder.currency,
              paidAt: paidOrder.paid_at,
            },
          },
          client
        );

        return {
          settled: true,
          order: paidOrder,
          reservationId: paidOrder.reservation_id,
          flashSaleItemId: confirmedResv.flash_sale_item_id,
          quantity: confirmedResv.quantity,
        };
      },
      { onDeadlockRetry }
    );
  }

  /**
   * Fetch refund record by payment intent ID
   */
  static async getRefundByPaymentIntentId(paymentIntentId, client = pool) {
    const result = await client.query(
      `SELECT * FROM payment_refunds WHERE payment_intent_id = $1;`,
      [paymentIntentId]
    );
    return result.rows[0] || null;
  }

  /**
   * Atomically record a late-payment refund and transition order & payment_intent ONLY when refund succeeds.
   * Tracks 'pending' / 'failed' refund states independently so retries and webhook reconciliation remain truthful.
   * Canonical lock order:
   * inventory_reservations -> orders -> payment_intents -> payment_refunds -> outbox_events.
   */
  static async recordRefundAndTransitionOrder({
    orderId,
    paymentIntentId,
    refundId,
    amount,
    currency,
    reason = "inventory_expired",
    status = "succeeded",
    provider = "mock",
    providerRefundId = null,
    providerStatus = null,
    lastError = null,
    onDeadlockRetry = null,
  }) {
    if (!["pending", "succeeded", "failed"].includes(status)) {
      const err = new Error(`Invalid payment_refunds target status: '${status}'`);
      err.code = "ILLEGAL_STATE_TRANSITION";
      err.statusCode = 409;
      throw err;
    }

    const lookupRes = await pool.query(
      `SELECT id, reservation_id FROM orders WHERE id = $1;`,
      [orderId]
    );
    const reservationId = lookupRes.rows[0]?.reservation_id || null;

    return withTransaction(
      async (client) => {
        // 1. Canonical lock step 1: inventory_reservations FIRST
        if (reservationId) {
          await client.query(
            `SELECT id FROM inventory_reservations WHERE id = $1 FOR UPDATE;`,
            [reservationId]
          );
        }

        // 2. Canonical lock step 2: orders SECOND
        const orderLock = await client.query(
          `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
          [orderId]
        );
        const order = orderLock.rows[0];

        // 3. Canonical lock step 3: payment_intents THIRD
        await client.query(
          `SELECT id FROM payment_intents WHERE id = $1 FOR UPDATE;`,
          [paymentIntentId]
        );

        // 4. Canonical lock step 4: payment_refunds FOR UPDATE
        const refundLock = await client.query(
          `SELECT * FROM payment_refunds WHERE payment_intent_id = $1 FOR UPDATE;`,
          [paymentIntentId]
        );
        const existingRefund = refundLock.rows[0] || null;

        if (existingRefund?.status === "succeeded") {
          return {
            recorded: false,
            alreadyRefunded: true,
            refund: existingRefund,
            order,
          };
        }

        if (!order || !["expired", "cancelled"].includes(order.status)) {
          return {
            recorded: false,
            alreadyRefunded: false,
            reason: "ORDER_NOT_ELIGIBLE_FOR_REFUND",
            orderStatus: order?.status || null,
            refund: existingRefund,
            order,
          };
        }

        // Allow retrying a 'failed' refund or promoting 'pending' -> 'succeeded' | 'failed';
        // do not overwrite an already-'pending' refund with another duplicate 'pending' insert.
        if (existingRefund?.status === "pending" && status === "pending") {
          return {
            recorded: false,
            alreadyRefunded: false,
            refundPending: true,
            refund: existingRefund,
            order,
          };
        }

        const refundUpsert = await client.query(
          `
          INSERT INTO payment_refunds (
            id,
            order_id,
            payment_intent_id,
            amount,
            currency,
            reason,
            status,
            provider,
            provider_refund_id,
            provider_status,
            attempts,
            last_error,
            created_at,
            updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT (payment_intent_id)
          DO UPDATE SET
            id = EXCLUDED.id,
            status = EXCLUDED.status,
            reason = EXCLUDED.reason,
            provider = EXCLUDED.provider,
            provider_refund_id = COALESCE(EXCLUDED.provider_refund_id, payment_refunds.provider_refund_id),
            provider_status = COALESCE(EXCLUDED.provider_status, payment_refunds.provider_status),
            attempts = payment_refunds.attempts + 1,
            last_error = EXCLUDED.last_error,
            updated_at = CURRENT_TIMESTAMP
          WHERE payment_refunds.status IN ('pending', 'failed')
          RETURNING *;
          `,
          [
            refundId,
            orderId,
            paymentIntentId,
            amount,
            currency,
            reason,
            status,
            provider,
            providerRefundId,
            providerStatus,
            lastError,
          ]
        );

        let updatedOrder = order;
        if (status === "succeeded") {
          const orderUpdate = await client.query(
            `
            UPDATE orders
            SET status = 'refunded',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status IN ('expired', 'cancelled')
            RETURNING *;
            `,
            [orderId]
          );
          if (orderUpdate.rowCount === 1) {
            updatedOrder = orderUpdate.rows[0];
          }

          await client.query(
            `
            UPDATE payment_intents
            SET status = 'refunded',
                provider_status = 'refunded',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status <> 'refunded';
            `,
            [paymentIntentId]
          );

          await OutboxRepository.enqueueEvent(
            {
              aggregateType: "payment",
              aggregateId: paymentIntentId,
              eventType: "payment.refunded",
              payload: {
                refundId,
                orderId,
                paymentIntentId,
                amount,
                currency,
                reason,
                status,
              },
            },
            client
          );
        }

        return {
          recorded: status === "succeeded",
          refundPersisted: refundUpsert.rowCount === 1,
          refundPending: status === "pending",
          refundFailed: status === "failed",
          alreadyRefunded: false,
          order: updatedOrder,
          refund: refundUpsert.rows[0] || existingRefund,
        };
      },
      { onDeadlockRetry }
    );
  }

  /**
   * Reconcile a 'pending' (or retried) refund toward 'succeeded' or 'failed'.
   * Rejects transitions out of terminal 'succeeded'.
   * Canonical lock order: inventory_reservations -> orders -> payment_intents -> payment_refunds -> outbox_events.
   */
  static async reconcileRefundTransition({
    paymentIntentId,
    refundId = null,
    providerRefundId = null,
    providerStatus = null,
    targetStatus,
    onDeadlockRetry = null,
  }) {
    if (!["succeeded", "failed"].includes(targetStatus)) {
      const err = new Error(`Illegal refund reconciliation target: '${targetStatus}'`);
      err.code = "ILLEGAL_STATE_TRANSITION";
      err.statusCode = 409;
      throw err;
    }

    const lookupRes = await pool.query(
      `
      SELECT pi.id AS intent_id, pi.order_id, o.reservation_id
      FROM payment_intents pi
      JOIN orders o ON pi.order_id = o.id
      WHERE pi.id = $1;
      `,
      [paymentIntentId]
    );
    if (lookupRes.rowCount === 0) {
      return { updated: false, reason: "INTENT_NOT_FOUND" };
    }
    const { order_id: orderId, reservation_id: reservationId } = lookupRes.rows[0];

    return withTransaction(
      async (client) => {
        if (reservationId) {
          await client.query(
            `SELECT id FROM inventory_reservations WHERE id = $1 FOR UPDATE;`,
            [reservationId]
          );
        }

        const orderLock = await client.query(
          `SELECT * FROM orders WHERE id = $1 FOR UPDATE;`,
          [orderId]
        );
        const order = orderLock.rows[0];

        await client.query(
          `SELECT id FROM payment_intents WHERE id = $1 FOR UPDATE;`,
          [paymentIntentId]
        );

        const refundLock = await client.query(
          `SELECT * FROM payment_refunds WHERE payment_intent_id = $1 FOR UPDATE;`,
          [paymentIntentId]
        );
        if (refundLock.rowCount === 0) {
          return { updated: false, reason: "REFUND_NOT_FOUND" };
        }
        const refund = refundLock.rows[0];

        if (refund.status === "succeeded") {
          if (targetStatus === "succeeded") {
            return {
              updated: false,
              alreadyRefunded: true,
              refund,
              order,
            };
          }
          return {
            updated: false,
            illegalTransition: true,
            reason: "ILLEGAL_STATE_TRANSITION",
            currentStatus: refund.status,
            targetStatus,
            refund,
            order,
          };
        }

        const updatedRefundRes = await client.query(
          `
          UPDATE payment_refunds
          SET status = $2,
              id = COALESCE($3, id),
              provider_refund_id = COALESCE($4, provider_refund_id),
              provider_status = COALESCE($5, provider_status),
              updated_at = CURRENT_TIMESTAMP
          WHERE payment_intent_id = $1
            AND status IN ('pending', 'failed')
          RETURNING *;
          `,
          [paymentIntentId, targetStatus, refundId, providerRefundId || refundId, providerStatus]
        );
        const updatedRefund = updatedRefundRes.rows[0];

        let updatedOrder = order;
        if (targetStatus === "succeeded") {
          const orderUpdate = await client.query(
            `
            UPDATE orders
            SET status = 'refunded',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status IN ('expired', 'cancelled')
            RETURNING *;
            `,
            [orderId]
          );
          if (orderUpdate.rowCount === 1) {
            updatedOrder = orderUpdate.rows[0];
          }

          await client.query(
            `
            UPDATE payment_intents
            SET status = 'refunded',
                provider_status = 'refunded',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status <> 'refunded';
            `,
            [paymentIntentId]
          );

          await OutboxRepository.enqueueEvent(
            {
              aggregateType: "payment",
              aggregateId: paymentIntentId,
              eventType: "payment.refunded",
              payload: {
                refundId: updatedRefund.id,
                orderId,
                paymentIntentId,
                amount: updatedRefund.amount,
                currency: updatedRefund.currency,
                reason: updatedRefund.reason,
                status: "succeeded",
              },
            },
            client
          );
        }

        return {
          updated: true,
          alreadyRefunded: false,
          refund: updatedRefund,
          order: updatedOrder,
        };
      },
      { onDeadlockRetry }
    );
  }
}
