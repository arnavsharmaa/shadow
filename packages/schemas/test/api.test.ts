import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  apiKeyListQuerySchema,
  auditListQuerySchema,
  auditSummaryQuerySchema,
  auditSummarySchema,
  batchCounterfactualBodySchema,
  collectionTracesBodySchema,
  comparisonListQuerySchema,
  createAlertRuleBodySchema,
  createCollectionBodySchema,
  createShareBodySchema,
  eventListQuerySchema,
  exportTracesBodySchema,
  importAnthropicBodySchema,
  pageSchema,
  shareListQuerySchema,
  tagTracesBodySchema,
  updateAlertRuleBodySchema,
  updateCollectionBodySchema,
  updateTraceBodySchema,
} from "../src/index.js";

describe("pageSchema", () => {
  it("wraps an item schema in a cursor page", () => {
    const page = pageSchema(z.object({ id: z.string() }));
    expect(page.parse({ items: [{ id: "a" }], nextCursor: null })).toEqual({
      items: [{ id: "a" }],
      nextCursor: null,
    });
    expect(page.safeParse({ items: [{ id: 1 }], nextCursor: null }).success).toBe(false);
  });
});

describe("eventListQuerySchema", () => {
  it("reads `inherited` from booleans and query strings, defaulting to true", () => {
    expect(eventListQuerySchema.parse({}).inherited).toBe(true);
    expect(eventListQuerySchema.parse({ inherited: "false" }).inherited).toBe(false);
    expect(eventListQuerySchema.parse({ inherited: "true" }).inherited).toBe(true);
    expect(eventListQuerySchema.parse({ inherited: false }).inherited).toBe(false);
    expect(eventListQuerySchema.safeParse({ inherited: "maybe" }).success).toBe(false);
  });
});

describe("updateTraceBodySchema", () => {
  it("needs at least one field", () => {
    expect(updateTraceBodySchema.safeParse({}).success).toBe(false);
    expect(updateTraceBodySchema.parse({ addTags: ["triaged"] })).toEqual({
      addTags: ["triaged"],
    });
    expect(updateTraceBodySchema.parse({ metadata: { owner: null } })).toEqual({
      metadata: { owner: null },
    });
  });
});

describe("batchCounterfactualBodySchema", () => {
  const base = {
    agent: "refund-agent",
    at: { name: "refund_order" },
    overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
  };

  it("defaults to a synchronous batch of 20 tool-request forks", () => {
    expect(batchCounterfactualBodySchema.parse(base)).toMatchObject({
      limit: 20,
      background: false,
      at: { eventType: "tool.request", name: "refund_order" },
    });
  });

  it("caps synchronous batches at 50 and background ones at 500", () => {
    const sync = batchCounterfactualBodySchema.safeParse({ ...base, limit: 51 });
    expect(sync.success).toBe(false);
    expect(sync.error?.issues[0]).toMatchObject({ path: ["limit"] });
    expect(sync.error?.issues[0]?.message).toContain("background: true");
    expect(
      batchCounterfactualBodySchema.parse({ ...base, limit: 500, background: true }).limit,
    ).toBe(500);
    expect(
      batchCounterfactualBodySchema.safeParse({ ...base, limit: 501, background: true }).success,
    ).toBe(false);
  });
});

describe("collection bodies", () => {
  it("keeps names URL-friendly and trims them", () => {
    expect(createCollectionBodySchema.parse({ name: "  incident 2026-09-01 " })).toEqual({
      name: "incident 2026-09-01",
      traceIds: [],
    });
    for (const name of ["a/b", "what?", "", " ", "-leading-dash"]) {
      expect(createCollectionBodySchema.safeParse({ name }).success, name).toBe(false);
    }
  });

  it("rejects empty updates and allows clearing the description", () => {
    expect(updateCollectionBodySchema.safeParse({}).success).toBe(false);
    expect(updateCollectionBodySchema.parse({ description: null })).toEqual({ description: null });
    expect(updateCollectionBodySchema.parse({ name: "renamed" })).toEqual({ name: "renamed" });
  });
});

describe("the bulk export's limit", () => {
  it("defaults to 500 and stays between 1 and 500", () => {
    expect(exportTracesBodySchema.parse({ query: {} }).limit).toBe(500);
    expect(exportTracesBodySchema.parse({ query: {}, limit: 20 }).limit).toBe(20);
    expect(exportTracesBodySchema.parse({ traceIds: ["trc_1"], limit: 1 }).limit).toBe(1);
    for (const limit of [0, 501, 2.5, "20", null]) {
      expect(exportTracesBodySchema.safeParse({ query: {}, limit }).success, String(limit)).toBe(
        false,
      );
    }
  });
});

