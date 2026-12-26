import type { Branch, Replay, ShadowEvent } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  findEvent,
  ingestRefundScenario,
  json,
  listAllEvents,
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

describe("replaying a branch that others were forked from", () => {
  it("is refused while a fork starts from its replayed events", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_forked_from", {});
    const fork = async (
      name: string,
      forkEvent: ShadowEvent,
      parentBranchId?: string,
    ): Promise<Branch> => {
      const forked = await t.app.inject({
        method: "POST",
        url: `/api/v1/traces/${scenario.traceId}/forks`,
        payload: {
          forkEventId: forkEvent.id,
          name,
          ...(parentBranchId ? { parentBranchId } : {}),
          overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
        },
      });
      expect(forked.statusCode, forked.body).toBe(201);
      return json<{ branch: Branch }>(forked).branch;
    };
    const replay = (branchId: string) =>
      t.app.inject({ method: "POST", url: `/api/v1/branches/${branchId}/replay` });
    /** Event ids of a branch: with what it inherits, or only what it holds itself. */
    const eventIds = async (branchId: string, inherited = true): Promise<string[]> =>
      (await listAllEvents(t, scenario.traceId, { branchId, inherited })).map((event) => event.id);
    const replaysOf = async (branchId: string): Promise<Replay[]> =>
      json<{ items: Replay[] }>(
        await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/replays` }),
      ).items.filter((r) => r.branchId === branchId);

    const parent = await fork(
      "parent",
      findEvent(scenario.rootEvents, "tool.request", "refund_order"),
    );
    expect((await replay(parent.id)).statusCode).toBe(201);
    const replayed = await listAllEvents(t, scenario.traceId, {
      branchId: parent.id,
      inherited: false,
    });

    // One fork starts from an event the parent's replay produced, the other from an event the
    // parent itself inherited from the recorded execution.
    const late = await fork("late", findEvent(replayed, "tool.request", "send_email"), parent.id);
    const early = await fork(
      "early",
      findEvent(scenario.rootEvents, "tool.request", "read_customer"),
      parent.id,
    );
    expect(late.forkSequence).toBeGreaterThan(parent.forkSequence ?? -1);
    expect(early.forkSequence).toBeLessThan(parent.forkSequence ?? -1);
    expect((await replay(late.id)).statusCode).toBe(201);
    const before = { parent: await eventIds(parent.id, false), late: await eventIds(late.id) };
    expect(before.parent).toContain(late.forkEventId);

    const refused = await replay(parent.id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(json<ErrorEnvelope>(refused).error).toMatchObject({
      code: "conflict",
      message: `branch ${parent.id} cannot be replayed again: a branch was forked from its replayed events (late); delete it first`,
      details: {
        branchId: parent.id,
        forks: [{ id: late.id, name: "late", forkSequence: late.forkSequence }],
      },
    });
    // Nothing was started or discarded: the fork still stands on the events it was made from.
    expect(await replaysOf(parent.id)).toHaveLength(1);
    expect(await eventIds(parent.id, false)).toEqual(before.parent);
    expect(await eventIds(late.id)).toEqual(before.late);
    expect(json<Branch>(await t.app.inject({ url: `/api/v1/branches/${parent.id}` })).status).toBe(
      "completed",
    );

    // Without that fork the parent can be replayed again. The fork from an inherited event does
    // not stand in the way, and nothing it is made of changes.
    const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/branches/${late.id}` });
    expect(deleted.statusCode, deleted.body).toBe(200);
    const earlyBefore = await eventIds(early.id);
    const again = await replay(parent.id);
    expect(again.statusCode, again.body).toBe(201);
    expect(await replaysOf(parent.id)).toHaveLength(2);
    expect(await eventIds(parent.id, false)).not.toContain(late.forkEventId);
    expect(await eventIds(early.id)).toEqual(earlyBefore);
  });
});
