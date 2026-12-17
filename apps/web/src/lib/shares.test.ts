import { describe, expect, it } from "vitest";
import { shareState } from "./shares";

const expiresAt = "2026-10-01T10:00:00.000Z";
const at = (iso: string) => Date.parse(iso);

describe("shareState", () => {
  it("works until the instant it expires", () => {
    const link = { revokedAt: null, expiresAt };
    expect(shareState(link, at("2026-10-01T09:59:59.999Z"))).toBe("active");
    expect(shareState(link, at(expiresAt))).toBe("expired");
  });

  it("stays revoked whether or not it also ran out", () => {
    const link = { revokedAt: "2026-09-30T10:00:00.000Z", expiresAt };
    expect(shareState(link, at("2026-09-30T11:00:00.000Z"))).toBe("revoked");
    expect(shareState(link, at("2026-10-02T10:00:00.000Z"))).toBe("revoked");
  });
});
