import { describe, expect, it } from "vitest";
import { decodeRowCursor, encodeRowCursor } from "../../src/services/cursors.js";

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

describe("row cursors", () => {
  it("round-trips the last row of a page", () => {
    const cursor = { createdAt: "2026-10-01T10:00:00.000Z", id: "cmp_1" };
    expect(decodeRowCursor(encodeRowCursor(cursor))).toEqual(cursor);
  });

  it("starts at the newest row without a cursor", () => {
    expect(decodeRowCursor(undefined)).toBeNull();
    expect(decodeRowCursor("")).toBeNull();
  });

  it("refuses what it could not have written", () => {
    const createdAt = "2026-10-01T10:00:00.000Z";
    for (const raw of [
      "!!!not-base64!!!",
      encode(null),
      encode({ createdAt }),
      encode({ id: "cmp_1" }),
      encode({ createdAt: "yesterday", id: "cmp_1" }),
      encode({ createdAt: "2026-10-01", id: "cmp_1" }),
      encode({ createdAt: "2026-02-30T10:00:00.000Z", id: "cmp_1" }),
      // PostgreSQL has no year 0 and no NUL in text.
      encode({ createdAt: "0000-01-01T00:00:00.000Z", id: "cmp_1" }),
      encode({ createdAt: "+275760-09-13T00:00:00.000Z", id: "cmp_1" }),
      encode({ createdAt, id: "cmp\u0000" }),
      encode({ createdAt, id: 7 }),
    ]) {
      expect(() => decodeRowCursor(raw), raw).toThrow("invalid cursor");
    }
  });
});
