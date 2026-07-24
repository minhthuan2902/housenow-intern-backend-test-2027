import type { Selectable } from "kysely";
import type {
  AppDatabase,
  BookingTable,
} from "../db";
import { jsonError } from "../errors";

interface CreateBookingBody {
  userId?: unknown;
  slotId?: unknown;
  idempotencyKey?: unknown;
}

interface ValidatedCreateBookingBody {
  userId: number;
  slotId: number;
  idempotencyKey: string;
}

type Booking = Selectable<BookingTable>;

function serializeBooking(row: Booking) {
  return {
    id: row.id,
    userId: row.user_id,
    slotId: row.slot_id,
    status: row.status,
  };
}

async function readBody(request: Request): Promise<CreateBookingBody | null> {
  try {
    return (await request.json()) as CreateBookingBody;
  } catch {
    return null;
  }
}

function validateCreateBookingBody(
  body: CreateBookingBody | null,
): ValidatedCreateBookingBody | null {
  const { userId, slotId, idempotencyKey } = body ?? {};

  if (
    typeof userId !== "number" ||
    !Number.isInteger(userId) ||
    userId <= 0 ||
    typeof slotId !== "number" ||
    !Number.isInteger(slotId) ||
    slotId <= 0 ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey.trim().length === 0
  ) {
    return null;
  }

  return {
    userId,
    slotId,
    idempotencyKey: idempotencyKey.trim(),
  };
}

export async function handleCreateBookingRequest(
  request: Request,
  db: AppDatabase,
): Promise<Response> {
  const body = validateCreateBookingBody(await readBody(request));

  if (!body) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "userId, slotId and idempotencyKey are required",
    );
  }

  const { userId, slotId, idempotencyKey } = body;

  try {
    const result = await db.transaction().execute(async (trx) => {
      const existingBooking = await trx
        .selectFrom("bookings")
        .selectAll()
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();

      if (existingBooking) {
        return {
          response: Response.json(serializeBooking(existingBooking), {
            status: 200,
          }),
        };
      }

      const user = await trx
        .selectFrom("users")
        .select("id")
        .where("id", "=", userId)
        .executeTakeFirst();

      if (!user) {
        return {
          response: jsonError(404, "USER_NOT_FOUND", "User was not found"),
        };
      }

      const slot = await trx
        .selectFrom("slots")
        .select(["id", "remaining"])
        .where("id", "=", slotId)
        .executeTakeFirst();

      if (!slot) {
        return {
          response: jsonError(404, "SLOT_NOT_FOUND", "Slot was not found"),
        };
      }

      const updateResult = await trx
        .updateTable("slots")
        .set(({ eb }) => ({
          remaining: eb("remaining", "-", 1),
        }))
        .where("id", "=", slotId)
        .where("remaining", ">", 0)
        .executeTakeFirst();

      if (!updateResult || Number(updateResult.numUpdatedRows ?? 0) === 0) {
        return {
          response: jsonError(409, "SLOT_FULL", "Slot is fully booked"),
        };
      }

      const booking = await trx
        .insertInto("bookings")
        .values({
          user_id: userId,
          slot_id: slotId,
          idempotency_key: idempotencyKey,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return {
        response: Response.json(serializeBooking(booking), { status: 201 }),
      };
    });

    return result.response;
  } catch (error) {
    if (error instanceof Error && /unique|constraint/i.test(error.message)) {
      const existingBooking = await db
        .selectFrom("bookings")
        .selectAll()
        .where("idempotency_key", "=", idempotencyKey)
        .executeTakeFirst();

      if (existingBooking) {
        return Response.json(serializeBooking(existingBooking), { status: 200 });
      }
    }

    return jsonError(500, "INTERNAL_ERROR", "Unexpected booking error");
  }
}
