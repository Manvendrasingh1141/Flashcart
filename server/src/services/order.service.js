import crypto from "crypto";
import { AppError } from "../utils/app-error.js";
import { OrderRepository } from "../repositories/order.repository.js";
import { InventoryReservationService } from "./inventory-reservation.service.js";
import { cancelReservationExpiryJob } from "../queues/reservation-expiry.queue.js";
import { recordOrderTransitionMetric } from "./metrics.service.js";
import { withTransaction } from "../utils/db-transaction.js";

export class OrderService {
  /**
   * Create an order linked to a valid, pending reservation
   * Follows canonical lock order: inventory_reservations -> orders.
   */
  static async createOrderFromReservation({
    userId,
    reservationId,
    orderId = crypto.randomUUID(),
  }) {
    if (!userId) {
      throw new AppError("User ID is required", 400, "USER_ID_REQUIRED");
    }
    if (!reservationId) {
      throw new AppError("Reservation ID is required", 400, "RESERVATION_ID_REQUIRED");
    }

    try {
      const order = await withTransaction(async (client) => {
        // 1. Lock reservation first to prevent racing expiry before order creation
        const resv = await OrderRepository.lockReservationWithDetails(reservationId, client);
        if (!resv) {
          throw new AppError("Reservation not found", 404, "RESERVATION_NOT_FOUND");
        }

        // 2. Authorization check: Reservation must belong to the caller
        if (resv.user_id !== userId) {
          throw new AppError(
            "You are not authorized to create an order for this reservation",
            403,
            "UNAUTHORIZED_RESERVATION"
          );
        }

        // 3. Status validation: Reservation must be pending
        if (resv.reservation_status !== "pending") {
          throw new AppError(
            `Reservation is in '${resv.reservation_status}' state and cannot be converted to an order`,
            409,
            "INVALID_RESERVATION_STATUS"
          );
        }

        // 4. Temporal check against authoritative DB clock
        const dbNowMs = resv.db_now ? Date.parse(resv.db_now) : Date.now();
        if (Date.parse(resv.expires_at) <= dbNowMs) {
          throw new AppError(
            "Reservation has expired. Please reserve inventory again.",
            410,
            "RESERVATION_EXPIRED"
          );
        }

        // 5. Existing order check (canonical: orders checked AFTER inventory_reservations lock)
        const existingOrder = await OrderRepository.getOrderByReservationId(reservationId, client);
        if (existingOrder) {
          throw new AppError(
            "An order has already been created for this reservation",
            409,
            "ORDER_ALREADY_EXISTS"
          );
        }

        // 6. Calculate pricing snapshot & create order
        const unitPrice = parseFloat(resv.flash_price);
        const quantity = parseInt(resv.quantity, 10);
        const totalAmount = (unitPrice * quantity).toFixed(2);

        return await OrderRepository.createOrderWithItems(
          {
            orderId,
            userId,
            reservationId,
            totalAmount,
            currency: resv.currency || "INR",
            expiresAt: resv.expires_at,
            items: [
              {
                flashSaleItemId: resv.flash_sale_item_id,
                productId: resv.product_id,
                productName: resv.product_name,
                productSku: resv.product_sku,
                unitPrice: unitPrice.toFixed(2),
                quantity,
                totalPrice: totalAmount,
              },
            ],
          },
          client
        );
      });

      recordOrderTransitionMetric("created");
      return order;
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }

      // Unique reservation constraint breach
      if (err.code === "23505" && err.constraint === "uq_order_reservation") {
        throw new AppError(
          "An order has already been created for this reservation",
          409,
          "ORDER_ALREADY_EXISTS"
        );
      }

      throw new AppError(
        `Failed to create order: ${err.message}`,
        500,
        "ORDER_CREATION_FAILED"
      );
    }
  }

  /**
   * Fetch order by ID
   */
  static async getOrder(orderId, userId) {
    const order = await OrderRepository.getOrderById(orderId);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }
    if (userId && order.user_id !== userId) {
      throw new AppError("You do not have permission to view this order", 403, "UNAUTHORIZED_ORDER");
    }
    return order;
  }

  /**
   * Cancel order, cancel reservation, restore Redis stock, cancel expiry timer
   */
  static async cancelOrder({ orderId, userId }) {
    if (!orderId) {
      throw new AppError("Order ID is required", 400, "ORDER_ID_REQUIRED");
    }

    const result = await OrderRepository.cancelOrderAndReservation({ orderId, userId });

    if (!result.cancelled) {
      if (result.reason === "ORDER_NOT_FOUND") {
        throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
      }
      if (result.reason === "UNAUTHORIZED_ORDER") {
        throw new AppError("You do not have permission to cancel this order", 403, "UNAUTHORIZED_ORDER");
      }
      if (result.reason === "ORDER_NOT_CANCELLABLE") {
        throw new AppError(
          `Order is in '${result.currentStatus}' status and cannot be cancelled`,
          409,
          "ORDER_NOT_CANCELLABLE"
        );
      }
    }

    const { order, reservation } = result;
    recordOrderTransitionMetric("cancelled");

    // 1. Release Redis stock counter and clear user claim immediately
    if (reservation) {
      try {
        await InventoryReservationService.release({
          userId: order.user_id,
          flashSaleItemId: reservation.flash_sale_item_id,
          reservationId: reservation.id,
          quantity: reservation.quantity,
        });
      } catch (err) {
        console.error("[Redis Warning] Failed to release inventory on cancellation:", err);
      }

      // 2. Cancel BullMQ delayed expiry timer
      try {
        await cancelReservationExpiryJob(reservation.id);
      } catch (err) {
        console.error("[Queue Warning] Failed to cancel expiry timer on cancellation:", err);
      }
    }

    return order;
  }
}