describe("the limit of a selection that is tagged or collected", () => {
  it("defaults to 500 and stays between 1 and 500", () => {
    const bodies = [
      ["collect", collectionTracesBodySchema, {}],
      ["tag", tagTracesBodySchema, { add: ["triage"] }],
    ] as const;
    for (const [name, schema, extra] of bodies) {
      expect(schema.parse({ ...extra, query: {} }).limit, name).toBe(500);
      expect(schema.parse({ ...extra, query: {}, limit: 20 }).limit, name).toBe(20);
      for (const limit of [0, 501, 2.5, "20"]) {
        expect(schema.safeParse({ ...extra, query: {}, limit }).success, name).toBe(false);
      }
    }
  });
});

describe("bodies that pick traces by id, by a selection, or both", () => {
  const bodies = [
    ["export", exportTracesBodySchema, {}],
    ["collect", collectionTracesBodySchema, {}],
    ["tag", tagTracesBodySchema, { add: ["triage"] }],
  ] as const;

  it("take ids, the trace list's filters, or both", () => {
    for (const [name, schema, extra] of bodies) {
      expect(schema.parse({ ...extra, traceIds: ["trc_1"] }), name).toMatchObject({
        traceIds: ["trc_1"],
      });
      // Filters alone: the ids default to none, and query-string spellings are understood.
      const selected = schema.parse({
        ...extra,
        query: { agent: "refund-agent", outcome: "policy_violation", minCost: "0.5" },
      });
      expect(selected.traceIds, name).toEqual([]);
      expect(selected.query, name).toEqual({
        agent: "refund-agent",
        outcome: "policy_violation",
        minCost: 0.5,
      });
      // An empty selection is a selection: every trace, up to the route's cap.
      expect(schema.safeParse({ ...extra, query: {} }).success, name).toBe(true);
      expect(
        schema.safeParse({ ...extra, traceIds: ["trc_1"], query: { status: "failed" } }).success,
        name,
      ).toBe(true);
    }
  });

  it("need one of the two, and refuse what the list would refuse", () => {
    for (const [name, schema, extra] of bodies) {
      const neither = schema.safeParse({ ...extra });
      expect(neither.success, name).toBe(false);
      expect(neither.error?.issues[0]?.message, name).toBe("traceIds or query is required");
      expect(schema.safeParse({ ...extra, traceIds: [] }).success, name).toBe(false);
      expect(schema.safeParse({ ...extra, query: { status: "exploded" } }).success, name).toBe(
        false,
      );
      // Paging and sorting are not part of a selection.
      expect(schema.parse({ ...extra, query: { limit: 5, sort: "name" } }).query, name).toEqual({});
      expect(
        schema.safeParse({
          ...extra,
          traceIds: Array.from({ length: 501 }, (_, i) => `trc_${i}`),
        }).success,
        name,
      ).toBe(false);
    }
  });

  it("tagging also needs something to add or remove", () => {
    const idle = tagTracesBodySchema.safeParse({ traceIds: ["trc_1"] });
    expect(idle.success).toBe(false);
    expect(idle.error?.issues[0]?.message).toBe("add or remove is required");
    expect(tagTracesBodySchema.parse({ traceIds: ["trc_1"], remove: ["stale"] })).toMatchObject({
      add: [],
      remove: ["stale"],
    });
  });
});

describe("alert rule bodies", () => {
  it("applies the window, volume and enabled defaults", () => {
    expect(
      createAlertRuleBodySchema.parse({
        name: " refund failures ",
        metric: "failure_rate",
        threshold: 0.5,
      }),
    ).toEqual({
      name: "refund failures",
      metric: "failure_rate",
      threshold: 0.5,
      mode: "threshold",
      baselineWindows: 7,
      windowMinutes: 60,
      minTraces: 1,
      keepFiringMinutes: 0,
      enabled: true,
    });
    expect(
      createAlertRuleBodySchema.parse({
        name: "cost spike",
        metric: "total_cost",
        threshold: 3,
        mode: "baseline",
        baselineWindows: 14,
      }),
    ).toMatchObject({ mode: "baseline", baselineWindows: 14 });
    expect(
      createAlertRuleBodySchema.safeParse({
        name: "x",
        metric: "total_cost",
        threshold: 3,
        mode: "seasonal",
      }).success,
    ).toBe(false);
    expect(
      createAlertRuleBodySchema.safeParse({ name: "x", metric: "vibes", threshold: 1 }).success,
    ).toBe(false);
    expect(
      createAlertRuleBodySchema.safeParse({
        name: "x",
        metric: "tool_errors",
        threshold: 1,
        windowMinutes: 43_201,
      }).success,
    ).toBe(false);
  });

  it("rejects empty updates", () => {
    expect(updateAlertRuleBodySchema.safeParse({}).success).toBe(false);
    expect(updateAlertRuleBodySchema.parse({ enabled: false })).toEqual({ enabled: false });
  });
});

