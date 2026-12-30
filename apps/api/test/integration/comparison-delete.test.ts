import type { AuditEntry, Comparison } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  forkReplayCompare,
  ingestRefundScenario,
  json,
  type ErrorEnvelope,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});

afterAll(async () => {
  await t.close();
});

describe("DELETE /comparisons/:comparisonId", () => {
  it("deletes that comparison only, leaves the branches and audits what was compared", async () => {
    const scenario = await ingestRefundScenario(t, "trc_comparison_delete", {});
    const other = await ingestRefundScenario(t, "trc_comparison_delete_other", {
      seed: "trc_comparison_delete_other",
    });
    const forked = await forkReplayCompare(t, scenario, { name: "candidate" });
    const compare = async (baseBranchId: string, targetBranchId: string): Promise<Comparison> => {
      const response = await t.app.inject({
        method: "POST",
        url: "/api/v1/comparisons",
        payload: { baseBranchId, targetBranchId },
      });
      expect(response.statusCode, response.body).toBe(201);
      return json<Comparison>(response);
    };
    const listed = async (traceId: string): Promise<string[]> =>
      json<{ items: Comparison[] }>(
        await t.app.inject({ url: `/api/v1/comparisons?traceId=${traceId}` }),
      )
        .items.map((comparison) => comparison.id)
        .sort();
    // The same two branches compared again, and a comparison with another trace.
    const again = await compare(scenario.rootBranchId, forked.branch.id);
    const crossTrace = await compare(scenario.rootBranchId, other.rootBranchId);

    const removed = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/comparisons/${forked.comparison.id}`,
      headers: { "x-shadow-actor": "priya" },
    });
    expect(removed.statusCode, removed.body).toBe(204);
    expect(removed.body).toBe("");
    expect(
      (await t.app.inject({ url: `/api/v1/comparisons/${forked.comparison.id}` })).statusCode,
    ).toBe(404);
    expect(await listed(scenario.traceId)).toEqual([again.id, crossTrace.id].sort());
    // Both branches are still there, with their events.
    for (const branchId of [scenario.rootBranchId, forked.branch.id]) {
      expect((await t.app.inject({ url: `/api/v1/branches/${branchId}` })).statusCode).toBe(200);
    }

    const log = json<{ items: AuditEntry[] }>(
      await t.app.inject({
        url: `/api/v1/audit?traceId=${scenario.traceId}&action=comparison.deleted`,
      }),
    );
    expect(log.items).toHaveLength(1);
    expect(log.items[0]).toMatchObject({
      action: "comparison.deleted",
      actor: "priya",
      targetType: "comparison",
      targetId: forked.comparison.id,
      traceId: scenario.traceId,
      details: {
        baseBranchId: scenario.rootBranchId,
        targetBranchId: forked.branch.id,
        base: "main",
        target: "candidate",
        createdAt: forked.comparison.createdAt,
      },
    });

    // A comparison across traces leaves the lists of both.
    expect(await listed(other.traceId)).toEqual([crossTrace.id]);
    expect(
      (await t.app.inject({ method: "DELETE", url: `/api/v1/comparisons/${crossTrace.id}` }))
        .statusCode,
    ).toBe(204);
    expect(await listed(other.traceId)).toEqual([]);
    expect(await listed(scenario.traceId)).toEqual([again.id]);
  });

  it("answers 404 for a comparison that does not exist, and audits nothing", async () => {
    const scenario = await ingestRefundScenario(t, "trc_comparison_delete_twice", {
      seed: "trc_comparison_delete_twice",
    });
    const forked = await forkReplayCompare(t, scenario);
    const remove = (id: string) =>
      t.app.inject({ method: "DELETE", url: `/api/v1/comparisons/${id}` });
    expect((await remove(forked.comparison.id)).statusCode).toBe(204);
    const twice = await remove(forked.comparison.id);
    expect(twice.statusCode).toBe(404);
    expect(json<ErrorEnvelope>(twice).error.code).toBe("not_found");
    expect((await remove("cmp_does_not_exist")).statusCode).toBe(404);
    const log = json<{ items: AuditEntry[] }>(
      await t.app.inject({
        url: `/api/v1/audit?traceId=${scenario.traceId}&action=comparison.deleted`,
      }),
    );
    expect(log.items).toHaveLength(1);
  });
});
