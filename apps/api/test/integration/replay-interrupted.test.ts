import type { Branch, Replay } from "@shadow/schemas";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { branches, replays } from "../../src/db/schema.js";
import { failInterruptedReplays } from "../../src/services/branches.js";
import {
  BASE_TIME,
  createTestApp,
  findEvent,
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

describe("replays an API restart interrupted", () => {
  it("are marked failed with their branches, and finished ones are left alone", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_interrupted", {});
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const fork = async (name: string, refundLimit: number): Promise<Branch> => {
      const forked = await t.app.inject({
        method: "POST",
        url: `/api/v1/traces/${scenario.traceId}/forks`,
        payload: {
          forkEventId: forkEvent.id,
          name,
          overrides: [{ kind: "context", op: "set", key: "refundLimit", value: refundLimit }],
        },
      });
      expect(forked.statusCode, forked.body).toBe(201);
      return json<{ branch: Branch }>(forked).branch;
    };
    const replay = (branchId: string) =>
      t.app.inject({ method: "POST", url: `/api/v1/branches/${branchId}/replay` });
    const listReplays = async (): Promise<Replay[]> =>
      json<{ items: Replay[] }>(
        await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/replays` }),
      ).items;
    const getBranch = async (branchId: string): Promise<Branch> =>
      json<Branch>(await t.app.inject({ url: `/api/v1/branches/${branchId}` }));

    const finished = await fork("finished", 100);
    const finishedReplay = await replay(finished.id);
    expect(finishedReplay.statusCode, finishedReplay.body).toBe(201);
    const before = await getBranch(finished.id);
    expect(await failInterruptedReplays(t.services)).toBe(0);

    // What the database holds when the process stops in the middle of a replay.
    const cut = await fork("cut short", 150);
    await t.handle.db.update(branches).set({ status: "replaying" }).where(eq(branches.id, cut.id));
    await t.handle.db.insert(replays).values({
      id: "rpl_interrupted",
      traceId: scenario.traceId,
      branchId: cut.id,
      forkId: cut.forkId,
      mode: "deterministic",
      status: "running",
      startedAt: BASE_TIME,
      metadata: { agent: "refund-agent" },
    });

    expect(await failInterruptedReplays(t.services)).toBe(1);
    const interrupted = (await listReplays()).find((r) => r.id === "rpl_interrupted");
    expect(interrupted).toMatchObject({
      branchId: cut.id,
      status: "failed",
      error: "interrupted by an API restart",
      eventCount: 0,
    });
    expect(interrupted?.completedAt).not.toBeNull();
    expect((await getBranch(cut.id)).status).toBe("failed");

    // The replay that had finished, and its branch, read as they did.
    expect(await getBranch(finished.id)).toEqual(before);
    expect((await listReplays()).filter((r) => r.status === "completed")).toHaveLength(1);
    // Nothing is left to mark the second time.
    expect(await failInterruptedReplays(t.services)).toBe(0);

    // The branch is free again.
    const again = await replay(cut.id);
    expect(again.statusCode, again.body).toBe(201);
    expect(json<{ replay: Replay }>(again).replay.status).toBe("completed");
    expect(await getBranch(cut.id)).toMatchObject({ status: before.status });
    expect(before.status).toBe("completed");
  });
});
