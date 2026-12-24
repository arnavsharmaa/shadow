import type { AgentDefinition } from "@shadow/core";
import type { Branch, Replay } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/replay/registry.js";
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

/** Set to make the next `refund_order` call wait: it reports that it began, then waits. */
let pause: { began: () => void; until: Promise<void> } | undefined;

beforeAll(async () => {
  // The refund agent, with a refund tool that can be held in the middle of a replay.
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
            if (call.tool === "refund_order" && pause) {
              const { began, until } = pause;
              pause = undefined;
              began();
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

describe("a replay asked for while the branch is being replayed", () => {
  it("answers 409 and leaves the running replay alone", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_concurrent", {});
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const fork = async (name: string): Promise<Branch> => {
      const forked = await t.app.inject({
        method: "POST",
        url: `/api/v1/traces/${scenario.traceId}/forks`,
        // A limit above the amount, so the replayed agent does call the refund tool.
        payload: {
          forkEventId: forkEvent.id,
          name,
          overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 1000 }],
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
    const ownEvents = async (branchId: string): Promise<string[]> =>
      (await listAllEvents(t, scenario.traceId, { branchId, inherited: false })).map(
        (event) => event.id,
      );

    const busy = await fork("busy");
    const other = await fork("other");

    // Start a replay and hold it inside the refund tool.
    let release = (): void => undefined;
    const until = new Promise<void>((resolve) => {
      release = resolve;
    });
    const began = new Promise<void>((resolve) => {
      pause = { began: resolve, until };
    });
    const first = replay(busy.id).then((response) => response);
    await began;
    expect((await getBranch(busy.id)).status).toBe("replaying");

    const second = await replay(busy.id);
    expect(second.statusCode, second.body).toBe(409);
    expect(json<ErrorEnvelope>(second).error).toMatchObject({
      code: "conflict",
      message: `branch ${busy.id} is already being replayed`,
      details: { branchId: busy.id, status: "replaying" },
    });
    // The refused request started nothing and discarded nothing.
    expect((await listReplays()).map((r) => [r.branchId, r.status])).toEqual([
      [busy.id, "running"],
    ]);

    // Another branch of the trace is not held up.
    const elsewhere = await replay(other.id);
    expect(elsewhere.statusCode, elsewhere.body).toBe(201);

    release();
    const finished = await first;
    expect(finished.statusCode, finished.body).toBe(201);
    const { replay: done, branch: after } = json<{ replay: Replay; branch: Branch }>(finished);
    expect(done.status).toBe("completed");
    // The branch ends as the replayed program ended, as it does for the branch replayed alone.
    expect(after.status).not.toBe("replaying");
    expect(after.status).toBe(json<{ branch: Branch }>(elsewhere).branch.status);
    expect((await getBranch(busy.id)).status).toBe(after.status);
    const held = await ownEvents(busy.id);
    expect(held).toHaveLength(done.eventCount + 1);

    // Once it has finished the branch can be replayed again, which replaces its events.
    const again = await replay(busy.id);
    expect(again.statusCode, again.body).toBe(201);
    expect(await ownEvents(busy.id)).toHaveLength(held.length);
    expect((await listReplays()).filter((r) => r.branchId === busy.id)).toHaveLength(2);
  });
});
