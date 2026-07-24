import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabase,
  migrateDatabase,
  seedDatabase,
  type AppDatabase,
} from "../../src/db";
import { handleCreateBookingRequest } from "../../src/server/create-booking";

function bookingRequest(body: unknown): Request {
  return new Request("http://localhost/api/bookings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postBooking(db: AppDatabase, body: unknown) {
  const response = await handleCreateBookingRequest(bookingRequest(body), db);
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

describe("POST /api/bookings — public tests", () => {
  let db: AppDatabase;

  beforeEach(async () => {
    db = createDatabase();
    await migrateDatabase(db);
    await seedDatabase(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("creates a valid booking", async () => {
    const response = await postBooking(db, {
      userId: 1,
      slotId: 10,
      idempotencyKey: "public-happy-path",
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      userId: 1,
      slotId: 10,
      status: "CONFIRMED",
    });
    expect(response.body.id).toEqual(expect.any(Number));

    const slot = await db
      .selectFrom("slots")
      .select("remaining")
      .where("id", "=", 10)
      .executeTakeFirstOrThrow();
    expect(slot.remaining).toBe(1);
  });

  it("validates the request body", async () => {
    const response = await postBooking(db, { userId: "1", slotId: 10 });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "VALIDATION_ERROR",
      message: expect.any(String),
    });
  });

  it("returns 404 for a missing user", async () => {
    const response = await postBooking(db, {
      userId: 999,
      slotId: 10,
      idempotencyKey: "missing-user",
    });

    expect(response.status).toBe(404);
    expect(response.body.code).toBe("USER_NOT_FOUND");
  });

  it("reuses an existing booking for the same idempotency key", async () => {
    const first = await postBooking(db, {
      userId: 1,
      slotId: 10,
      idempotencyKey: "duplicate-key",
    });

    expect(first.status).toBe(201);

    const second = await postBooking(db, {
      userId: 1,
      slotId: 10,
      idempotencyKey: "duplicate-key",
    });

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      id: first.body.id,
      userId: 1,
      slotId: 10,
      status: "CONFIRMED",
    });

    const bookings = await db
      .selectFrom("bookings")
      .select("id")
      .where("idempotency_key", "=", "duplicate-key")
      .execute();

    expect(bookings).toHaveLength(1);
  });

  it("does not create a booking or change remaining seats when a slot is full", async () => {
    const response = await postBooking(db, {
      userId: 1,
      slotId: 11,
      idempotencyKey: "slot-full",
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: "SLOT_FULL",
      message: expect.any(String),
    });

    const slot = await db
      .selectFrom("slots")
      .select("remaining")
      .where("id", "=", 11)
      .executeTakeFirstOrThrow();

    expect(slot.remaining).toBe(0);

    const bookings = await db
      .selectFrom("bookings")
      .select("id")
      .where("idempotency_key", "=", "slot-full")
      .execute();

    expect(bookings).toHaveLength(0);
  });

  it("handles concurrent retries for the same idempotency key without creating duplicates", async () => {
    const [first, second] = await Promise.all([
      postBooking(db, {
        userId: 1,
        slotId: 10,
        idempotencyKey: "concurrent-key",
      }),
      postBooking(db, {
        userId: 1,
        slotId: 10,
        idempotencyKey: "concurrent-key",
      }),
    ]);

    expect([first.status, second.status]).toEqual(expect.arrayContaining([200, 201]));
    expect(first.body.id).toEqual(second.body.id);

    const bookings = await db
      .selectFrom("bookings")
      .select("id")
      .where("idempotency_key", "=", "concurrent-key")
      .execute();

    expect(bookings).toHaveLength(1);
  });

  it("does not leave partial state when a booking attempt fails", async () => {
    const initialSlot = await db
      .selectFrom("slots")
      .select("remaining")
      .where("id", "=", 12)
      .executeTakeFirstOrThrow();

    const response = await postBooking(db, {
      userId: 999,
      slotId: 12,
      idempotencyKey: "partial-state-check",
    });

    expect(response.status).toBe(404);

    const slotAfterFailure = await db
      .selectFrom("slots")
      .select("remaining")
      .where("id", "=", 12)
      .executeTakeFirstOrThrow();

    const bookings = await db
      .selectFrom("bookings")
      .select("id")
      .where("idempotency_key", "=", "partial-state-check")
      .execute();

    expect(slotAfterFailure.remaining).toBe(initialSlot.remaining);
    expect(bookings).toHaveLength(0);
  });

  it("creates a booking for dynamically inserted user and slot data", async () => {
    await db
      .insertInto("users")
      .values({ id: 100, name: "Dynamic User" })
      .execute();

    await db
      .insertInto("slots")
      .values({
        id: 200,
        capacity: 3,
        remaining: 3,
        starts_at: "2027-01-10T12:00:00.000Z",
      })
      .execute();

    const response = await postBooking(db, {
      userId: 100,
      slotId: 200,
      idempotencyKey: "dynamic-resource-key",
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      userId: 100,
      slotId: 200,
      status: "CONFIRMED",
    });
  });

});
