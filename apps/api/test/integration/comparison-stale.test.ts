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

  it("can be listed on their own, page by page, and so can the current ones", async () => {
    const scenario = await ingestRefundScenario(t, "trc_comparison_stale_filter", {
      seed: "trc_comparison_stale_filter",
    });
    const compare = async (targetBranchId: string): Promise<string> => {
      const response = await t.app.inject({
        method: "POST",
        url: "/api/v1/comparisons",
        payload: { baseBranchId: scenario.rootBranchId, targetBranchId },
      });
      expect(response.statusCode, response.body).toBe(201);
      return json<Comparison>(response).id;
    };
    const forked = await forkReplayCompare(t, scenario, { name: "replayed-twice" });
    const steady = await forkReplayCompare(t, scenario, { name: "replayed-once" });
    const overtaken = [forked.comparison.id, await compare(forked.branch.id)];
    overtaken.push(await compare(forked.branch.id));
    await tick();
    expect(
      (await t.app.inject({ method: "POST", url: `/api/v1/branches/${forked.branch.id}/replay` }))
        .statusCode,
    ).toBe(201);
    await tick();
    const current = [steady.comparison.id, await compare(forked.branch.id)];

    const list = async (
      query: string,
    ): Promise<{ items: Comparison[]; nextCursor: string | null }> =>
      json(await t.app.inject({ url: `/api/v1/comparisons?traceId=${scenario.traceId}${query}` }));
    const ids = (items: Comparison[]) => items.map((comparison) => comparison.id).sort();
    const stale = await list("&stale=true");
    expect(ids(stale.items)).toEqual([...overtaken].sort());
    expect(stale.items.every((comparison) => comparison.stale === true)).toBe(true);
    const fresh = await list("&stale=false");
    expect(ids(fresh.items)).toEqual([...current].sort());
    expect(fresh.items.every((comparison) => comparison.stale === false)).toBe(true);
    expect((await list("")).items).toHaveLength(5);

    // The filter is applied before the page is cut, so every page is full and none is skipped.
    const paged: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await list(`&stale=true&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      paged.push(...page.items.map((comparison) => comparison.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 5);
    expect(pages).toBe(2);
    expect([...paged].sort()).toEqual([...overtaken].sort());

    // It combines with the other filters, and narrows the CSV export too.
    expect(ids((await list(`&stale=true&branchId=${steady.branch.id}`)).items)).toEqual([]);
    expect(ids((await list(`&stale=false&branchId=${forked.branch.id}`)).items)).toEqual([
      current[1],
    ]);
    const csv = await t.app.inject({
      url: `/api/v1/comparisons?traceId=${scenario.traceId}&stale=true&format=csv`,
    });
    expect(
      csv.body
        .trim()
        .split("\r\n")
        .slice(1)
        .map((line) => line.split(",")[0])
        .sort(),
    ).toEqual([...overtaken].sort());
    const invalid = await t.app.inject({ url: "/api/v1/comparisons?stale=maybe" });
    expect(invalid.statusCode).toBe(400);
  });
});
