import { idSchema } from "@shadow/schemas";
import { ApiError } from "../errors.js";

/** The largest value of a PostgreSQL `integer` column, such as a sequence. */
export const MAX_INTEGER = 2_147_483_647;

/** The last row of a page that is ordered by creation time, then id. */
export interface RowCursor {
  createdAt: string;
  id: string;
}

export function encodeRowCursor(cursor: RowCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** Whether `value` is an instant as `Date.toISOString` writes it, in the years 1 to 9999. */
function isInstant(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

/**
 * The row a cursor points at, or `null` without a cursor. A cursor comes back from the client,
 * so anything `encodeRowCursor` could not have written is a `400` before it reaches the database.
 */
export function decodeRowCursor(raw: string | undefined): RowCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Partial<RowCursor> | null;
    const id = idSchema.safeParse(parsed?.id);
    if (isInstant(parsed?.createdAt) && id.success) {
      return { createdAt: parsed.createdAt, id: id.data };
    }
  } catch {
    // fall through
  }
  throw ApiError.badRequest("invalid cursor");
}
