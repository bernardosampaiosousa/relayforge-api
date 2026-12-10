import { signWebhook } from "./security.js";
import { sendWebhook, UnsafeDestinationError } from "./network.js";
import { MAX_ATTEMPTS, retryAtFrom } from "./retry.js";
import type { ClaimedDelivery, Repository } from "./types.js";

// Separates the HTTP call from delivery logic so tests can use a fake receiver.
export interface DeliveryTransport {
  deliver(destination: string, payload: string, headers: Record<string, string>): Promise<number>;
}

export const httpsTransport: DeliveryTransport = { deliver: sendWebhook };

function canRetry(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export async function processDelivery(
  repository: Repository,
  delivery: ClaimedDelivery,
  transport: DeliveryTransport,
  now: Date = new Date()
): Promise<void> {
  const body = JSON.stringify({ id: delivery.eventId, type: delivery.eventType, data: delivery.payload });
  let status: number | null = null;
  let reason = "";
  let permanentFailure = false;

  try {
    status = await transport.deliver(delivery.url, body, {
      "x-relayforge-event-id": delivery.eventId,
      "x-relayforge-attempt": String(delivery.attempts),
      "x-relayforge-signature": signWebhook(body, delivery.signingSecret)
    });
  } catch (error: unknown) {
    reason = error instanceof Error ? error.message : "Delivery failed";
    permanentFailure = error instanceof UnsafeDestinationError;
  }

  // Persistence errors are not receiver errors. Leave the claim for lease recovery.
  if (status !== null) {
    if (status >= 200 && status < 300) {
      await repository.markDelivered(delivery.id, status, delivery.attempts);
      return;
    }
    reason = `Destination returned HTTP ${status}`;
    permanentFailure = !canRetry(status);
  }

  if (permanentFailure || delivery.attempts >= MAX_ATTEMPTS) {
    await repository.markFailed(delivery.id, status, reason, delivery.attempts);
  } else {
    await repository.markRetrying(delivery.id, status, reason, retryAtFrom(delivery.attempts, now), delivery.attempts);
  }
}

const MAX_CONCURRENT_DELIVERIES = 4;

// Claim only as many deliveries as can start immediately.
export async function processBatch(
  repository: Repository,
  transport: DeliveryTransport = httpsTransport,
  limit = MAX_CONCURRENT_DELIVERIES
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Delivery limit must be a positive integer");
  }
  const deliveries = await repository.claimDueDeliveries(Math.min(limit, MAX_CONCURRENT_DELIVERIES));
  // Drain the entire batch before polling again or closing the pool.
  const results = await Promise.allSettled(
    deliveries.map(delivery => processDelivery(repository, delivery, transport))
  );
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length > 0) {
    throw new Error(`Could not persist or process ${failures.length} of ${deliveries.length} deliveries; lease recovery will handle unfinished claims`);
  }
  return deliveries.length;
}
