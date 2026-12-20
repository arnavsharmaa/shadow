import { describe, expect, it } from "vitest";
import {
  MAX_JSON_DEPTH,
  nestsDeeperThan,
  nulIssues,
  storableJson,
  storableText,
} from "../../src/http/input.js";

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

describe("storableText", () => {
  it("replaces NUL characters and halves of surrogate pairs", () => {
    expect(storableText("a\u0000b\u0000")).toBe("a\uFFFDb\uFFFD");
    expect(storableText("cut \ud83d")).toBe("cut \uFFFD");
    expect(storableText("\ude00 tail")).toBe("\uFFFD tail");
    expect(storableText("\ud83d\ud83d\ude00\ude00")).toBe("\uFFFD\ud83d\ude00\uFFFD");
  });

  it("keeps everything else, pairs included", () => {
    for (const text of ["", "plain", "\ud83d\ude00", "tab\tnewline\n\u0001", "\uFFFD", "\\u0000"]) {
      expect(storableText(text)).toBe(text);
    }
  });
});

describe("storableJson", () => {
  it("replaces in strings and keys at any depth", () => {
    expect(
      storableJson({
        output: "a\u0000b",
        "k\u0000": [1, "x\ud83d", { deep: ["\u0000"] }],
        fine: { n: 1, s: "ok", none: null, yes: true },
      }),
    ).toEqual({
      output: "a\uFFFDb",
      "k\uFFFD": [1, "x\uFFFD", { deep: ["\uFFFD"] }],
      fine: { n: 1, s: "ok", none: null, yes: true },
    });
  });

  it("answers the value itself when nothing changes", () => {
    const value = { events: [{ name: "t", payload: { text: "\ud83d\ude00", list: [1, 2] } }] };
    expect(storableJson(value)).toBe(value);
    expect(storableJson(7)).toBe(7);
    expect(storableJson(null)).toBe(null);
    expect(storableJson(undefined)).toBe(undefined);
  });

  it("shares the parts that did not change and keeps the order of keys", () => {
    const untouched = { big: [1, 2, 3] };
    const value = { first: untouched, second: "\u0000", third: untouched };
    const stored = storableJson(value) as typeof value;
    expect(stored).not.toBe(value);
    expect(stored.first).toBe(untouched);
    expect(Object.keys(stored)).toEqual(["first", "second", "third"]);
    expect(value.second).toBe("\u0000");
  });

  it("keeps a key named __proto__ an ordinary key", () => {
    const value: unknown = JSON.parse('{"__proto__":{"polluted":"\\u0000"},"a":1}');
    const stored = storableJson(value) as Record<string, unknown>;
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(Object.hasOwn(stored, "__proto__")).toBe(true);
    expect(stored["polluted"]).toBeUndefined();
    expect(JSON.stringify(stored)).toBe('{"__proto__":{"polluted":"\uFFFD"},"a":1}');
  });

  it("leaves bytes alone", () => {
    const bytes = Buffer.from([0, 1, 2]);
    expect(storableJson(bytes)).toBe(bytes);
  });
});
