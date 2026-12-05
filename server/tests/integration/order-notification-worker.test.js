import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { InventoryReservationService } from "../../src/services/inventory-reservation.service.js";
import { OrderService } from "../../src/services/order.service.js";
import { PaymentService } from "../../src/services/payment.service.js";
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { OutboxPublisherWorker } from "../../src/workers/outbox-publisher.worker.js";
import { processDomainNotificationJob } from "../../src/workers/order-notification.worker.js";
import { buildOrderLifecycleEmailContent } from "../../src/services/mailer.js";
import { processReservationExpiryJob } from "../../src/workers/inventory-release.worker.js";
import { getDomainEventJob, removeDomainEventJob, closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";

test("Order Confirmation & Email Notification Worker (Integration Tests)", async (t) => {
  let testUserId;
  let testUserEmail;
  let testProductId;
  let testSaleId;
  let testItemId;
  const createdAggregateIds = [];
  const createdOutboxEventIds = [];

  t.before(async () => {
    testUserEmail = `notif_shopper_${Date.now()}@flashcart.com`;
    const userRes = await pool.query(`
      INSERT INTO users.users (full_name, email, password_hash, account_status)
      VALUES ('Alice <Flash> Shopper', $1, 'dummy_hash', 'active')
      RETURNING id;
    `, [testUserEmail]);
    testUserId = userRes.rows[0].id;

    const prodRes = await pool.query(`
      INSERT INTO products (name, description, price, sku, status)
      VALUES ('FlashCart Pro Audio', 'Studio Headphones', 799.00, 'SKU-NOTIF-${Date.now()}', 'active')
      RETURNING id;
    `);
    testProductId = prodRes.rows[0].id;

    const saleRes = await pool.query(`
      INSERT INTO flash_sales (title, description, start_time, end_time, status)
      VALUES (
        'Notification Flash Sale',
        'Testing order notification worker',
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
        $1, $2, 349.00, 10, 0, 0, 5, 'active'
      )
      RETURNING id;
    `, [testSaleId, testProductId]);
    testItemId = itemRes.rows[0].id;

    await InventoryReservationService.warmStock(testItemId, 10);
  });

  t.after(async () => {
    const stockKey = InventoryReservationService.getStockKey(testItemId);
    const userClaimKey = InventoryReservationService.getUserClaimKey(testItemId, testUserId);
    const notifKeys = createdOutboxEventIds.map((id) => `flashcart:notif:sent:${id}`);
    await redisClient.del(stockKey, userClaimKey, ...notifKeys);

    for (const evtId of createdOutboxEventIds) {
      await removeDomainEventJob(evtId).catch(() => {});
    }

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

    await closeDomainEventsQueue();
    await closeReservationExpiryQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should process order.paid from outbox -> BullMQ -> escaped HTML confirmation email", async () => {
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
    await PaymentService.handlePaymentSuccess(intent.payment_intent_id);

    const outboxEvents = await OutboxRepository.getEventsByAggregate("order", order.id);
    assert.strictEqual(outboxEvents.length, 1);
    const outboxEvent = outboxEvents[0];
    createdOutboxEventIds.push(outboxEvent.id);

    // Relay via OutboxPublisherWorker into BullMQ domain-events queue
    const publisher = new OutboxPublisherWorker();
    const relaySummary = await publisher.runRelayBatch({ aggregateIds: [order.id] });
    assert.strictEqual(relaySummary.publishedCount, 1);

    const job = await getDomainEventJob(outboxEvent.id);
    assert.ok(job);

    const sentEmails = [];
    const mockSender = async (emailArgs) => {
      const rendered = buildOrderLifecycleEmailContent(emailArgs);
      sentEmails.push({ ...emailArgs, ...rendered });
      return { messageId: "msg_mock_paid_1" };
    };

    const result = await processDomainNotificationJob(job, { sendEmailFn: mockSender });
    assert.strictEqual(result.status, "SENT");
    assert.strictEqual(result.to, testUserEmail);
    assert.strictEqual(sentEmails.length, 1);

    const sent = sentEmails[0];
    assert.match(sent.subject, /Order Confirmed/);
    assert.match(sent.html, /Alice &lt;Flash&gt; Shopper/);
    assert.match(sent.html, /FlashCart Pro Audio/);
    assert.match(sent.html, /349\.00 INR/);

    // Verify idempotent retry skips duplicate delivery
    const retryResult = await processDomainNotificationJob(job, { sendEmailFn: mockSender });
    assert.strictEqual(retryResult.status, "SKIPPED");
    assert.strictEqual(retryResult.reason, "ALREADY_SENT");
    assert.strictEqual(sentEmails.length, 1, "Must not send duplicate email on job retry");
  });

  await t.test("should render and send order.cancelled and payment.refunded notifications", async () => {
    // 1. Cancellation flow
    const resvCancel = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const orderCancel = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: resvCancel.reservation_id,
    });
    createdAggregateIds.push(orderCancel.id);
    await OrderService.cancelOrder({ orderId: orderCancel.id, userId: testUserId });

    const cancelEvents = await OutboxRepository.getEventsByAggregate("order", orderCancel.id);
    const cancelEvt = cancelEvents[0];
    createdOutboxEventIds.push(cancelEvt.id);

    const delivered = [];
    const captureSender = async (args) => {
      const content = buildOrderLifecycleEmailContent(args);
      delivered.push({ eventType: args.eventType, ...content });
      return { messageId: `msg_${args.eventType}` };
    };

    const cancelRes = await processDomainNotificationJob(
      {
        id: `outbox-${cancelEvt.id}`,
        name: cancelEvt.event_type,
        data: {
          outboxEventId: cancelEvt.id,
          aggregateId: cancelEvt.aggregate_id,
          eventType: cancelEvt.event_type,
          payload: cancelEvt.payload,
        },
      },
      { sendEmailFn: captureSender }
    );
    assert.strictEqual(cancelRes.status, "SENT");

    // 2. Late refund flow
    const resvRefund = await InventoryReservationService.reserve({
      userId: testUserId,
      flashSaleItemId: testItemId,
      quantity: 1,
    });
    const orderRefund = await OrderService.createOrderFromReservation({
      userId: testUserId,
      reservationId: resvRefund.reservation_id,
    });
    const intentRefund = await PaymentService.createPaymentIntentForOrder({
      orderId: orderRefund.id,
      userId: testUserId,
    });
    createdAggregateIds.push(intentRefund.payment_intent_id);

    await processReservationExpiryJob({
      data: {
        reservationId: resvRefund.reservation_id,
        flashSaleItemId: testItemId,
        userId: testUserId,
        quantity: 1,
      },
    });
    await PaymentService.handlePaymentSuccess(intentRefund.payment_intent_id);

    const refundEvents = await OutboxRepository.getEventsByAggregate("payment", intentRefund.payment_intent_id);
    const refundEvt = refundEvents[0];
    createdOutboxEventIds.push(refundEvt.id);

    const refundRes = await processDomainNotificationJob(
      {
        id: `outbox-${refundEvt.id}`,
        name: refundEvt.event_type,
        data: {
          outboxEventId: refundEvt.id,
          aggregateId: refundEvt.aggregate_id,
          eventType: refundEvt.event_type,
          payload: refundEvt.payload,
        },
      },
      { sendEmailFn: captureSender }
    );
    assert.strictEqual(refundRes.status, "SENT");

    assert.strictEqual(delivered.length, 2);
    assert.match(delivered[0].subject, /Order Cancelled/);
    assert.match(delivered[1].subject, /Refund Initiated/);
    assert.match(delivered[1].text, /ref_mock_/);
  });

  await t.test("should not mark notification sent when SMTP throws error so retry succeeds", async () => {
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

    const evt = (await OutboxRepository.getEventsByAggregate("order", order.id))[0];
    createdOutboxEventIds.push(evt.id);

    const fakeJob = {
      id: `outbox-${evt.id}`,
      name: evt.event_type,
      data: {
        outboxEventId: evt.id,
        aggregateId: evt.aggregate_id,
        eventType: evt.event_type,
        payload: evt.payload,
      },
    };

    // First attempt fails
    await assert.rejects(
      () =>
        processDomainNotificationJob(fakeJob, {
          sendEmailFn: async () => {
            throw new Error("Transient SMTP timeout");
          },
        }),
      /Transient SMTP timeout/
    );

    // Retry succeeds cleanly
    const retry = await processDomainNotificationJob(fakeJob, {
      sendEmailFn: async () => ({ messageId: "msg_retry_ok" }),
    });
    assert.strictEqual(retry.status, "SENT");
    assert.strictEqual(retry.messageId, "msg_retry_ok");
  });
});
