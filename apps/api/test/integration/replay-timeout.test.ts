import type { AgentDefinition } from "@shadow/core";
import type { Branch, Replay, ShadowEvent } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/replay/registry.js";
import {
  createTestApp,
  findEvent,
  ingestRefundScenario,
  json,
  type ErrorEnvelope,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

/** Set to make the next `refund_order` call wait for it before it answers. */
let hold: Promise<void> | undefined;

beforeAll(async () => {
  // The refund agent, with a refund tool that can be kept from answering.
  const base = refundAgentDefinition as unknown as AgentDefinition;
  const registry = new AgentRegistry();
  registry.register({
    ...base,
    createAdapters: (options) => {
      const adapters = base.createAdapters(options);
      return {
        ...adapters,
        tools: {
          execute: async (call, ctx) => {
            if (call.tool === "refund_order" && hold) {
              const until = hold;
              hold = undefined;
              await until;
            }
            return adapters.tools.execute(call, ctx);
          },
        },
      };
    },
  });
  t = await createTestApp({ registry });
});

afterAll(async () => {
  await t.close();
});

describe("a replay whose agent program does not finish", () => {
  it("is abandoned as failed after the time limit, and the branch can be replayed again", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_timeout", {});
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      // A limit above the amount, so the replayed agent does call the refund tool.
      payload: {
        forkEventId: forkEvent.id,
        name: "stuck",
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 1000 }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const branchId = json<{ branch: Branch }>(forked).branch.id;
    const replay = () =>
      t.app.inject({ method: "POST", url: `/api/v1/branches/${branchId}/replay` });
    const branch = async (): Promise<Branch> =>
      json<Branch>(await t.app.inject({ url: `/api/v1/branches/${branchId}` }));
    const replays = async (): Promise<Replay[]> =>
      json<{ items: Replay[] }>(
        await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/replays` }),
      ).items;
    const ownEvents = async (): Promise<ShadowEvent[]> =>
      json<{ items: ShadowEvent[] }>(
        await t.app.inject({ url: `/api/v1/branches/${branchId}/events?limit=200` }),
      ).items.filter((event) => event.branchId === branchId);

    // The refund tool answers only when the test lets it, which is after the limit.
    let release = (): void => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.services.replayTimeoutMs = 150;
    const timedOut = await replay();
    expect(timedOut.statusCode, timedOut.body).toBe(504);
    expect(json<ErrorEnvelope>(timedOut).error).toMatchObject({
      code: "replay_timeout",
      message:
        "the agent program did not finish within 0.15 s (SHADOW_REPLAY_TIMEOUT_SECONDS); the replay was abandoned",
      details: { timeoutMs: 150 },
    });

    // Neither the replay nor the branch reads as in progress any more.
    expect((await branch()).status).toBe("failed");
    const [abandoned] = await replays();
    expect(abandoned).toMatchObject({ branchId, status: "failed" });
    expect(abandoned?.error).toBe(
      "the replay could not be run: the agent program did not finish within 0.15 s (SHADOW_REPLAY_TIMEOUT_SECONDS); the replay was abandoned",
    );
    expect(abandoned?.completedAt).not.toBeNull();
    const kept = (await ownEvents()).map((event) => event.id);

    // The program finishing after all changes nothing: nobody waits for it and nothing is stored.
    release();
    await sleep(100);
    expect((await ownEvents()).map((event) => event.id)).toEqual(kept);
    expect((await replays()).map((r) => r.status)).toEqual(["failed"]);
    expect((await branch()).status).toBe("failed");

    // The branch is free: with a program that answers, the next replay runs and is stored.
    t.services.replayTimeoutMs = 60_000;
    const again = await replay();
    expect(again.statusCode, again.body).toBe(201);
    expect(json<{ replay: Replay }>(again).replay.status).toBe("completed");
    expect((await branch()).status).not.toBe("replaying");
    expect((await ownEvents()).length).toBeGreaterThan(kept.length);
    expect((await replays()).map((r) => r.status)).toEqual(["failed", "completed"]);
  });

  it("is waited for without a limit when the limit is 0", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_no_timeout", {
      seed: "trc_replay_no_timeout",
    });
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      payload: {
        forkEventId: forkEvent.id,
        name: "slow",
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 1000 }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const branchId = json<{ branch: Branch }>(forked).branch.id;

    t.services.replayTimeoutMs = 0;
    hold = sleep(300);
    const slow = await t.app.inject({ method: "POST", url: `/api/v1/branches/${branchId}/replay` });
    expect(slow.statusCode, slow.body).toBe(201);
    expect(json<{ replay: Replay }>(slow).replay.status).toBe("completed");
  });
});
