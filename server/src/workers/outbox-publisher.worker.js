import { OutboxRepository } from "../repositories/outbox.repository.js";
import { publishDomainEvent } from "../queues/domain-events.queue.js";
import { recordOutboxMetric } from "../services/metrics.service.js";

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_BACKOFF_SECONDS = 2;
const DEFAULT_STALE_SECONDS = 60;

/**
 * Outbox Event Publisher Worker
 * Polls pending rows in outbox_events using FOR UPDATE SKIP LOCKED
 * and relays them to BullMQ domain-events queue with retry/backoff safety.
 */
export class OutboxPublisherWorker {
  constructor({
    batchSize = DEFAULT_BATCH_SIZE,
    maxRetries = DEFAULT_MAX_RETRIES,
    baseBackoffSeconds = DEFAULT_BASE_BACKOFF_SECONDS,
    staleSeconds = DEFAULT_STALE_SECONDS,
    publisherFn = publishDomainEvent,
  } = {}) {
    this.batchSize = batchSize;
    this.maxRetries = maxRetries;
    this.baseBackoffSeconds = baseBackoffSeconds;
    this.staleSeconds = staleSeconds;
    this.publisherFn = publisherFn;
    this.timer = null;
    this.isRunning = false;
    this.inFlightTick = false;
    this.activeTickPromise = null;
  }

  /**
   * Execute a single outbox relay sweep (stale recovery + claim + publish)
   */
  async runRelayBatch({ aggregateIds = null } = {}) {
    // 1. Recover any orphaned 'processing' events from crashed workers
    const recovered = await OutboxRepository.recoverStaleProcessingEvents(this.staleSeconds);

    // 2. Claim next eligible batch with FOR UPDATE SKIP LOCKED
    const claimedEvents = await OutboxRepository.claimPendingEvents({
      batchSize: this.batchSize,
      aggregateIds,
    });

    let publishedCount = 0;
    let retriedCount = 0;
    let failedCount = 0;
    const results = [];

    for (const event of claimedEvents) {
      try {
        const publishResult = await this.publisherFn(event);
        await OutboxRepository.markPublished(event.id);
        publishedCount += 1;
        recordOutboxMetric("published");
        results.push({
          eventId: event.id,
          eventType: event.event_type,
          outcome: "published",
          jobId: publishResult?.jobId || null,
        });
      } catch (err) {
        const updated = await OutboxRepository.markRetryOrFailed({
          eventId: event.id,
          errorMessage: err?.message || String(err),
          maxRetries: this.maxRetries,
          baseBackoffSeconds: this.baseBackoffSeconds,
        });

        const outcome = updated?.status === "failed" ? "failed" : "retried";
        recordOutboxMetric(outcome);
        if (outcome === "failed") {
          failedCount += 1;
        } else {
          retriedCount += 1;
        }

        results.push({
          eventId: event.id,
          eventType: event.event_type,
          outcome,
          retryCount: updated?.retry_count ?? null,
          error: err?.message || String(err),
        });
      }
    }

    return {
      recoveredCount: recovered.length,
      claimedCount: claimedEvents.length,
      publishedCount,
      retriedCount,
      failedCount,
      results,
    };
  }

  /**
   * Start background polling relay loop
   */
  start(intervalMs = DEFAULT_POLL_INTERVAL_MS) {
    if (this.isRunning) return;
    this.isRunning = true;

    this.timer = setInterval(() => {
      if (this.inFlightTick) return;
      this.inFlightTick = true;
      this.activeTickPromise = this.runRelayBatch()
        .catch((err) => {
          console.error("[OutboxPublisherWorker] Relay tick error:", err.message);
        })
        .finally(() => {
          this.inFlightTick = false;
          this.activeTickPromise = null;
        });
    }, intervalMs);

    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Stop background polling loop cleanly and await any in-flight batch
   */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.isRunning = false;
    return this.activeTickPromise || Promise.resolve();
  }
}

export const defaultOutboxPublisher = new OutboxPublisherWorker();
export default defaultOutboxPublisher;
