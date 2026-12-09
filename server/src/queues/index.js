import { closeEmailQueue } from "./email.queue.js";
import { closeReservationExpiryQueue } from "./reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "./domain-events.queue.js";

/**
 * Close every initialized BullMQ queue and quit its underlying Redis producer connection.
 * Safe and idempotent when queues were never initialized.
 */
export async function closeAllQueues() {
  await Promise.all([
    closeEmailQueue(),
    closeReservationExpiryQueue(),
    closeDomainEventsQueue(),
  ]);
}
