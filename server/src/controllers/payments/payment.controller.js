import { PaymentService } from "../../services/payment.service.js";
import { OrderService } from "../../services/order.service.js";
import { PaymentRepository } from "../../repositories/payment.repository.js";
import { WebhookRepository } from "../../repositories/webhook.repository.js";
import {
  defaultPaymentGateway,
  mockPaymentGateway,
  RazorpayPaymentGatewayAdapter,
  getPaymentGatewayAdapter,
} from "../../adapters/payment-gateway.adapter.js";
import { AppError } from "../../utils/app-error.js";
import { recordWebhookMetric } from "../../services/metrics.service.js";

function resolveGatewayForRequest(req) {
  return req.app?.locals?.paymentGateway || getPaymentGatewayAdapter();
}

export class PaymentController {
  /**
   * POST /api/v1/payments/orders/:orderId/payment-intent
   * Create or retrieve payment intent / Razorpay order for an order
   */
  static async createIntent(req, res, next) {
    try {
      const userId = req.user?.user_id || req.user?.id;
      const { orderId } = req.params;
      const gatewayAdapter = resolveGatewayForRequest(req);

      const intent = await PaymentService.createPaymentIntentForOrder({
        orderId,
        userId,
        gatewayAdapter,
      });

      return res.status(201).json({
        success: true,
        data: {
          payment_intent: intent,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/payments/orders/:orderId/verify
   * Verify Razorpay Standard Checkout response signature & authoritative server payment state
   */
  static async verifyCheckout(req, res, next) {
    try {
      const userId = req.user?.user_id || req.user?.id;
      const { orderId } = req.params;
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body ?? {};
      const gatewayAdapter = resolveGatewayForRequest(req);

      const result = await PaymentService.verifyRazorpayCheckoutPayment({
        orderId,
        userId,
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
        gatewayAdapter,
      });

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/payments/webhook
   * Ingest and verify cryptographic payment gateway webhooks (Razorpay X-Razorpay-Signature or Mock)
   */
  static async handleWebhook(req, res, next) {
    try {
      const rzpSignature = req.headers["x-razorpay-signature"];
      const mockSignature = req.headers["x-webhook-signature"];

      if (!rzpSignature && !mockSignature) {
        throw new AppError(
          "Header 'x-razorpay-signature' or 'x-webhook-signature' is required",
          400,
          "WEBHOOK_SIGNATURE_REQUIRED"
        );
      }

      const rawPayload = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.isBuffer(req.body)
          ? req.body
          : typeof req.body === "string"
            ? Buffer.from(req.body, "utf8")
            : null;

      if (!rawPayload || rawPayload.length === 0) {
        throw new AppError("Raw webhook payload buffer is required", 400, "MALFORMED_WEBHOOK_PAYLOAD");
      }

      const configuredAdapter = resolveGatewayForRequest(req);
      let webhookAdapter;
      let signatureHeader;
      let headerEventId = null;

      if (rzpSignature) {
        signatureHeader = rzpSignature;
        headerEventId = req.headers["x-razorpay-event-id"]
          ? String(req.headers["x-razorpay-event-id"]).trim()
          : null;
        if (configuredAdapter?.provider === "razorpay") {
          webhookAdapter = configuredAdapter;
        } else if (req.app?.locals?.razorpayGateway) {
          webhookAdapter = req.app.locals.razorpayGateway;
        } else {
          webhookAdapter = new RazorpayPaymentGatewayAdapter();
        }
      } else {
        signatureHeader = mockSignature;
        webhookAdapter =
          configuredAdapter?.provider === "mock" ? configuredAdapter : mockPaymentGateway;
      }

      // 1. Verify cryptographic signature directly against wire bytes
      let event;
      try {
        event = webhookAdapter.constructWebhookEvent(rawPayload, signatureHeader, {
          eventId: headerEventId,
        });
      } catch (err) {
        if (err?.code === "MALFORMED_WEBHOOK_PAYLOAD") {
          throw new AppError("Malformed webhook payload", 400, "MALFORMED_WEBHOOK_PAYLOAD");
        }
        if (err?.code === "WEBHOOK_SECRET_NOT_CONFIGURED") {
          throw err;
        }
        recordWebhookMetric("unknown", "invalid_signature");
        return res.status(401).json({
          success: false,
          error: {
            code: "INVALID_WEBHOOK_SIGNATURE",
            message: "Cryptographic signature verification failed",
          },
        });
      }

      if (!event.id || !event.type) {
        throw new AppError("Malformed webhook payload", 400, "MALFORMED_WEBHOOK_PAYLOAD");
      }

      // 2. Durable state-machine claim in processed_webhooks ('processing' -> 'processed' | 'failed')
      const claim = await WebhookRepository.claimEventForProcessing({
        eventId: event.id,
        provider: event.provider || webhookAdapter.provider || "mock",
        eventType: event.type,
        payload: event,
      });

      if (claim.outcome === "duplicate_processed") {
        recordWebhookMetric(event.type, "duplicate_skipped");
        return res.status(200).json({
          received: true,
          status: "duplicate_skipped",
          event_id: event.id,
        });
      }

      if (claim.outcome === "in_progress") {
        recordWebhookMetric(event.type, "in_progress_conflict");
        return res.status(409).json({
          success: false,
          error: {
            code: "EVENT_PROCESSING_IN_PROGRESS",
            message: "Webhook event is currently being processed by another instance",
          },
          event_id: event.id,
        });
      }

      // 3. Dispatch business handling inside try/catch so crashes mark event 'failed' for safe retry
      let settlementResult = null;
      try {
        if (event.provider === "razorpay") {
          const providerOrderId = event.data?.provider_order_id;
          const providerPaymentId = event.data?.provider_payment_id;
          let intent = null;

          if (providerOrderId) {
            intent = await PaymentRepository.getPaymentIntentByProviderOrderId(
              "razorpay",
              providerOrderId
            );
          }
          if (!intent && providerPaymentId) {
            intent = await PaymentRepository.getPaymentIntentByProviderPaymentId(providerPaymentId);
          }

          if (event.type === "payment.authorized" && intent) {
            if (
              event.data?.currency &&
              String(event.data.currency).toUpperCase() !== String(intent.currency).toUpperCase()
            ) {
              throw new AppError(
                "Webhook payment currency does not match order currency",
                400,
                "PAYMENT_CURRENCY_MISMATCH"
              );
            }
            if (
              event.data?.amount_subunits !== undefined &&
              intent.amount_subunits !== null &&
              Number(event.data.amount_subunits) !== Number(intent.amount_subunits)
            ) {
              throw new AppError(
                "Webhook payment amount does not match order amount",
                400,
                "PAYMENT_AMOUNT_MISMATCH"
              );
            }
            // Authorized payment MUST NOT mark order paid until captured!
            settlementResult = await PaymentRepository.markPaymentIntentProcessing(intent.id, {
              providerPaymentId,
              providerStatus: "authorized",
            });
          } else if (
            (event.type === "payment.captured" || event.type === "order.paid") &&
            intent
          ) {
            if (event.type === "order.paid" && event.data?.payment?.status === "authorized") {
              settlementResult = await PaymentRepository.markPaymentIntentProcessing(intent.id, {
                providerPaymentId,
                providerStatus: "authorized",
              });
            } else {
              settlementResult = await PaymentService.handlePaymentSuccess(intent.id, {
                expectedAmountSubunits: event.data?.amount_subunits,
                expectedCurrency: event.data?.currency,
                providerPaymentId,
                providerStatus: "captured",
                gatewayAdapter: webhookAdapter,
              });
            }
          } else if (event.type === "payment.failed" && intent) {
            settlementResult = await PaymentService.handlePaymentFailure(intent.id, {
              providerPaymentId,
              providerStatus: "failed",
            });
          } else if (event.type === "refund.created" && intent) {
            settlementResult = await PaymentRepository.recordRefundAndTransitionOrder({
              orderId: intent.order_id,
              paymentIntentId: intent.id,
              refundId: event.data?.refund_id || `rfnd_${intent.id}`,
              amount: intent.amount,
              currency: intent.currency,
              reason: "inventory_expired",
              status: "pending",
              provider: "razorpay",
              providerRefundId: event.data?.refund_id || null,
              providerStatus: "pending",
            });
          } else if (
            (event.type === "refund.processed" || event.type === "refund.failed") &&
            intent
          ) {
            settlementResult = await PaymentService.reconcileRefund({
              paymentIntentId: intent.id,
              refundId: event.data?.refund_id || null,
              providerStatus: event.type === "refund.processed" ? "processed" : "failed",
              targetStatus: event.type === "refund.processed" ? "succeeded" : "failed",
              gatewayAdapter: webhookAdapter,
            });
          }
        } else {
          // Existing Mock adapter event dispatch preserved 100%
          const paymentIntentId = event.data?.payment_intent_id || event.data?.id;
          if (event.type === "payment_intent.succeeded") {
            if (paymentIntentId) {
              settlementResult = await PaymentService.handlePaymentSuccess(paymentIntentId, {
                expectedAmount: event.data?.amount,
                expectedCurrency: event.data?.currency,
                gatewayAdapter: webhookAdapter,
              });
            }
          } else if (event.type === "payment_intent.payment_failed") {
            if (paymentIntentId) {
              settlementResult = await PaymentService.handlePaymentFailure(paymentIntentId);
            }
          } else if (event.type === "payment_intent.processing") {
            if (paymentIntentId) {
              settlementResult = await PaymentRepository.markPaymentIntentProcessing(paymentIntentId);
            }
          } else if (event.type === "refund.succeeded" || event.type === "refund.failed") {
            if (paymentIntentId) {
              settlementResult = await PaymentService.reconcileRefund({
                paymentIntentId,
                refundId: event.data?.refund_id || null,
                targetStatus: event.type === "refund.succeeded" ? "succeeded" : "failed",
                gatewayAdapter: webhookAdapter,
              });
            }
          }
        }

        await WebhookRepository.markEventProcessed(event.id);
      } catch (processingErr) {
        await WebhookRepository.markEventFailed(
          event.id,
          processingErr?.message || String(processingErr)
        ).catch(() => {});
        throw processingErr;
      }

      const responseStatus = settlementResult?.refunded
        ? "refund_initiated"
        : settlementResult?.refundPending
          ? "refund_pending"
          : "processed";

      recordWebhookMetric(event.type, responseStatus);

      return res.status(200).json({
        received: true,
        status: responseStatus,
        event_id: event.id,
        settlement: settlementResult,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/payments/orders/:orderId/sandbox-complete
   * Server-side sandbox payment settlement for local/test usage without exposing webhook secrets.
   */
  static async sandboxComplete(req, res, next) {
    try {
      if (process.env.NODE_ENV === "production") {
        throw new AppError(
          "Sandbox payment completion is disabled in production",
          403,
          "SANDBOX_DISABLED"
        );
      }

      const userId = req.user?.user_id || req.user?.id;
      const { orderId } = req.params;
      const { outcome = "succeeded" } = req.body ?? {};

      if (!["succeeded", "failed"].includes(outcome)) {
        throw new AppError(
          "Field 'outcome' must be 'succeeded' or 'failed'",
          400,
          "INVALID_SANDBOX_OUTCOME"
        );
      }

      // Verify caller owns the order before running mock settlement
      await OrderService.getOrder(orderId, userId);

      const intent = await PaymentRepository.getPaymentIntentByOrderId(orderId);
      if (!intent) {
        throw new AppError(
          "No payment intent found for this order. Initiate payment first.",
          404,
          "PAYMENT_INTENT_NOT_FOUND"
        );
      }

      const eventType =
        outcome === "succeeded"
          ? "payment_intent.succeeded"
          : "payment_intent.payment_failed";
      const eventId = `evt_sandbox_${Date.now()}_${intent.id}`;

      await WebhookRepository.claimEventForProcessing({
        eventId,
        provider: "mock",
        eventType,
        payload: {
          id: eventId,
          type: eventType,
          data: {
            payment_intent_id: intent.id,
            amount: intent.amount,
            currency: intent.currency,
          },
        },
      });

      let settlement;
      try {
        settlement =
          outcome === "succeeded"
            ? await PaymentService.handlePaymentSuccess(intent.id, {
                expectedAmount: intent.amount,
                expectedCurrency: intent.currency,
              })
            : await PaymentService.handlePaymentFailure(intent.id);
        await WebhookRepository.markEventProcessed(eventId);
      } catch (sandboxErr) {
        await WebhookRepository.markEventFailed(eventId, sandboxErr?.message || String(sandboxErr)).catch(
          () => {}
        );
        throw sandboxErr;
      }

      const responseStatus = settlement?.refunded ? "refund_initiated" : "processed";
      recordWebhookMetric(eventType, responseStatus);

      const updatedOrder = await OrderService.getOrder(orderId, userId);

      return res.status(200).json({
        success: true,
        data: {
          outcome,
          settlement_status: responseStatus,
          settlement,
          order: updatedOrder,
        },
      });
    } catch (err) {
      next(err);
    }
  }
}
