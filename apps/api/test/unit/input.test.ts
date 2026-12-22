import { describe, expect, it } from "vitest";
import { MAX_JSON_DEPTH, nestsDeeperThan, nulIssues } from "../../src/http/input.js";

/** `depth` arrays, one inside the other. */
function nested(depth: number): unknown {
  let value: unknown = "leaf";
  for (let level = 0; level < depth; level++) value = [value];
  return value;
}

describe("nulIssues", () => {
  it("names each value that carries a NUL character", () => {
    expect(nulIssues({ actor: "a\u0000b", action: "key.*", targetId: "\u0000" })).toEqual([
      { path: "/actor", message: "must not contain the NUL character (U+0000)" },
      { path: "/targetId", message: "must not contain the NUL character (U+0000)" },
    ]);
  });

  it("looks into a parameter that was given more than once", () => {
    expect(nulIssues({ tag: ["vip", "be\u0000ta"] }).map((issue) => issue.path)).toEqual(["/tag"]);
    expect(nulIssues({ tag: ["vip", "beta"] })).toEqual([]);
  });

  it("accepts everything else", () => {
    expect(nulIssues({ q: "refund 0 \\u0000 %00", limit: "5" })).toEqual([]);
    expect(nulIssues({})).toEqual([]);
    expect(nulIssues(undefined)).toEqual([]);
    expect(nulIssues(null)).toEqual([]);
    expect(nulIssues("a\u0000")).toEqual([]);
  });
});

describe("nestsDeeperThan", () => {
  it("counts arrays and objects, not scalars", () => {
    expect(nestsDeeperThan("text", 0)).toBe(false);
    expect(nestsDeeperThan(null, 0)).toBe(false);
    expect(nestsDeeperThan([], 0)).toBe(true);
    expect(nestsDeeperThan({}, 1)).toBe(false);
    expect(nestsDeeperThan({ a: { b: 1 } }, 1)).toBe(true);
    expect(nestsDeeperThan({ a: { b: 1 } }, 2)).toBe(false);
    expect(nestsDeeperThan({ a: 1, b: [1, [2]], c: "x" }, 2)).toBe(true);
    expect(nestsDeeperThan({ a: 1, b: [1, [2]], c: "x" }, 3)).toBe(false);
  });

  it("finds the limit exactly and survives far beyond it", () => {
    expect(nestsDeeperThan(nested(MAX_JSON_DEPTH), MAX_JSON_DEPTH)).toBe(false);
    expect(nestsDeeperThan(nested(MAX_JSON_DEPTH + 1), MAX_JSON_DEPTH)).toBe(true);
    expect(nestsDeeperThan(nested(200_000), MAX_JSON_DEPTH)).toBe(true);
  });

  it("does not walk into bytes", () => {
    expect(nestsDeeperThan(Buffer.alloc(8), 0)).toBe(false);
  });
});
