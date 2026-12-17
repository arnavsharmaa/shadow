import { describe, expect, it } from "vitest";
import { explorerHref } from "./links";

describe("explorerHref", () => {
  it("puts the filters in the explorer's address", () => {
    expect(explorerHref({ tool: "refund_order", project: "support-agent" })).toBe(
      "/?tool=refund_order&project=support-agent",
    );
  });

  it("leaves out empty filters and escapes the rest", () => {
    expect(explorerHref({ agent: "refund-agent", project: undefined, collection: "" })).toBe(
      "/?agent=refund-agent",
    );
    expect(explorerHref({ collection: "a & b=c" })).toBe("/?collection=a+%26+b%3Dc");
    expect(explorerHref({ project: undefined })).toBe("/");
  });
});
