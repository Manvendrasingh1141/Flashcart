import pool from "../configs/postgres.js";
import { AppError } from "../utils/app-error.js";
import { OrderRepository } from "../repositories/order.repository.js";
import { PaymentRepository } from "../repositories/payment.repository.js";
import {
  defaultPaymentGateway,
  toCurrencySubunits,
} from "../adapters/payment-gateway.adapter.js";
import { cancelReservationExpiryJob } from "../queues/reservation-expiry.queue.js";
import { OrderService } from "./order.service.js";
import { InventoryReservationService } from "./inventory-reservation.service.js";
import { acquireLock, releaseLock } from "../utils/lock.js";
import { recordOrderTransitionMetric } from "./metrics.service.js";

function formatClientPaymentIntent(intent, gatewayAdapter) {
  const provider = intent.provider || gatewayAdapter?.provider || "mock";
  const payload = {
    payment_intent_id: intent.id,
    provider,
    provider_order_id: intent.provider_order_id || null,
    provider_payment_id: intent.provider_payment_id || null,
    provider_status: intent.provider_status || null,
    amount: intent.amount,
    amount_subunits:
      intent.amount_subunits !== null && intent.amount_subunits !== undefined
        ? Number(intent.amount_subunits)
        : toCurrencySubunits(intent.amount, intent.currency || "INR", {
            supportedCurrencies: ["INR", "USD"],
          }),
    currency: intent.currency,
    status: intent.status,
    order_id: intent.order_id,
  };

  // Expose ONLY the public Test Mode Key ID for Razorpay Standard Checkout; never expose secrets
  if (provider === "razorpay" && gatewayAdapter?.keyId) {
    payload.key_id = gatewayAdapter.keyId;
  } else if (provider === "mock") {
    payload.client_secret = intent.client_secret;
  }

  return payload;
}

export class PaymentService {
  /**
   * Initialize a payment intent for an unpaid order
   */
  static async createPaymentIntentForOrder({
    orderId,
    userId,
    gatewayAdapter = defaultPaymentGateway,
  }) {
    if (!orderId) {
      throw new AppError("Order ID is required", 400, "ORDER_ID_REQUIRED");
    }
    if (!userId) {
      throw new AppError("User ID is required", 400, "USER_ID_REQUIRED");
    }

    // 1. Fetch order details
    const order = await OrderRepository.getOrderById(orderId);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    // 2. Authorization check: Order must belong to caller
    if (order.user_id !== userId) {
      throw new AppError(
        "You do not have permission to pay for this order",
        403,
        "UNAUTHORIZED_ORDER"
      );
    }

    // 3. Status check: Order must be pending_payment
    if (order.status !== "pending_payment") {
      throw new AppError(
        `Order is in '${order.status}' status and cannot accept payment`,
        409,
        "INVALID_ORDER_STATUS"
      );
    }

    // 4. Expiration check: Order payment window must still be active
    const now = new Date();
    if (new Date(order.expires_at) <= now) {
      throw new AppError(
        "Order payment window has expired. Inventory reservation was released.",
        410,
        "ORDER_EXPIRED"
      );
    }

    // 5. Existing active intent check
    const existingIntent = await PaymentRepository.getPaymentIntentByOrderId(orderId);
    if (
      existingIntent &&
      (existingIntent.status === "requires_payment_method" || existingIntent.status === "processing")
    ) {
      return formatClientPaymentIntent(existingIntent, gatewayAdapter);
    }

    // 6. Invoke Payment Gateway Adapter (kept outside PostgreSQL row locks)
    const gatewayResult = await gatewayAdapter.createPaymentIntent({
      amount: order.total_amount,
      currency: order.currency,
      orderId: order.id,
      userId,
    });

    // 7. Persist payment intent transactionally only if order is still pending & active
    const createOutcome = await PaymentRepository.createPaymentIntentIfOrderPending({
      id: gatewayResult.paymentIntentId,
      orderId: order.id,
      userId,
      amount: order.total_amount,
      currency: order.currency,
      status: gatewayResult.status,
      clientSecret: gatewayResult.clientSecret,
      provider: gatewayResult.provider || gatewayAdapter.provider || "mock",
      providerOrderId: gatewayResult.providerOrderId || null,
      providerStatus: gatewayResult.providerStatus || null,
      amountSubunits: gatewayResult.amountSubunits || null,
    });

    if (!createOutcome.created) {
      if (createOutcome.reused && createOutcome.intent) {
        return formatClientPaymentIntent(createOutcome.intent, gatewayAdapter);
      }
      if (createOutcome.reason === "ORDER_EXPIRED") {
        throw new AppError(
          "Order payment window has expired. Inventory reservation was released.",
          410,
          "ORDER_EXPIRED"
        );
      }
      throw new AppError(
        `Order is in '${createOutcome.orderStatus || createOutcome.reason}' status and cannot accept payment`,
        409,
        "INVALID_ORDER_STATUS"
      );
    }

    return formatClientPaymentIntent(createOutcome.intent, gatewayAdapter);
  }

