import type { Branch, Comparison } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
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

/** Lets the clock move on, so that what comes next is later to the millisecond. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("comparisons of a branch that was replayed again", () => {
  it("are marked stale, and only those made before the replay", async () => {
    const scenario = await ingestRefundScenario(t, "trc_comparison_stale", {});
    const other = await ingestRefundScenario(t, "trc_comparison_stale_other", {
      seed: "trc_comparison_stale_other",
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
    const get = async (id: string): Promise<Comparison> =>
      json<Comparison>(await t.app.inject({ url: `/api/v1/comparisons/${id}` }));
    const staleIn = async (traceId: string): Promise<Record<string, boolean | undefined>> =>
      Object.fromEntries(
        json<{ items: Comparison[] }>(
          await t.app.inject({ url: `/api/v1/comparisons?traceId=${traceId}` }),
        ).items.map((comparison) => [comparison.id, comparison.stale]),
      );

    const again = await forkReplayCompare(t, scenario, { name: "replayed-again" });
    const steady = await forkReplayCompare(t, scenario, { name: "steady" });
    // The branch on the base side, and on the far side of a comparison made from another trace.
    const asBase = await compare(again.branch.id, steady.branch.id);
    const crossTrace = await compare(other.rootBranchId, again.branch.id);
    const recorded = await compare(scenario.rootBranchId, other.rootBranchId);
    const before = [again.comparison, steady.comparison, asBase, crossTrace, recorded];
    // A comparison is current when it is made, and says so.
    expect(before.map((comparison) => comparison.stale)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(await staleIn(scenario.traceId)).toEqual(
      Object.fromEntries(before.map((comparison) => [comparison.id, false])),
    );

    await tick();
    const replayed = await t.app.inject({
      method: "POST",
      url: `/api/v1/branches/${again.branch.id}/replay`,
    });
    expect(replayed.statusCode, replayed.body).toBe(201);
    expect(json<{ branch: Branch }>(replayed).branch.id).toBe(again.branch.id);
    await tick();
    const fresh = await compare(scenario.rootBranchId, again.branch.id);
    expect(fresh.stale).toBe(false);

    expect(await staleIn(scenario.traceId)).toEqual({
      [again.comparison.id]: true,
      [asBase.id]: true,
      [crossTrace.id]: true,
      [steady.comparison.id]: false,
      [recorded.id]: false,
      [fresh.id]: false,
    });
    expect(await staleIn(other.traceId)).toEqual({ [crossTrace.id]: true, [recorded.id]: false });
    expect((await get(again.comparison.id)).stale).toBe(true);
    expect((await get(steady.comparison.id)).stale).toBe(false);
    expect((await get(fresh.id)).stale).toBe(false);
    // Apart from the mark, the stored comparison is what it was.
    expect(await get(again.comparison.id)).toEqual({ ...again.comparison, stale: true });

    // The CSV export says so in its last column.
    const csv = await t.app.inject({
      url: `/api/v1/comparisons?traceId=${scenario.traceId}&format=csv`,
    });
    const lines = csv.body.trim().split("\r\n");
    expect(lines[0]?.split(",").at(-1)).toBe("stale");
    const marks = Object.fromEntries(
      lines.slice(1).map((line) => [line.split(",")[0], line.split(",").at(-1)]),
    );
    expect(marks[again.comparison.id]).toBe("true");
    expect(marks[steady.comparison.id]).toBe("false");
    expect(marks[fresh.id]).toBe("false");

    // An export of the trace does not carry the mark: it is not part of the comparison.
    const exported = json<{ comparisons: Comparison[] }>(
      await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/export` }),
    );
    expect(exported.comparisons.length).toBeGreaterThan(0);
    expect(exported.comparisons.every((comparison) => !("stale" in comparison))).toBe(true);
  });
});
