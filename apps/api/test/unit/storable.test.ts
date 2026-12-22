import { describe, expect, it } from "vitest";
import { storableJson, storableText } from "../../src/services/storable.js";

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