  /**
   * Verify Razorpay Standard Checkout callback response server-side:
   * 1. Validate caller owns the order and stored provider_order_id matches.
   * 2. Verify timing-safe HMAC-SHA256(key_secret, `${order_id}|${payment_id}`).
   * 3. Query Razorpay /v1/payments/:id for authoritative payment status, amount & currency.
   * 4. Handle authorized vs captured capture semantics strictly via Step 69 state machine.
   */
  static async verifyRazorpayCheckoutPayment({
    orderId,
    userId,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    gatewayAdapter = defaultPaymentGateway,
  }) {
    if (!orderId) throw new AppError("Order ID is required", 400, "ORDER_ID_REQUIRED");
    if (!userId) throw new AppError("User ID is required", 400, "USER_ID_REQUIRED");
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      throw new AppError(
        "razorpay_order_id, razorpay_payment_id, and razorpay_signature are required",
        400,
        "RAZORPAY_VERIFICATION_FIELDS_REQUIRED"
      );
    }

    if (gatewayAdapter?.provider !== "razorpay") {
      throw new AppError(
        "Razorpay checkout verification requires Razorpay Test Mode adapter",
        400,
        "PAYMENT_PROVIDER_MISMATCH"
      );
    }

    const order = await OrderRepository.getOrderById(orderId);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }
    if (order.user_id !== userId) {
      throw new AppError(
        "You do not have permission to verify payment for this order",
        403,
        "UNAUTHORIZED_ORDER"
      );
    }

    const intent = await PaymentRepository.getPaymentIntentByOrderId(orderId);
    if (!intent) {
      throw new AppError("Payment intent not found for this order", 404, "PAYMENT_INTENT_NOT_FOUND");
    }
    if (intent.provider !== "razorpay" || intent.provider_order_id !== razorpayOrderId) {
      throw new AppError(
        "Provided Razorpay order ID does not match FlashCart order record",
        400,
        "PROVIDER_ORDER_MISMATCH"
      );
    }

    // Check timing-safe Checkout Signature
    const isValidSig = gatewayAdapter.verifyCheckoutSignature({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    });
    if (!isValidSig) {
      throw new AppError("Invalid Razorpay checkout signature", 401, "INVALID_PAYMENT_SIGNATURE");
    }

    // Verify authoritative payment state from Razorpay server API
    const providerPayment = await gatewayAdapter.fetchPayment(razorpayPaymentId);
    if (!providerPayment || providerPayment.order_id !== intent.provider_order_id) {
      throw new AppError(
        "Provider payment does not belong to this Razorpay order",
        400,
        "PROVIDER_ORDER_MISMATCH"
      );
    }
    if (String(providerPayment.currency || "").toUpperCase() !== String(intent.currency).toUpperCase()) {
      throw new AppError("Provider payment currency mismatch", 400, "PAYMENT_CURRENCY_MISMATCH");
    }

    const expectedSubunits =
      intent.amount_subunits !== null && intent.amount_subunits !== undefined
        ? Number(intent.amount_subunits)
        : toCurrencySubunits(intent.amount, intent.currency);

    if (Number(providerPayment.amount) !== expectedSubunits) {
      throw new AppError("Provider payment amount mismatch", 400, "PAYMENT_AMOUNT_MISMATCH");
    }

    let authoritativePayment = providerPayment;
    await PaymentRepository.attachProviderPaymentReference({
      paymentIntentId: intent.id,
      providerPaymentId: authoritativePayment.id,
      providerStatus: authoritativePayment.status,
    });

    // Distinguish authorized vs captured: NEVER treat 'authorized' as 'paid' without capture!
    if (authoritativePayment.status === "authorized") {
      await PaymentRepository.markPaymentIntentProcessing(intent.id, {
        providerPaymentId: authoritativePayment.id,
        providerStatus: "authorized",
      });

      const currentOrder = await OrderRepository.getOrderById(orderId);
      const canCapture =
        gatewayAdapter.autoCapture === true &&
        currentOrder?.status === "pending_payment" &&
        Date.parse(currentOrder.expires_at) > Date.now();

      if (canCapture) {
        authoritativePayment = await gatewayAdapter.capturePayment({
          paymentId: authoritativePayment.id,
          amountSubunits: expectedSubunits,
          currency: intent.currency,
        });
      } else if (
        gatewayAdapter.autoCapture === true &&
        currentOrder &&
        ["expired", "cancelled"].includes(currentOrder.status)
      ) {
        // Payment authorized after reservation expiry -> do NOT leave capture incomplete or mark paid
        const freshOrder = await OrderRepository.getOrderById(orderId);
        return {
          verified: true,
          settled: false,
          authorizedOnly: true,
          providerStatus: authoritativePayment.status,
          order: freshOrder,
        };
      } else {
        const freshOrder = await OrderRepository.getOrderById(orderId);
        return {
          verified: true,
          settled: false,
          authorized: true,
          providerStatus: "authorized",
          order: freshOrder,
        };
      }
    }

    let settlement = null;
    if (authoritativePayment.status === "captured") {
      settlement = await this.handlePaymentSuccess(intent.id, {
        expectedAmountSubunits: authoritativePayment.amount,
        expectedCurrency: authoritativePayment.currency,
        providerPaymentId: authoritativePayment.id,
        providerStatus: "captured",
        gatewayAdapter,
      });
    } else if (authoritativePayment.status === "failed") {
      settlement = await this.handlePaymentFailure(intent.id, {
        providerPaymentId: authoritativePayment.id,
        providerStatus: "failed",
      });
    } else if (authoritativePayment.status === "refunded") {
      settlement = await this.reconcileRefund({
        paymentIntentId: intent.id,
        targetStatus: "succeeded",
        providerStatus: "processed",
        gatewayAdapter,
      });
    }

    const updatedOrder = await OrderRepository.getOrderById(orderId);
    return {
      verified: true,
      settled: Boolean(settlement?.settled),
      refunded: Boolean(settlement?.refunded),
      refundPending: Boolean(settlement?.refundPending),
      providerStatus: authoritativePayment.status,
      settlement,
      order: updatedOrder,
    };
  }

  /**
   * Process payment_intent.succeeded / payment.captured event: confirm order & inventory, cancel expiry timer,
   * or trigger an automated refund if the order already expired/cancelled (late payment).
   */
  static async handlePaymentSuccess(
    paymentIntentId,
    {
      expectedAmount,
      expectedAmountSubunits,
      expectedCurrency,
      providerPaymentId = null,
      providerStatus = null,
      gatewayAdapter = defaultPaymentGateway,
    } = {}
  ) {
    if (!paymentIntentId) {
      throw new AppError("Payment Intent ID is required", 400, "PAYMENT_INTENT_ID_REQUIRED");
    }

    // 1. Transactionally settle payment in PostgreSQL
    const settlement = await PaymentRepository.settleSuccessfulPayment({
      paymentIntentId,
      expectedAmount,
      expectedAmountSubunits,
      expectedCurrency,
      providerPaymentId,
      providerStatus,
    });

    if (settlement.reason === "PAYMENT_AMOUNT_MISMATCH") {
      throw new AppError(
        "Webhook payment amount does not match order amount",
        400,
        "PAYMENT_AMOUNT_MISMATCH"
      );
    }
    if (settlement.reason === "PAYMENT_CURRENCY_MISMATCH") {
      throw new AppError(
        "Webhook payment currency does not match order currency",
        400,
        "PAYMENT_CURRENCY_MISMATCH"
      );
    }

    if (settlement.settled) {
      recordOrderTransitionMetric("paid");
      // 2. Cancel the BullMQ delayed reservation expiry job
      if (settlement.reservationId) {
        try {
          await cancelReservationExpiryJob(settlement.reservationId);
        } catch (err) {
          console.error(
            `[Queue Warning] Failed to cancel expiry job for reservation ${settlement.reservationId}:`,
            err
          );
        }
      }
      return settlement;
    }

    // 3. Late payment edge case: inventory was already released (order expired or cancelled)
    if (
      settlement.reason === "ORDER_NOT_PENDING" &&
      (settlement.orderStatus === "expired" || settlement.orderStatus === "cancelled")
    ) {
      return await this._initiateLatePaymentRefund({
        order: settlement.order,
        intent: settlement.intent,
        gatewayAdapter,
      });
    }

    // 4. Already refunded -> idempotent no-op
    if (settlement.reason === "ORDER_NOT_PENDING" && settlement.orderStatus === "refunded") {
      const existingRefund = await PaymentRepository.getRefundByPaymentIntentId(paymentIntentId);
      return {
        settled: false,
        reason: "ORDER_NOT_PENDING",
        orderStatus: "refunded",
        refunded: false,
        alreadyRefunded: true,
        refund: existingRefund,
      };
    }

    return settlement;
  }

  /**
   * Coordinate safe, single-execution gateway refund for late payment webhooks
   * Supports synchronous ('succeeded'), async/uncertain ('pending'), and retryable ('failed') refund states.
   */
  static async _initiateLatePaymentRefund({ order, intent, gatewayAdapter = defaultPaymentGateway }) {
    const lockKey = `lock:payment:refund:${intent.id}`;
    const lock = await acquireLock(lockKey, 10000);

    try {
      // Re-check idempotently inside lock before calling external gateway
      const existingRefund = await PaymentRepository.getRefundByPaymentIntentId(intent.id);
      if (existingRefund?.status === "succeeded") {
        return {
          settled: false,
          reason: "ORDER_NOT_PENDING",
          orderId: order.id,
          orderStatus: "refunded",
          refunded: false,
          alreadyRefunded: true,
          refundId: existingRefund.id,
          refund: existingRefund,
        };
      }

      if (existingRefund?.status === "pending") {
        // Case A: We have a real provider refund ID -> poll provider refund status without re-issuing
        if (existingRefund.provider_refund_id) {
          if (typeof gatewayAdapter.getRefundStatus === "function") {
            const providerState = await gatewayAdapter.getRefundStatus(
              existingRefund.provider_refund_id
            );
            if (providerState?.status === "succeeded" || providerState?.status === "failed") {
              const rec = await PaymentRepository.reconcileRefundTransition({
                paymentIntentId: intent.id,
                refundId: existingRefund.provider_refund_id,
                providerRefundId: existingRefund.provider_refund_id,
                providerStatus: providerState.providerStatus || providerState.status,
                targetStatus: providerState.status,
              });
              if (rec.updated && providerState.status === "succeeded") {
                recordOrderTransitionMetric("refunded");
              }
              return {
                settled: false,
                reason: "ORDER_NOT_PENDING",
                orderId: order.id,
                orderStatus: rec.order?.status || order.status,
                refunded: providerState.status === "succeeded" && rec.updated,
                refundPending: false,
                refundFailed: providerState.status === "failed",
                alreadyRefunded: Boolean(rec.alreadyRefunded),
                refundId: existingRefund.id,
                refund: rec.refund,
              };
            }
          }

          return {
            settled: false,
            reason: "ORDER_NOT_PENDING",
            orderId: order.id,
            orderStatus: order.status,
            refunded: false,
            refundPending: true,
            alreadyRefunded: false,
            alreadyInitiated: true,
            refundId: existingRefund.id,
            refund: existingRefund,
          };
        }

        // Case B: Previous refund attempt timed out before returning a provider refund ID.
        // Inspect existing refunds on the payment first to avoid duplicate refunds.
        if (
          typeof gatewayAdapter.fetchPaymentRefunds === "function" &&
          intent.provider_payment_id
        ) {
          const remoteRefunds = await gatewayAdapter.fetchPaymentRefunds(intent.provider_payment_id);
          if (remoteRefunds.length > 0) {
            const matched = remoteRefunds[0];
            const rec = await PaymentRepository.recordRefundAndTransitionOrder({
              orderId: order.id,
              paymentIntentId: intent.id,
              refundId: matched.refundId,
              amount: intent.amount,
              currency: intent.currency,
              reason: existingRefund.reason || "inventory_expired",
              status: matched.status,
              provider: intent.provider || gatewayAdapter?.provider || "mock",
              providerRefundId: matched.providerRefundId,
              providerStatus: matched.providerStatus,
            });
            if (rec.recorded) {
              recordOrderTransitionMetric("refunded");
            }
            return {
              settled: false,
              reason: "ORDER_NOT_PENDING",
              orderId: order.id,
              orderStatus: rec.order?.status || order.status,
              refunded: rec.recorded,
              refundPending: matched.status === "pending",
              alreadyRefunded: rec.alreadyRefunded,
              alreadyInitiated: true,
              refundId: matched.refundId,
              refund: rec.refund,
            };
          }
        }
        // Otherwise fall through and safely re-issue via refundPaymentIntent
      }

      const reason = order.status === "expired" ? "inventory_expired" : "order_cancelled";

      // 1. Trigger refund via provider-neutral gateway adapter using authoritative DB amount/currency
      const activeProvider = intent.provider || gatewayAdapter?.provider || "mock";
      let gatewayRefund;
      try {
        gatewayRefund = await gatewayAdapter.refundPaymentIntent({
          paymentIntentId: intent.id,
          providerPaymentId: intent.provider_payment_id || null,
          amount: intent.amount,
          currency: intent.currency,
          reason,
          idempotencyKey: `refund_${intent.id}`,
        });
      } catch (gwErr) {
        // Uncertain timeout/transport errors become 'pending' (reconcilable without duplicate refund);
        // explicit gateway rejections record 'failed' (safely retryable later).
        const fallbackStatus = gwErr?.uncertain ? "pending" : "failed";
        const fallbackRefundId = existingRefund?.id || `ref_${fallbackStatus}_${intent.id}`;
        await PaymentRepository.recordRefundAndTransitionOrder({
          orderId: order.id,
          paymentIntentId: intent.id,
          refundId: fallbackRefundId,
          amount: intent.amount,
          currency: intent.currency,
          reason,
          status: fallbackStatus,
          provider: activeProvider,
          providerStatus: fallbackStatus,
          lastError: gwErr?.message || String(gwErr),
        }).catch(() => {});
        throw gwErr;
      }

      const targetRefundStatus = gatewayRefund.status || "succeeded";

      // 2. Persist refund audit row and transition order & payment_intent ONLY when 'succeeded'
      const recordResult = await PaymentRepository.recordRefundAndTransitionOrder({
        orderId: order.id,
        paymentIntentId: intent.id,
        refundId: gatewayRefund.refundId,
        amount: intent.amount,
        currency: intent.currency,
        reason,
        status: targetRefundStatus,
        provider: activeProvider,
        providerRefundId: gatewayRefund.providerRefundId || gatewayRefund.refundId,
        providerStatus: gatewayRefund.providerStatus || targetRefundStatus,
      });

      if (recordResult.recorded) {
        recordOrderTransitionMetric("refunded");
      }

      return {
        settled: false,
        reason: "ORDER_NOT_PENDING",
        orderId: order.id,
        orderStatus: recordResult.order?.status || (recordResult.recorded ? "refunded" : order.status),
        refunded: recordResult.recorded,
        refundPending: targetRefundStatus === "pending",
        refundFailed: targetRefundStatus === "failed",
        alreadyRefunded: recordResult.alreadyRefunded,
        refundId: recordResult.refund?.id || gatewayRefund.refundId,
        refund: recordResult.refund,
      };
    } finally {
      if (lock?.acquired) {
        await releaseLock(lockKey, lock.identifier);
      }
    }
  }

  /**
   * Reconcile an async/uncertain ('pending') or retried refund via webhook or gateway status check.
   */
  static async reconcileRefund({
    paymentIntentId,
    refundId = null,
    providerStatus = null,
    targetStatus = null,
    gatewayAdapter = defaultPaymentGateway,
  }) {
    if (!paymentIntentId) {
      throw new AppError("Payment Intent ID is required", 400, "PAYMENT_INTENT_ID_REQUIRED");
    }

    let resolvedStatus = targetStatus;
    let resolvedProviderStatus = providerStatus;
    if (!resolvedStatus && typeof gatewayAdapter.getRefundStatus === "function") {
      const existing = await PaymentRepository.getRefundByPaymentIntentId(paymentIntentId);
      if (!existing) {
        throw new AppError("Refund record not found for payment intent", 404, "REFUND_NOT_FOUND");
      }
      const lookup = await gatewayAdapter.getRefundStatus(refundId || existing.provider_refund_id || existing.id);
      resolvedStatus = lookup?.status;
      resolvedProviderStatus = resolvedProviderStatus || lookup?.providerStatus || null;
    }

    if (!resolvedStatus || !["succeeded", "failed"].includes(resolvedStatus)) {
      return { updated: false, pending: true, reason: "REFUND_STILL_PENDING" };
    }

    const res = await PaymentRepository.reconcileRefundTransition({
      paymentIntentId,
      refundId,
      providerRefundId: refundId,
      providerStatus: resolvedProviderStatus,
      targetStatus: resolvedStatus,
    });

    if (res.illegalTransition) {
      throw new AppError(
        `Cannot transition refund from '${res.currentStatus}' to '${res.targetStatus}'`,
        409,
        "ILLEGAL_STATE_TRANSITION"
      );
    }

    if (res.updated && resolvedStatus === "succeeded") {
      recordOrderTransitionMetric("refunded");
    }

    return res;
  }

  /**
   * Process payment_intent.payment_failed / payment.failed event: atomically mark intent failed and release inventory
   * inside canonical lock order (never overwriting an already-succeeded/refunded payment intent).
   */
  static async handlePaymentFailure(
    paymentIntentId,
    { providerPaymentId = null, providerStatus = "failed" } = {}
  ) {
    if (!paymentIntentId) {
      throw new AppError("Payment Intent ID is required", 400, "PAYMENT_INTENT_ID_REQUIRED");
    }

    const intent = await PaymentRepository.getPaymentIntentById(paymentIntentId);
    if (!intent) {
      return { handled: false, reason: "INTENT_NOT_FOUND" };
    }

    if (providerPaymentId || providerStatus) {
      await PaymentRepository.attachProviderPaymentReference({
        paymentIntentId: intent.id,
        providerPaymentId,
        providerStatus,
      }).catch(() => {});
    }

    const cancelResult = await OrderRepository.cancelOrderAndReservation({
      orderId: intent.order_id,
      failedPaymentIntentId: intent.id,
    });

    if (cancelResult.cancelled) {
      recordOrderTransitionMetric("cancelled");
      const { order, reservation } = cancelResult;

      if (reservation) {
        try {
          await InventoryReservationService.release({
            userId: order.user_id,
            flashSaleItemId: reservation.flash_sale_item_id,
            reservationId: reservation.id,
            quantity: reservation.quantity,
          });
        } catch (err) {
          console.error("[Redis Warning] Failed to release inventory on payment failure:", err);
        }

        try {
          await cancelReservationExpiryJob(reservation.id);
        } catch (err) {
          console.error("[Queue Warning] Failed to cancel expiry timer on payment failure:", err);
        }
      }

      return { handled: true, status: "ORDER_CANCELLED_INVENTORY_RELEASED", order };
    }

    // Order already transitioned (e.g. paid/expired/cancelled/refunded): only mark intent failed
    // if it is still awaiting payment, never overwriting 'succeeded' or 'refunded'.
    await pool.query(
      `
      UPDATE payment_intents
      SET status = 'failed',
          provider_status = COALESCE($2, provider_status),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND status IN ('requires_payment_method', 'processing');
      `,
      [intent.id, providerStatus]
    );

    return {
      handled: true,
      status: "ALREADY_SETTLED_OR_EXPIRED",
      error: `Order is in '${cancelResult.currentStatus || cancelResult.reason}' status and cannot be cancelled`,
    };
  }
}
