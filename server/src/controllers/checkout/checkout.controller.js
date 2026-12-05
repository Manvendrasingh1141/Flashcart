import { OrderService } from "../../services/order.service.js";
import { AppError } from "../../utils/app-error.js";

export class CheckoutController {
  /**
   * POST /api/v1/checkout
   * Create order from an active inventory reservation
   */
  static async checkout(req, res, next) {
    try {
      const userId = req.user?.user_id || req.user?.id;
      const { reservation_id } = req.body;

      if (!reservation_id) {
        throw new AppError("Field 'reservation_id' is required", 400, "RESERVATION_ID_REQUIRED");
      }

      const order = await OrderService.createOrderFromReservation({
        userId,
        reservationId: reservation_id,
      });

      return res.status(201).json({
        success: true,
        data: {
          order,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/checkout/:orderId
   * Retrieve order details
   */
  static async getOrder(req, res, next) {
    try {
      const userId = req.user?.user_id || req.user?.id;
      const { orderId } = req.params;

      const order = await OrderService.getOrder(orderId, userId);

      return res.status(200).json({
        success: true,
        data: {
          order,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/checkout/orders/:orderId/cancel
   * Cancel draft order and release inventory hold immediately
   */
  static async cancelOrder(req, res, next) {
    try {
      const userId = req.user?.user_id || req.user?.id;
      const { orderId } = req.params;

      const order = await OrderService.cancelOrder({ orderId, userId });

      return res.status(200).json({
        success: true,
        message: "Order cancelled successfully and inventory hold released",
        data: {
          order,
        },
      });
    } catch (err) {
      next(err);
    }
  }
}
