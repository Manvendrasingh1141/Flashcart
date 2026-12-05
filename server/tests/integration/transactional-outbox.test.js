import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { PaymentService } from "../../src/services/payment.service.js";
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Transactional Outbox Pattern (Integration Tests)", async (t) => {
  let testUserId;
  let testProductId;
  let testSaleId;
  let testItemId;
  const createdAggregateIds = [];

  t.before(async () => {
    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Outbox Shopper', 'outbox_user_${Date.now()}@flashcart.com', 'dummy_hash', 'active')
      RETURNING id;
    `);
    testUserId = userRes.rows[0].id;

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('Outbox Test Watch', 'Watch Desc', 499.00, 'SKU-OUTBOX-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Outbox Flash Sale',
        'Testing outbox events',
        CURRENT_TIMESTAMP - INTERVAL '5 minutes',
        CURRENT_TIMESTAMP + INTERVAL '1 hour',
        'active'
      )
      RETURNING id;
    `);
    testSaleId = saleRes.rows[0].id;

    const itemRes = await pool.query(`
      INSERT INTO flash_sale_items (
        flash_sale_id, product_id, flash_price, allocated_quantity, reserved_quantity, sold_quantity, max_per_user, status
      ) VALUES (
        $1, $2, 249.00, 10, 0, 0, 5, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
    await redisClient.del(stockKey, userClaimKey);

    if (createdAggregateIds.length > 0) {
      await pool.query(
        `DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[])`,
        [createdAggregateIds]
      );
    }

    if (testSaleId) {
      await pool.query(
        `DELETE FROM payment_refunds WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)`,
        [testUserId]
      );
      await pool.query(`DELETE FROM payment_intents WHERE user_id = $1`, [testUserId]);
      await pool.query(`DELETE FROM order_items WHERE flash_sale_item_id = $1`, [testItemId]);
      await pool.query(`DELETE FROM orders WHERE user_id = $1`, [testUserId]);
      await pool.query(`DELETE FROM inventory_reservations WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sale_items WHERE flash_sale_id = $1`, [testSaleId]);
      await pool.query(`DELETE FROM flash_sales WHERE id = $1`, [testSaleId]);
    }
    if (testProductId) {
      await pool.query(`DELETE FROM products WHERE id = $1`, [testProductId]);
    }
    if (testUserId) {
      await pool.query(`DELETE FROM users.users WHERE id = $1`, [testUserId]);
    }

    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should atomically record 'order.paid' event when payment succeeds", async () => {
    const resv = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: resv.reservation_id,
    });
    createdAggregateIds.push(order.id);

    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId: testUserId,
    });

    const settlement = await PaymentService.handlePaymentSuccess(intent.payment_intent_id);
    assert.strictEqual(settlement.settled, true);

    const events = await OutboxRepository.getEventsByAggregate("order", order.id);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event_type, "order.paid");
    assert.strictEqual(events[0].status, "pending");
    assert.strictEqual(events[0].payload.orderId, order.id);
    assert.strictEqual(events[0].payload.paymentIntentId, intent.payment_intent_id);
    assert.strictEqual(events[0].payload.totalAmount, "249.00");
  });

  await t.test("should atomically record 'order.cancelled' event when order is cancelled", async () => {
    const resv = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: resv.reservation_id,
    });
    createdAggregateIds.push(order.id);

    await OrderService.cancelOrder({ orderId: order.id, userId: testUserId });

    const events = await OutboxRepository.getEventsByAggregate("order", order.id);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event_type, "order.cancelled");
    assert.strictEqual(events[0].status, "pending");
    assert.strictEqual(events[0].payload.orderId, order.id);
  });

  await t.test("should atomically record 'payment.refunded' event on late-payment refund", async () => {
    const resv = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const order = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: resv.reservation_id,
    });
    const intent = await PaymentService.createPaymentIntentForOrder({
      orderId: order.id,
      userId: testUserId,
    });
    createdAggregateIds.push(intent.payment_intent_id);

    await processReservationExpiryJob({
      data: {
        reservationId: resv.reservation_id,
        flashSaleItemId: testItemId,
        userId: testUserId,
        quantity: 1,
      },
    });

    const result = await PaymentService.handlePaymentSuccess(intent.payment_intent_id);
    assert.strictEqual(result.refunded, true);

    const events = await OutboxRepository.getEventsByAggregate("payment", intent.payment_intent_id);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].event_type, "payment.refunded");
    assert.strictEqual(events[0].status, "pending");
    assert.strictEqual(events[0].payload.orderId, order.id);
    assert.strictEqual(events[0].payload.reason, "inventory_expired");
  });

  await t.test("should rollback outbox event when parent transaction rolls back", async () => {
    const rollbackAggregateId = `rollback_${crypto.randomUUID()}`;
    createdAggregateIds.push(rollbackAggregateId);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const first = await OutboxRepository.enqueueEvent(
        {
          aggregateType: "order",
          aggregateId: rollbackAggregateId,
          eventType: "order.paid",
          payload: { test: true },
        },
        client
      );
      assert.strictEqual(first.enqueued, true);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const eventsAfterRollback = await OutboxRepository.getEventsByAggregate("order", rollbackAggregateId);
    assert.strictEqual(eventsAfterRollback.length, 0);
  });

  await t.test("should deduplicate identical (aggregate_type, aggregate_id, event_type) emissions", async () => {
    const dedupId = `dedup_${crypto.randomUUID()}`;
    createdAggregateIds.push(dedupId);

    const first = await OutboxRepository.enqueueEvent({
      aggregateType: "order",
      aggregateId: dedupId,
      eventType: "order.paid",
      payload: { attempt: 1 },
    });
    const second = await OutboxRepository.enqueueEvent({
      aggregateType: "order",
      aggregateId: dedupId,
      eventType: "order.paid",
      payload: { attempt: 2 },
    });

    assert.strictEqual(first.enqueued, true);
    assert.strictEqual(second.enqueued, false);

    const events = await OutboxRepository.getEventsByAggregate("order", dedupId);
    assert.strictEqual(events.length, 1);
  });
});
