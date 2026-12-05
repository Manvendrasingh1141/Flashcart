import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { OutboxRepository } from "../../src/repositories/outbox.repository.js";
import { OutboxPublisherWorker } from "../../src/workers/outbox-publisher.worker.js";
import {
  getDomainEventJob,
  removeDomainEventJob,
  closeDomainEventsQueue,
} from "../../src/queues/domain-events.queue.js";

test("Outbox Event Publisher Worker (Integration Tests)", async (t) => {
  const createdAggregateIds = [];
  const createdEventIds = [];

  t.after(async () => {
    for (const evtId of createdEventIds) {
      await removeDomainEventJob(evtId).catch(() => {});
    }
    if (createdAggregateIds.length > 0) {
      await pool.query(
        `DELETE FROM outbox_events WHERE aggregate_id = ANY($1::varchar[])`,
        [createdAggregateIds]
      );
    }
    await closeDomainEventsQueue();
    await redisClient.quit();
    await pool.end();
  });

  await t.test("should relay pending outbox events to BullMQ and mark them published", async () => {
    const aggId = `order_pub_${crypto.randomUUID()}`;
    createdAggregateIds.push(aggId);

    const { event } = await OutboxRepository.enqueueEvent({
      aggregateType: "order",
      aggregateId: aggId,
      eventType: "order.paid",
      payload: {
        orderId: aggId,
        totalAmount: "499.00",
        currency: "INR",
      },
    });
    createdEventIds.push(event.id);

    const worker = new OutboxPublisherWorker({ batchSize: 10 });
    const summary = await worker.runRelayBatch({ aggregateIds: [aggId] });

    assert.strictEqual(summary.claimedCount, 1);
    assert.strictEqual(summary.publishedCount, 1);
    assert.strictEqual(summary.retriedCount, 0);
    assert.strictEqual(summary.failedCount, 0);

    // Verify PostgreSQL row updated to 'published'
    const dbEvent = await OutboxRepository.getEventById(event.id);
    assert.strictEqual(dbEvent.status, "published");
    assert.ok(dbEvent.published_at);
    assert.strictEqual(dbEvent.last_error, null);

    // Verify BullMQ job exists with deterministic jobId
    const job = await getDomainEventJob(event.id);
    assert.ok(job, "BullMQ domain-events job should exist");
    assert.strictEqual(job.id, `outbox-${event.id}`);
    assert.strictEqual(job.name, "order.paid");
    assert.strictEqual(job.data.aggregateId, aggId);
  });

  await t.test("should prevent duplicate claims across concurrent workers (FOR UPDATE SKIP LOCKED)", async () => {
    const aggIds = [];
    for (let i = 0; i < 4; i++) {
      const aggId = `order_conc_${i}_${crypto.randomUUID()}`;
      aggIds.push(aggId);
      createdAggregateIds.push(aggId);

      const { event } = await OutboxRepository.enqueueEvent({
        aggregateType: "order",
        aggregateId: aggId,
        eventType: "order.cancelled",
        payload: { orderId: aggId, seq: i },
      });
      createdEventIds.push(event.id);
    }

    // Two workers claim batchSize=2 simultaneously
    const [batchA, batchB] = await Promise.all([
      OutboxRepository.claimPendingEvents({ batchSize: 2, aggregateIds: aggIds }),
      OutboxRepository.claimPendingEvents({ batchSize: 2, aggregateIds: aggIds }),
    ]);

    const idsA = batchA.map((e) => e.id);
    const idsB = batchB.map((e) => e.id);
    const combined = new Set([...idsA, ...idsB]);

    assert.strictEqual(idsA.length + idsB.length, 4, "All 4 events should be claimed across workers");
    assert.strictEqual(combined.size, 4, "Zero overlapping/duplicate event claims allowed");
  });

  await t.test("should apply retry backoff on transient publish error and mark failed when retries exhausted", async () => {
    const aggId = `order_retry_${crypto.randomUUID()}`;
    createdAggregateIds.push(aggId);

    const { event } = await OutboxRepository.enqueueEvent({
      aggregateType: "order",
      aggregateId: aggId,
      eventType: "order.paid",
      payload: { orderId: aggId },
    });
    createdEventIds.push(event.id);

    const failingWorker = new OutboxPublisherWorker({
      maxRetries: 2,
      baseBackoffSeconds: 5,
      publisherFn: async () => {
        throw new Error("Redis connection reset");
      },
    });

    // Attempt 1 -> retry_count = 1, status = 'pending', future available_at
    const attempt1 = await failingWorker.runRelayBatch({ aggregateIds: [aggId] });
    assert.strictEqual(attempt1.retriedCount, 1);
    assert.strictEqual(attempt1.failedCount, 0);

    const afterAttempt1 = await OutboxRepository.getEventById(event.id);
    assert.strictEqual(afterAttempt1.status, "pending");
    assert.strictEqual(afterAttempt1.retry_count, 1);
    assert.match(afterAttempt1.last_error, /Redis connection reset/);
    assert.ok(new Date(afterAttempt1.available_at) > new Date(afterAttempt1.created_at));

    // Make available immediately for Attempt 2
    await pool.query(
      `UPDATE outbox_events SET available_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1`,
      [event.id]
    );

    // Attempt 2 (retry_count reaches maxRetries=2) -> status = 'failed'
    const attempt2 = await failingWorker.runRelayBatch({ aggregateIds: [aggId] });
    assert.strictEqual(attempt2.retriedCount, 0);
    assert.strictEqual(attempt2.failedCount, 1);

    const afterAttempt2 = await OutboxRepository.getEventById(event.id);
    assert.strictEqual(afterAttempt2.status, "failed");
    assert.strictEqual(afterAttempt2.retry_count, 2);
  });

  await t.test("should recover orphaned 'processing' events after crash timeout and publish them", async () => {
    const aggId = `order_stale_${crypto.randomUUID()}`;
    createdAggregateIds.push(aggId);

    const { event } = await OutboxRepository.enqueueEvent({
      aggregateType: "payment",
      aggregateId: aggId,
      eventType: "payment.refunded",
      payload: { orderId: aggId, amount: "199.00" },
    });
    createdEventIds.push(event.id);

    // Simulate crashed worker leaving row stuck in 'processing' 2 minutes ago
    await pool.query(
      `
      UPDATE outbox_events
      SET status = 'processing',
          updated_at = CURRENT_TIMESTAMP - INTERVAL '120 seconds'
      WHERE id = $1
      `,
      [event.id]
    );

    const worker = new OutboxPublisherWorker({ staleSeconds: 60 });
    const summary = await worker.runRelayBatch({ aggregateIds: [aggId] });

    assert.ok(summary.recoveredCount >= 1);
    assert.strictEqual(summary.publishedCount, 1);

    const dbEvent = await OutboxRepository.getEventById(event.id);
    assert.strictEqual(dbEvent.status, "published");
  });
});
