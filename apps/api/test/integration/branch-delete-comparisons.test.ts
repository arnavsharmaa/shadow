import type { Branch, Comparison } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  findEvent,
  forkReplayCompare,
  ingestRefundScenario,
  json,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});

afterAll(async () => {
  await t.close();
});

describe("deleting a branch", () => {
  it("deletes the comparisons made with it and with its descendants, and no others", async () => {
    const scenario = await ingestRefundScenario(t, "trc_branch_delete_cmp", {});
    const other = await ingestRefundScenario(t, "trc_branch_delete_cmp_other", {
      seed: "trc_branch_delete_cmp_other",
    });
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

    const kept = await forkReplayCompare(t, scenario, { name: "kept" });
    const gone = await forkReplayCompare(t, scenario, { name: "gone" });
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      payload: {
        forkEventId: findEvent(scenario.rootEvents, "tool.request", "read_customer").id,
        parentBranchId: gone.branch.id,
        name: "child of gone",
        overrides: [],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const child = json<{ branch: Branch }>(forked).branch;

    // The deleted branch as the target, as the base, from another trace, and through its child.
    const asBase = await compare(gone.branch.id, kept.branch.id);
    const crossTrace = await compare(other.rootBranchId, gone.branch.id);
    const withChild = await compare(scenario.rootBranchId, child.id);
    // Comparisons that have nothing to do with it.
    const unrelated = await compare(other.rootBranchId, kept.branch.id);
    const removed = [gone.comparison.id, asBase.id, crossTrace.id, withChild.id];
    expect(await listed(scenario.traceId)).toEqual(
      [kept.comparison.id, unrelated.id, ...removed].sort(),
    );
    expect(await listed(other.traceId)).toEqual([crossTrace.id, unrelated.id].sort());

    const deleted = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/branches/${gone.branch.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(json<{ deleted: string[]; comparisons: number }>(deleted)).toEqual({
      deleted: [gone.branch.id, child.id],
      comparisons: 4,
    });

    expect(await listed(scenario.traceId)).toEqual([kept.comparison.id, unrelated.id].sort());
    expect(await listed(other.traceId)).toEqual([unrelated.id]);
    for (const id of removed) {
      expect((await t.app.inject({ url: `/api/v1/comparisons/${id}` })).statusCode, id).toBe(404);
    }
    expect(
      (await t.app.inject({ url: `/api/v1/comparisons/${kept.comparison.id}` })).statusCode,
    ).toBe(200);
    expect(
      json<{ items: Comparison[] }>(
        await t.app.inject({ url: `/api/v1/comparisons?branchId=${gone.branch.id}` }),
      ).items,
    ).toEqual([]);
  });

  it("says that nothing was compared when the branch was in no comparison", async () => {
    const scenario = await ingestRefundScenario(t, "trc_branch_delete_plain", {
      seed: "trc_branch_delete_plain",
    });
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      payload: {
        forkEventId: findEvent(scenario.rootEvents, "tool.request", "refund_order").id,
        overrides: [],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const branch = json<{ branch: Branch }>(forked).branch;
    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/branches/${branch.id}` });
    expect(json<{ deleted: string[]; comparisons: number }>(deleted)).toEqual({
      deleted: [branch.id],
      comparisons: 0,
    });
  });
});