describe("createShareBodySchema", () => {
  it("defaults to seven days and caps the lifetime at thirty", () => {
    expect(createShareBodySchema.parse({})).toEqual({ expiresInHours: 168 });
    expect(createShareBodySchema.safeParse({ expiresInHours: 721 }).success).toBe(false);
    expect(createShareBodySchema.safeParse({ expiresInHours: 0 }).success).toBe(false);
  });
});

describe("importAnthropicBodySchema", () => {
  it("defaults the project, agent and tags and keeps content blocks verbatim", () => {
    const parsed = importAnthropicBodySchema.parse({
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "t", input: { a: 1 }, extra: true }],
        },
      ],
      responses: [
        { stop_reason: "tool_use", usage: { input_tokens: 3, output_tokens: 4, speed: "fast" } },
      ],
    });
    expect(parsed).toMatchObject({ agent: "claude-agent", tags: [] });
    expect(parsed.project).toBeUndefined();
    expect(parsed.messages[1]?.content).toEqual([
      { type: "tool_use", id: "toolu_1", name: "t", input: { a: 1 }, extra: true },
    ]);
    expect(parsed.responses?.[0]?.usage).toMatchObject({ speed: "fast" });
  });

  it("rejects empty histories, unknown roles and blocks without a type", () => {
    expect(importAnthropicBodySchema.safeParse({ messages: [] }).success).toBe(false);
    expect(
      importAnthropicBodySchema.safeParse({ messages: [{ role: "tool", content: "x" }] }).success,
    ).toBe(false);
    expect(
      importAnthropicBodySchema.safeParse({
        messages: [{ role: "user", content: [{ text: "x" }] }],
      }).success,
    ).toBe(false);
  });
});

describe("apiKeyListQuerySchema", () => {
  it("lists every key unless a state, scope or project narrows it", () => {
    expect(apiKeyListQuerySchema.parse({})).toEqual({});
    expect(
      apiKeyListQuerySchema.parse({ state: "active", scope: "ingest", project: "support-agent" }),
    ).toEqual({ state: "active", scope: "ingest", project: "support-agent" });
    expect(apiKeyListQuerySchema.safeParse({ state: "stale" }).success).toBe(false);
    expect(apiKeyListQuerySchema.safeParse({ scope: "root" }).success).toBe(false);
    expect(apiKeyListQuerySchema.safeParse({ project: "" }).success).toBe(false);
  });

  it("takes a number of idle days between 1 and 365", () => {
    expect(apiKeyListQuerySchema.parse({ unusedDays: "30" })).toEqual({ unusedDays: 30 });
    expect(apiKeyListQuerySchema.parse({ unusedDays: 365 }).unusedDays).toBe(365);
    for (const unusedDays of [0, 366, 1.5, "soon"]) {
      expect(apiKeyListQuerySchema.safeParse({ unusedDays }).success).toBe(false);
    }
  });

  it("takes a number of days ahead between 1 and 365 for keys about to expire", () => {
    expect(apiKeyListQuerySchema.parse({ expiringDays: "14" })).toEqual({ expiringDays: 14 });
    expect(apiKeyListQuerySchema.parse({ expiringDays: 365 }).expiringDays).toBe(365);
    for (const expiringDays of [0, 366, 2.5, "soon"]) {
      expect(apiKeyListQuerySchema.safeParse({ expiringDays }).success).toBe(false);
    }
  });
});

