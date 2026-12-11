import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { HttpError } from "./errors.js";
import type {
  Account, ClaimedDelivery, DeliverySummary, NewEvent, NewWebhookEndpoint,
  QueuedEvent, Repository, WebhookEndpoint
} from "./types.js";

type DbEndpoint = {
  id: string; user_id: string; url: string; event_types: string[];
  enabled: boolean; created_at: Date;
};

function toEndpoint(row: DbEndpoint): WebhookEndpoint {
  return {
    id: row.id,
    userId: row.user_id,
    url: row.url,
    eventTypes: row.event_types,
    enabled: row.enabled,
    createdAt: row.created_at.toISOString()
  };
}

export class PgStore implements Repository {
  constructor(private readonly pool: Pool) {}

  // A real SQL ping, not an in-memory health flag.
  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  // Login needs the hash; the API response must not expose it.
  async findUserByEmail(email: string): Promise<Account | null> {
    const result = await this.pool.query<{id: string; email: string; password_hash: string}>(
      "SELECT id, email, password_hash FROM users WHERE email = $1", [email]
    );
    const row = result.rows[0];
    return row ? { id: row.id, email: row.email, passwordHash: row.password_hash } : null;
  }

  // Let the unique email constraint handle registration races.
  async createUser(email: string, passwordHash: string): Promise<Account> {
    const id = randomUUID();
    try {
      await this.pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)",
        [id, email, passwordHash]);
    } catch (error: unknown) {
      if (error && typeof error === "object" && "code" in error && error.code === "23505") {
        throw new HttpError(409, "Email is already registered");
      }
      throw error;
    }
    return { id, email, passwordHash };
  }

  async createEndpoint(userId: string, endpoint: NewWebhookEndpoint, secret: string): Promise<WebhookEndpoint> {
    const id = randomUUID();
    const result = await this.pool.query<DbEndpoint>(
      `INSERT INTO endpoints (id, user_id, url, event_types, signing_secret)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, url, event_types, enabled, created_at`,
      [id, userId, endpoint.url, endpoint.eventTypes, secret]
    );
    return toEndpoint(result.rows[0]!);
  }

  // Lists only the caller's destinations and leaves signing secrets out.
  async listEndpoints(userId: string): Promise<WebhookEndpoint[]> {
    const result = await this.pool.query<DbEndpoint>(
      `SELECT id, user_id, url, event_types, enabled, created_at
       FROM endpoints WHERE user_id = $1 ORDER BY created_at DESC`, [userId]
    );
    return result.rows.map(toEndpoint);
  }

  async setEndpointEnabled(userId: string, id: string, enabled: boolean): Promise<WebhookEndpoint> {
    const result = await this.pool.query<DbEndpoint>(
      `UPDATE endpoints SET enabled = $3 WHERE id = $2 AND user_id = $1
       RETURNING id, user_id, url, event_types, enabled, created_at`, [userId, id, enabled]
    );
    if (!result.rows[0]) throw new HttpError(404, "Endpoint not found");
    return toEndpoint(result.rows[0]);
  }

  // One transaction for the event and deliveries; duplicates return the original ID.
  async enqueueEvent(userId: string, event: NewEvent): Promise<QueuedEvent> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const id = randomUUID();
      const payload = JSON.stringify(event.payload);
      const inserted = await client.query<{id: string}>(
        `INSERT INTO events (id, user_id, event_type, payload, idempotency_key)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING id`,
        [id, userId, event.type, payload, event.idempotencyKey]
      );

      if (!inserted.rows[0]) {
        const old = await client.query<{id: string; matches: boolean}>(
          `SELECT id, (event_type = $3 AND payload = $4::jsonb) AS matches
           FROM events WHERE user_id = $1 AND idempotency_key = $2`,
          [userId, event.idempotencyKey, event.type, payload]
        );
        if (!old.rows[0]?.matches) throw new HttpError(409, "Idempotency key reused for different data");
        await client.query("COMMIT");
        return { eventId: old.rows[0].id, deliveriesQueued: 0, duplicate: true };
      }

      const endpoints = await client.query<{id: string}>(
        `SELECT id FROM endpoints WHERE user_id = $1 AND enabled = TRUE AND $2 = ANY(event_types)`,
        [userId, event.type]
      );
      for (const endpoint of endpoints.rows) {
        await client.query(
          "INSERT INTO deliveries (id, event_id, endpoint_id) VALUES ($1, $2, $3)",
          [randomUUID(), id, endpoint.id]
        );
      }
      await client.query("COMMIT");
      return { eventId: id, deliveriesQueued: endpoints.rowCount ?? endpoints.rows.length, duplicate: false };
    } catch (error: unknown) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  // Scope by user ID so tenants can't inspect each other's jobs.
  async listDeliveries(userId: string, page = 1, limit = 100): Promise<DeliverySummary[]> {
    const result = await this.pool.query<{
      id: string; event_id: string; event_type: string; url: string;
      status: DeliverySummary["status"]; attempts: number; response_code: number | null;
      last_error: string | null; updated_at: Date;
    }>(
      `SELECT d.id, d.event_id, ev.event_type, ep.url, d.status, d.attempts,
              d.response_code, d.last_error, d.updated_at
       FROM deliveries d
       JOIN events ev ON ev.id = d.event_id
       JOIN endpoints ep ON ep.id = d.endpoint_id
       WHERE ev.user_id = $1
       ORDER BY d.updated_at DESC, d.id DESC LIMIT $2 OFFSET $3`, [userId, limit, (page - 1) * limit]
    );
    return result.rows.map(row => ({
      id: row.id, eventId: row.event_id, eventType: row.event_type,
      endpointUrl: row.url, status: row.status, attempts: row.attempts,
      responseCode: row.response_code, lastError: row.last_error,
      updatedAt: row.updated_at.toISOString()
    }));
  }

  async replayDelivery(userId: string, id: string, expectedAttempt: number): Promise<void> {
    // Keep attempts monotonic: an expired worker must never match a replayed claim.
    // Grant exactly one additional attempt, with a lifetime cap of ten.
    const updated = await this.pool.query(
      `UPDATE deliveries d SET status = 'pending', attempt_limit = d.attempts + 1,
          next_attempt_at = now(), updated_at = now(), response_code = NULL, last_error = NULL
       FROM events ev, endpoints ep
       WHERE d.id = $2 AND d.event_id = ev.id AND d.endpoint_id = ep.id
         AND ev.user_id = $1 AND ep.user_id = $1 AND ep.enabled
         AND d.status = 'failed' AND d.attempts = $3 AND d.attempts < 10`,
      [userId, id, expectedAttempt]
    );
    if (updated.rowCount === 1) return;
    const owned = await this.pool.query(
      `SELECT 1 FROM deliveries d JOIN events ev ON ev.id = d.event_id
       WHERE d.id = $2 AND ev.user_id = $1`, [userId, id]
    );
    if (!owned.rowCount) throw new HttpError(404, "Delivery not found");
    throw new HttpError(409, "Delivery is not eligible for replay");
  }

  // SKIP LOCKED keeps workers from claiming the same job at the same time.
  async claimDueDeliveries(limit: number): Promise<ClaimedDelivery[]> {
    const result = await this.pool.query<{
      id: string; event_id: string; attempts: number; attempt_limit: number; event_type: string;
      payload: Record<string, unknown>; url: string; signing_secret: string;
    }>(
      `WITH exhausted AS (
         SELECT id FROM deliveries
         WHERE attempts >= attempt_limit AND (
           (status IN ('pending', 'retrying') AND next_attempt_at <= now())
           OR (status = 'processing' AND updated_at < now() - INTERVAL '3 minutes')
         )
         FOR UPDATE SKIP LOCKED LIMIT $1
       ), failed AS (
         UPDATE deliveries d SET status = 'failed',
           last_error = 'Attempt limit reached; delivery outcome may be unknown', updated_at = now()
         FROM exhausted e WHERE d.id = e.id
       ), picked AS (
         SELECT id FROM deliveries
         WHERE attempts < attempt_limit AND (
           (status IN ('pending', 'retrying') AND next_attempt_at <= now())
           OR (status = 'processing' AND updated_at < now() - INTERVAL '3 minutes')
         )
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED LIMIT $1
       ), updated AS (
         UPDATE deliveries d SET status = 'processing', attempts = attempts + 1, updated_at = now()
         FROM picked p WHERE d.id = p.id RETURNING d.*
       )
       SELECT d.id, d.event_id, d.attempts, d.attempt_limit, ev.event_type, ev.payload, ep.url, ep.signing_secret
       FROM updated d
       JOIN events ev ON ev.id = d.event_id
       JOIN endpoints ep ON ep.id = d.endpoint_id`, [limit]
    );
    return result.rows.map(row => ({
      id: row.id, eventId: row.event_id, attempts: row.attempts,
      eventType: row.event_type, payload: row.payload, url: row.url,
      signingSecret: row.signing_secret, attemptLimit: row.attempt_limit
    }));
  }

  // A timed-out claim can belong to a different worker now. Only the current
  // attempt is allowed to change its status, even if an older request finishes later.
  async markDelivered(id: string, responseCode: number, attempt: number): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'delivered', response_code = $2, last_error = NULL,
       updated_at = now() WHERE id = $1 AND status = 'processing' AND attempts = $3`,
      [id, responseCode, attempt]
    );
  }

  async markFailed(id: string, responseCode: number | null, reason: string, attempt: number): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'failed', response_code = $2, last_error = $3,
       updated_at = now() WHERE id = $1 AND status = 'processing' AND attempts = $4`,
      [id, responseCode, reason.slice(0, 500), attempt]
    );
  }

  async markRetrying(id: string, responseCode: number | null, reason: string, retryAt: Date, attempt: number): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'retrying', response_code = $2, last_error = $3,
       next_attempt_at = $4, updated_at = now()
       WHERE id = $1 AND status = 'processing' AND attempts = $5`,
      [id, responseCode, reason.slice(0, 500), retryAt, attempt]
    );
  }
}
