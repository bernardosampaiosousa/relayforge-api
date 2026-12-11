import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { PgStore } from "../../src/pg-store.js";
import { MAX_ATTEMPTS } from "../../src/retry.js";

let pool: Pool;
let store: PgStore;

describe("webhook persistence with PostgreSQL", () => {
  beforeAll(async () => {
    const rawUrl = process.env.TEST_DATABASE_URL;
    if (!rawUrl) throw new Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database");
    if (!new URL(rawUrl).pathname.slice(1).endsWith("_test")) {
      throw new Error("Integration tests only run against a database ending in _test");
    }

    pool = new Pool({ connectionString: rawUrl });
    const schema = await readFile(new URL("../../sql/001_init.sql", import.meta.url), "utf8");
    await pool.query(schema);
    store = new PgStore(pool);
  }, 30_000);

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE deliveries, events, endpoints, users CASCADE");
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function queueOneEvent() {
    const user = await store.createUser("test@example.com", "not-used-by-this-test");
    await store.createEndpoint(user.id, {
      url: "https://receiver.example.com/hooks",
      eventTypes: ["order.created"]
    }, "whsec_integration-test-only");
    const event = {
      type: "order.created",
      idempotencyKey: "order-10001",
      payload: { orderId: "10001" }
    };
    const queued = await store.enqueueEvent(user.id, event);
    return { user, event, queued };
  }

  it("does not enqueue a duplicate event", async () => {
    const { user, event, queued } = await queueOneEvent();

    const repeated = await store.enqueueEvent(user.id, event);
    expect(repeated).toMatchObject({
      eventId: queued.eventId,
      deliveriesQueued: 0,
      duplicate: true
    });

    await expect(store.enqueueEvent(user.id, {
      ...event,
      payload: { orderId: "something-else" }
    })).rejects.toMatchObject({ statusCode: 409 });

    const result = await pool.query("SELECT COUNT(*)::int AS count FROM deliveries");
    expect(result.rows[0].count).toBe(1);
  });

  it("allows only one worker to claim a pending delivery", async () => {
    await queueOneEvent();

    const [first, second] = await Promise.all([
      store.claimDueDeliveries(1),
      store.claimDueDeliveries(1)
    ]);
    const claimed = [...first, ...second];
    expect(claimed).toHaveLength(1);
    expect(claimed[0].attempts).toBe(1);

    await store.markDelivered(claimed[0].id, 200, claimed[0].attempts);
    const result = await pool.query("SELECT status, attempts FROM deliveries");
    expect(result.rows[0]).toMatchObject({ status: "delivered", attempts: 1 });
  });

  it("reclaims a stuck delivery after a worker stops", async () => {
    await queueOneEvent();
    const first = (await store.claimDueDeliveries(1))[0];
    await pool.query(
      "UPDATE deliveries SET updated_at = now() - INTERVAL '4 minutes' WHERE id = $1",
      [first.id]
    );

    const reclaimed = await store.claimDueDeliveries(1);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({ id: first.id, attempts: 2 });
  });

  it("fails expired final attempts without claiming them again", async () => {
    await queueOneEvent();
    const first = (await store.claimDueDeliveries(1))[0]!;
    await pool.query(
      "UPDATE deliveries SET attempts = $2, updated_at = now() - INTERVAL '4 minutes' WHERE id = $1",
      [first.id, MAX_ATTEMPTS]
    );

    const [a, b] = await Promise.all([store.claimDueDeliveries(1), store.claimDueDeliveries(1)]);
    expect([...a, ...b]).toHaveLength(0);
    await store.markDelivered(first.id, 200, MAX_ATTEMPTS);
    const result = await pool.query("SELECT status, attempts FROM deliveries WHERE id = $1", [first.id]);
    expect(result.rows[0]).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
  });

  it("replays a failed delivery once without reusing an old attempt", async () => {
    const { user, event } = await queueOneEvent();
    const other = await store.createUser("other@example.com", "test-only");
    const endpoint = (await store.listEndpoints(user.id))[0]!;
    const first = (await store.claimDueDeliveries(1))[0]!;
    await store.markFailed(first.id, 400, "test failure", first.attempts);
    await expect(store.replayDelivery(other.id, first.id, 1)).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.setEndpointEnabled(other.id, endpoint.id, false)).rejects.toMatchObject({ statusCode: 404 });
    await store.setEndpointEnabled(user.id, endpoint.id, false);
    expect((await store.enqueueEvent(user.id, { ...event, idempotencyKey: "disabled-event" })).deliveriesQueued).toBe(0);
    await expect(store.replayDelivery(user.id, first.id, 1)).rejects.toMatchObject({ statusCode: 409 });
    await store.setEndpointEnabled(user.id, endpoint.id, true);
    const results = await Promise.allSettled([
      store.replayDelivery(user.id, first.id, 1), store.replayDelivery(user.id, first.id, 1)
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const next = (await store.claimDueDeliveries(1))[0]!;
    expect(next).toMatchObject({ id: first.id, attempts: 2, attemptLimit: 2 });
    await store.markDelivered(first.id, 200, first.attempts);
    expect((await store.listDeliveries(user.id))[0]?.status).toBe("processing");
    await store.markDelivered(next.id, 204, next.attempts);
    expect((await store.listDeliveries(user.id))[0]?.status).toBe("delivered");
    await expect(store.replayDelivery(user.id, first.id, 2)).rejects.toMatchObject({ statusCode: 409 });
    await store.enqueueEvent(user.id, { ...event, idempotencyKey: "second-event" });
    const page1 = await store.listDeliveries(user.id, 1, 1);
    const page2 = await store.listDeliveries(user.id, 2, 1);
    expect(page1).toHaveLength(1);
    expect(page2).toHaveLength(1);
    expect(page1[0]?.id).not.toBe(page2[0]?.id);
    expect(await store.listDeliveries(other.id)).toEqual([]);
  });

  it("ignores status updates from a worker whose claim expired", async () => {
    await queueOneEvent();
    const oldClaim = (await store.claimDueDeliveries(1))[0]!;
    await pool.query(
      "UPDATE deliveries SET updated_at = now() - INTERVAL '4 minutes' WHERE id = $1",
      [oldClaim.id]
    );
    const newClaim = (await store.claimDueDeliveries(1))[0]!;

    await store.markDelivered(oldClaim.id, 200, oldClaim.attempts);
    await store.markFailed(oldClaim.id, 500, "stale worker", oldClaim.attempts);
    await store.markRetrying(oldClaim.id, null, "stale worker", new Date(), oldClaim.attempts);
    const before = await pool.query("SELECT status, attempts FROM deliveries WHERE id = $1", [oldClaim.id]);
    expect(before.rows[0]).toMatchObject({ status: "processing", attempts: 2 });

    await store.markDelivered(newClaim.id, 204, newClaim.attempts);
    const after = await pool.query("SELECT status, response_code FROM deliveries WHERE id = $1", [oldClaim.id]);
    expect(after.rows[0]).toMatchObject({ status: "delivered", response_code: 204 });
  });
});