describe("shareListQuerySchema", () => {
  it("lists 100 links of any state unless told otherwise", () => {
    expect(shareListQuerySchema.parse({})).toEqual({ limit: 100 });
    expect(shareListQuerySchema.parse({ state: "active", limit: "500" })).toEqual({
      state: "active",
      limit: 500,
    });
    expect(shareListQuerySchema.parse({ state: "revoked" }).state).toBe("revoked");
    expect(shareListQuerySchema.parse({ cursor: "abc" })).toEqual({ cursor: "abc", limit: 100 });
    expect(shareListQuerySchema.parse({ opened: "true" }).opened).toBe(true);
    expect(shareListQuerySchema.parse({ opened: "false" }).opened).toBe(false);
    expect(shareListQuerySchema.safeParse({ opened: "maybe" }).success).toBe(false);
    expect(shareListQuerySchema.safeParse({ cursor: "x".repeat(513) }).success).toBe(false);
    expect(shareListQuerySchema.safeParse({ state: "stale" }).success).toBe(false);
    expect(shareListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(shareListQuerySchema.safeParse({ limit: 501 }).success).toBe(false);
  });
});

describe("comparisonListQuerySchema", () => {
  it("pages by 200 and filters by trace, branch and outcome", () => {
    expect(comparisonListQuerySchema.parse({})).toEqual({ limit: 200, format: "json" });
    expect(
      comparisonListQuerySchema.parse({ traceId: "trc_1", branchId: "br_1", outcome: "same" }),
    ).toEqual({
      traceId: "trc_1",
      branchId: "br_1",
      outcome: "same",
      limit: 200,
      format: "json",
    });
    expect(comparisonListQuerySchema.parse({ format: "csv" }).format).toBe("csv");
    expect(comparisonListQuerySchema.safeParse({ format: "xml" }).success).toBe(false);
    expect(comparisonListQuerySchema.parse({ outcome: "changed" }).outcome).toBe("changed");
    expect(comparisonListQuerySchema.safeParse({ outcome: "different" }).success).toBe(false);
  });
});

describe("auditListQuerySchema", () => {
  it("defaults to a JSON page of 100 and takes a time range", () => {
    expect(auditListQuerySchema.parse({})).toEqual({ limit: 100, format: "json" });
    expect(
      auditListQuerySchema.parse({
        from: "2026-10-01T10:00:00.000Z",
        to: "2026-10-01T14:00:00+02:00",
        limit: "500",
      }),
    ).toMatchObject({
      from: "2026-10-01T10:00:00.000Z",
      to: "2026-10-01T14:00:00+02:00",
      limit: 500,
    });
  });

  it("rejects bounds that are not timestamps and oversized pages", () => {
    expect(auditListQuerySchema.safeParse({ from: "yesterday" }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ to: "2026-10-01" }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ limit: 501 }).success).toBe(false);
  });

  it("takes the kind and the id of the resource an entry is about", () => {
    expect(auditListQuerySchema.parse({ targetType: "collection", targetId: "col_1" })).toEqual({
      targetType: "collection",
      targetId: "col_1",
      limit: 100,
      format: "json",
    });
    expect(auditListQuerySchema.safeParse({ targetType: "x".repeat(33) }).success).toBe(false);
    expect(auditListQuerySchema.safeParse({ targetId: "x".repeat(129) }).success).toBe(false);
  });
});

describe("auditSummaryQuerySchema", () => {
  it("keeps the filters of the listing and drops paging and the format", () => {
    expect(auditSummaryQuerySchema.parse({})).toEqual({});
    expect(
      auditSummaryQuerySchema.parse({
        action: "key.*",
        actor: "ana",
        targetType: "key",
        from: "2026-10-01T10:00:00.000Z",
        limit: "5",
        cursor: "abc",
        format: "csv",
      }),
    ).toEqual({
      action: "key.*",
      actor: "ana",
      targetType: "key",
      from: "2026-10-01T10:00:00.000Z",
    });
    expect(auditSummaryQuerySchema.safeParse({ to: "yesterday" }).success).toBe(false);
    expect(auditSummaryQuerySchema.safeParse({ actor: "x".repeat(129) }).success).toBe(false);
  });
});

describe("auditSummarySchema", () => {
  it("takes counts by action and actor, and an empty summary", () => {
    const summary = {
      total: 3,
      firstAt: "2026-10-01T10:00:00.000Z",
      lastAt: "2026-10-01T12:00:00.000Z",
      actions: [
        { action: "key.created", count: 2 },
        { action: "key.revoked", count: 1 },
      ],
      actors: [{ actor: "ana", count: 3 }],
    };
    expect(auditSummarySchema.parse(summary)).toEqual(summary);
    const empty = { total: 0, firstAt: null, lastAt: null, actions: [], actors: [] };
    expect(auditSummarySchema.parse(empty)).toEqual(empty);
  });

  it("rejects counts that cannot occur", () => {
    const base = { total: 1, firstAt: null, lastAt: null, actions: [], actors: [] };
    expect(auditSummarySchema.safeParse({ ...base, total: -1 }).success).toBe(false);
    expect(
      auditSummarySchema.safeParse({ ...base, actions: [{ action: "key.created", count: 0 }] })
        .success,
    ).toBe(false);
    expect(auditSummarySchema.safeParse({ ...base, firstAt: "2026-10-01" }).success).toBe(false);
  });
});
