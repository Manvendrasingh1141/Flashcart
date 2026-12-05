import { Queue } from "bullmq";
import { createBullMQProducerConnection } from "../configs/redis.js";

const QUEUE_NAME = "domain-events";

let producerConnection = null;
let queueInstance = null;

/**
 * Lazily initialize the domain-events BullMQ queue so unused imports never leak open sockets.
 */
export function getDomainEventsQueue() {
  if (!queueInstance) {
    producerConnection = createBullMQProducerConnection();
    queueInstance = new Queue(QUEUE_NAME, {
      connection: producerConnection,
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: "exponential",
          delay: 1000,
        },
        removeOnComplete: {
          age: 24 * 60 * 60,
          count: 10000,
        },
        removeOnFail: {
          age: 7 * 24 * 60 * 60,
          count: 5000,
        },
      },
    });
    queueInstance.on("error", (error) => {
      console.error("[DomainEventsQueue] Error:", error?.message || error);
    });
  }
  return queueInstance;
}

export const domainEventsQueue = new Proxy(
  {},
  {
    get(_target, prop) {
      const q = getDomainEventsQueue();
      const val = q[prop];
      return typeof val === "function" ? val.bind(q) : val;
    },
  }
);

/**
 * Publish an outbox event into BullMQ with deterministic idempotent jobId
 */
export async function publishDomainEvent(outboxEvent) {
  if (!outboxEvent || !outboxEvent.id || !outboxEvent.event_type) {
    throw new Error("Invalid outbox event: id and event_type are required");
  }

  const jobId = `outbox-${outboxEvent.id}`;

  const job = await getDomainEventsQueue().add(
    outboxEvent.event_type,
    {
      outboxEventId: outboxEvent.id,
      aggregateType: outboxEvent.aggregate_type,
      aggregateId: outboxEvent.aggregate_id,
      eventType: outboxEvent.event_type,
      payload: outboxEvent.payload,
      createdAt: outboxEvent.created_at,
    },
    {
      jobId,
    }
  );

  return {
    jobId: job.id,
    eventType: outboxEvent.event_type,
  };
}

/**
 * Fetch a domain event job from BullMQ by outbox event ID
 */
export async function getDomainEventJob(outboxEventId) {
  return await getDomainEventsQueue().getJob(`outbox-${outboxEventId}`);
}

/**
 * Remove a domain event job from BullMQ (useful for cleanup/tests)
 */
export async function removeDomainEventJob(outboxEventId) {
  const job = await getDomainEventJob(outboxEventId);
  if (job) {
    await job.remove();
    return true;
  }
  return false;
}

/**
 * Graceful shutdown for queue and underlying Redis producer connection
 */
export async function closeDomainEventsQueue() {
  if (queueInstance) {
    await queueInstance.close();
    queueInstance = null;
  }
  if (producerConnection && producerConnection.status !== "end") {
    await producerConnection.quit();
  }
  producerConnection = null;
}
