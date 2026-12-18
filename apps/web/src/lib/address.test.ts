import { describe, expect, it } from "vitest";
import { advanceAddress, hasLanded } from "./address";

describe("advanceAddress", () => {
  it("sets and removes keys of the current query", () => {
    expect(advanceAddress([], "days=7", { project: "support", days: undefined }).search).toBe(
      "project=support",
    );
    expect(advanceAddress([], "state=all&opened=true", { opened: "" }).search).toBe("state=all");
    expect(advanceAddress([], "", {}).search).toBe("");
    expect(advanceAddress([], "", { collection: "a & b" }).search).toBe("collection=a+%26+b");
  });

  it("builds a second change on the first while the address has not caught up", () => {
    const first = advanceAddress([], "", { state: "revoked" });
    expect(first).toEqual({ search: "state=revoked", trail: ["", "state=revoked"] });
    // The address still reads as it did before the first change.
    const second = advanceAddress(first.trail, "", { opened: "false" });
    expect(second.search).toBe("state=revoked&opened=false");
    // And when it shows the first change only, a third still starts from the second.
    const third = advanceAddress(second.trail, "state=revoked", { state: undefined });
    expect(third.search).toBe("opened=false");
    expect(third.trail).toEqual([
      "",
      "state=revoked",
      "state=revoked&opened=false",
      "opened=false",
    ]);
  });

  it("starts from the address once it shows what was asked for", () => {
    const first = advanceAddress([], "", { state: "revoked" });
    const second = advanceAddress(first.trail, "state=revoked", { opened: "false" });
    expect(second).toEqual({
      search: "state=revoked&opened=false",
      trail: ["state=revoked", "state=revoked&opened=false"],
    });
  });

  it("lets an address that was changed some other way win", () => {
    const first = advanceAddress([], "status=failed", { tag: "vip" });
    // A link went elsewhere before the change landed.
    const second = advanceAddress(first.trail, "agent=refund-agent", { tag: "beta" });
    expect(second).toEqual({
      search: "agent=refund-agent&tag=beta",
      trail: ["agent=refund-agent", "agent=refund-agent&tag=beta"],
    });
  });

  it("treats a change back to where it started as landed", () => {
    const on = advanceAddress([], "", { status: "failed" });
    const off = advanceAddress(on.trail, "", { status: undefined });
    expect(off.search).toBe("");
    expect(advanceAddress(off.trail, "", { tag: "vip" }).search).toBe("tag=vip");
  });
});

describe("hasLanded", () => {
  it("is true only at the last query asked for", () => {
    expect(hasLanded([], "")).toBe(false);
    expect(hasLanded(["", "a=1", "a=1&b=2"], "a=1")).toBe(false);
    expect(hasLanded(["", "a=1", "a=1&b=2"], "a=1&b=2")).toBe(true);
  });
});
