import type { AuditEntry } from "@shadow/schemas";
import { describe, expect, it } from "vitest";
import { actionGroups, dayBounds, describeAudit, targetNoun } from "./audit";

const entry = (action: string, details: Record<string, unknown>, targetId = "tgt"): AuditEntry =>
  ({
    id: "aud_1",
    at: "2026-10-06T09:00:00.000Z",
    actor: "arnav",
    action,
    targetType: "trace",
    targetId,
    traceId: null,
    details,
    requestId: null,
  }) as AuditEntry;

describe("dayBounds", () => {
  it("spans the whole local day, to the millisecond", () => {
    expect(dayBounds("2026-10-05")).toEqual({
      start: new Date(2026, 9, 5).toISOString(),
      end: new Date(2026, 9, 5, 23, 59, 59, 999).toISOString(),
    });
    const leap = dayBounds("2028-02-29");
    expect(leap?.start).toBe(new Date(2028, 1, 29).toISOString());
    // The next day starts one millisecond after this one ends.
    expect(Date.parse(dayBounds("2026-10-06")?.start ?? "")).toBe(
      Date.parse(dayBounds("2026-10-05")?.end ?? "") + 1,
    );
  });

  it("refuses text that is not a day that exists", () => {
    for (const bad of ["", "yesterday", "2026-10", "2026-02-30", "2026-13-01", "26-10-05"]) {
      expect(dayBounds(bad)).toBeNull();
    }
  });
});

describe("targetNoun", () => {
  it("names the target types that are not words on their own", () => {
    expect(targetNoun("key")).toBe("API key");
    expect(targetNoun("view")).toBe("shared view");
    expect(targetNoun("alert")).toBe("alert rule");
    expect(targetNoun("job")).toBe("batch job");
  });

  it("leaves the other types, and ones it has never seen, as they are", () => {
    expect(targetNoun("trace")).toBe("trace");
    expect(targetNoun("collection")).toBe("collection");
    expect(targetNoun("toString")).toBe("toString");
  });
});

describe("actionGroups", () => {
  it("names the kinds with several actions, in the order they first appear", () => {
    expect(
      actionGroups(["key.created", "fork.created", "view.saved", "key.revoked", "view.deleted"]),
    ).toEqual(["key.*", "view.*"]);
  });

  it("keeps kinds apart that only start alike, and skips actions without a kind", () => {
    expect(actionGroups(["trace.updated", "traces.pruned", "traces.tagged"])).toEqual(["traces.*"]);
    expect(actionGroups(["ping", "ping", ".hidden", ".hidden"])).toEqual([]);
    expect(actionGroups([])).toEqual([]);
  });
});

describe("describeAudit", () => {
  it("phrases the common actions with their details", () => {
    expect(describeAudit(entry("fork.created", { name: "limit-100" }))).toBe("forked limit-100");
    expect(describeAudit(entry("replay.run", { status: "completed" }, "br_1"))).toBe(
      "replayed br_1 (completed)",
    );
    expect(describeAudit(entry("branch.updated", { changes: { name: "reviewed" } }, "br_1"))).toBe(
      "renamed br_1 to reviewed",
    );
    expect(describeAudit(entry("traces.pruned", { deleted: 3, before: "2026-01-01" }))).toBe(
      "pruned 3 trace(s) started before 2026-01-01",
    );
    expect(
      describeAudit(entry("traces.tagged", { add: ["triage"], remove: ["new"], updated: 12 })),
    ).toBe("added triage and removed new on 12 trace(s)");
    expect(describeAudit(entry("traces.tagged", { add: ["triage", "urgent"], updated: 1 }))).toBe(
      "added triage, urgent on 1 trace(s)",
    );
    expect(describeAudit(entry("key.created", { name: "ci", scope: "ingest" }))).toBe(
      "created API key ci (ingest)",
    );
    expect(describeAudit(entry("key.rotated", { name: "ci", retired: "key_old" }))).toBe(
      "rotated API key ci",
    );
    expect(
      describeAudit(entry("collection.traces_added", { name: "incident", traceIds: ["a", "b"] })),
    ).toBe("added 2 trace(s) to collection incident");
  });

  it("names the two branches of a deleted comparison", () => {
    expect(
      describeAudit(
        entry("comparison.deleted", { base: "main", target: "limit-100", baseBranchId: "br_1" }),
      ),
    ).toBe("deleted the comparison of main with limit-100");
    // An entry without the names still reads as a sentence.
    expect(describeAudit(entry("comparison.deleted", {}))).toBe("deleted a comparison");
  });

  it("says how many share links one revoke-all closed", () => {
    expect(describeAudit(entry("share.revoked", { count: 3, shareIds: ["a", "b", "c"] }))).toBe(
      "revoked 3 share links at once",
    );
    expect(describeAudit(entry("share.revoked", { count: 1, shareIds: ["a"] }))).toBe(
      "revoked 1 share link at once",
    );
    // A single link revoked by id keeps the plain label.
    expect(describeAudit(entry("share.revoked", { shareId: "shr_1" }))).toBe(
      "revoked a share link",
    );
  });

  it("falls back to a label, appending a name when there is one", () => {
    expect(describeAudit(entry("view.saved", { name: "costly failures" }))).toBe(
      "saved a shared view: costly failures",
    );
    expect(describeAudit(entry("trace.updated", {}))).toBe("updated the trace");
    expect(describeAudit(entry("something.new", {}))).toBe("something.new");
  });
});
