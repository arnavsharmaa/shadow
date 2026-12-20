import { describe, expect, it } from "vitest";
import { nulIssues } from "../../src/http/input.js";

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
