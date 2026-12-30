import { VirtualClock } from "@shadow/core";
import type { Comparison, Trace } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, ingestRefundScenario, json, type TestApp } from "../helpers.js";

interface Page {
  items: Comparison[];
  nextCursor: string | null;
}

let t: TestApp;
let traceId: string;
const created: string[] = [];

beforeAll(async () => {
  t = await createTestApp({ clock: new VirtualClock("2026-09-18T10:00:00.000Z") });
  const base = await ingestRefundScenario(t, "trc_cmp_paging");
  traceId = base.traceId;
  for (let i = 0; i < 5; i++) {
    const other = json<Trace>(
      await t.app.inject({
        method: "POST",
        url: "/api/v1/traces",
        payload: { project: "p", agent: "a", name: `other-${i}` },
      }),
    );
    const comparison = json<Comparison>(
      await t.app.inject({
        method: "POST",
        url: "/api/v1/comparisons",
        payload: { baseBranchId: base.rootBranchId, targetBranchId: other.rootBranchId },
      }),
    );
    created.push(comparison.id);
    // Two comparisons share a timestamp so the id tie-break is exercised.
    if (i !== 1) t.services.clock.advance(1000);
  }
});

afterAll(async () => {
  await t.close();
});

describe("comparison pagination", () => {
  it("pages newest first with a keyset cursor and yields each comparison once", async () => {
    const seen: Comparison[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const suffix: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const url: string = `/api/v1/comparisons?traceId=${traceId}&limit=2${suffix}`;
      const page: Page = json<Page>(await t.app.inject({ method: "GET", url }));
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen.map((c) => c.id)).size).toBe(5);
    expect([...seen.map((c) => c.id)].sort()).toEqual([...created].sort());
    // Strictly descending by (createdAt, id): ids break the tie for equal timestamps.
    for (let i = 1; i < seen.length; i++) {
      const prev = seen[i - 1] as Comparison;
      const cur = seen[i] as Comparison;
      const later =
        prev.createdAt > cur.createdAt || (prev.createdAt === cur.createdAt && prev.id > cur.id);
      expect(later).toBe(true);
    }
    expect(seen[0]?.id).toBe(created[4]);
    expect(seen[4]?.id).toBe(created[0]);
  });

  it("returns everything in one page when it fits and rejects bad cursors", async () => {
    const all = json<Page>(
      await t.app.inject({ method: "GET", url: `/api/v1/comparisons?traceId=${traceId}` }),
    );
    expect(all.items).toHaveLength(5);
    expect(all.nextCursor).toBeNull();
    const bad = await t.app.inject({ method: "GET", url: "/api/v1/comparisons?cursor=nope" });
    expect(bad.statusCode).toBe(400);
  });

  it("filters by whether the outcome changed", async () => {
    const list = async (query: string) => {
      const response = await t.app.inject({ url: `/api/v1/comparisons?${query}` });
      expect(response.statusCode, response.body).toBe(200);
      return json<Page>(response);
    };
    const ids = (page: Page) => page.items.map((c) => c.id);
    const emptyTrace = async (name: string) =>
      json<Trace>(
        await t.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          payload: { project: "p", agent: "a", name },
        }),
      );
    // Two runs without events have no outcome, so comparing them changes nothing; the five
    // comparisons of the recorded refund against an empty run all did.
    const [left, right] = [await emptyTrace("left"), await emptyTrace("right")];
    t.services.clock.advance(1000);
    const same = json<Comparison>(
      await t.app.inject({
        method: "POST",
        url: "/api/v1/comparisons",
        payload: { baseBranchId: left.rootBranchId, targetBranchId: right.rootBranchId },
      }),
    );
    expect(same.result.outcome.changed).toBe(false);

    expect(ids(await list(""))).toHaveLength(6);
    expect(ids(await list("outcome=same"))).toEqual([same.id]);
    const changed = await list("outcome=changed");
    expect(ids(changed).sort()).toEqual([...created].sort());
    expect(changed.items.every((c) => c.result.outcome.changed)).toBe(true);

    // The filter narrows the trace and branch filters, and pages like the unfiltered list.
    expect(ids(await list(`traceId=${traceId}&outcome=same`))).toEqual([]);
    expect(ids(await list(`traceId=${left.id}&outcome=same`))).toEqual([same.id]);
    expect(ids(await list(`branchId=${right.rootBranchId}&outcome=changed`))).toEqual([]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const suffix: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const page: Page = await list(`outcome=changed&limit=2${suffix}`);
      seen.push(...ids(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids(changed));

    const invalid = await t.app.inject({ url: "/api/v1/comparisons?outcome=different" });
    expect(invalid.statusCode).toBe(400);
  });

  it("exports the list as CSV with the same filters", async () => {
    const rowsOf = (body: string) => body.split("\r\n").filter((line) => line.length > 0);
    const listed = json<Page>(
      await t.app.inject({ url: `/api/v1/comparisons?traceId=${traceId}` }),
    ).items;
    expect(listed).toHaveLength(5);
    const response = await t.app.inject({
      url: `/api/v1/comparisons?traceId=${traceId}&format=csv&limit=2`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toContain("text/csv");
    expect(response.headers["content-disposition"]).toContain("shadow-comparisons.csv");
    expect(response.headers["x-shadow-truncated"]).toBe("false");
    const [header, ...rows] = rowsOf(response.body);
    expect(header).toBe(
      "id,createdAt,traceId,targetTraceId,baseBranchId,baseBranch,targetBranchId,targetBranch," +
        "outcome,baseOutcome,targetOutcome,policy,divergenceSequence,divergence," +
        "costDelta,tokensDelta,durationMsDelta,toolCallsDelta,stale",
    );
    // The CSV follows the cursors itself, newest first: `limit` only sizes the pages it reads.
    expect(rows.map((row) => row.split(",")[0])).toEqual(listed.map((c) => c.id));

    // Each row names both sides, says what changed and carries the deltas.
    const first = listed[0] as Comparison;
    const r = first.result;
    expect(first.targetTraceId).not.toBeNull();
    expect(r.outcome.changed).toBe(true);
    const start =
      `${first.id},${first.createdAt},${traceId},${first.targetTraceId},${first.baseBranchId},` +
      `${r.base.name},${first.targetBranchId},${r.target.name},changed,`;
    expect(rows[0]?.slice(0, start.length)).toBe(start);
    const m = r.metrics;
    // Neither branch was replayed since, so the comparison is current.
    const end = `,${m.totalEstimatedCost.delta},${m.totalTokens.delta},${m.durationMs.delta},${m.toolCalls.delta},false`;
    expect(rows[0]?.slice(-end.length)).toBe(end);

    // The outcome filter narrows the rows like it narrows the JSON list.
    const same = json<Page>(await t.app.inject({ url: "/api/v1/comparisons?outcome=same" })).items;
    const sameCsv = await t.app.inject({ url: "/api/v1/comparisons?outcome=same&format=csv" });
    expect(
      rowsOf(sameCsv.body)
        .slice(1)
        .map((row) => row.split(",")[0]),
    ).toEqual(same.map((c) => c.id));
    const none = await t.app.inject({
      url: `/api/v1/comparisons?traceId=${traceId}&outcome=same&format=csv`,
    });
    expect(rowsOf(none.body)).toHaveLength(1);

    const invalid = await t.app.inject({ url: "/api/v1/comparisons?format=xml" });
    expect(invalid.statusCode).toBe(400);
  });
});
