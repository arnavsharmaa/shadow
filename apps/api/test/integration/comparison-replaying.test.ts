import type { AgentDefinition } from "@shadow/core";
import type { Branch, Comparison } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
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

describe("a comparison asked for while a branch is being replayed", () => {
  it("answers 409 and stores nothing, on either side", async () => {
    const scenario = await ingestRefundScenario(t, "trc_compare_replaying", {});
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
    const compare = (baseBranchId: string, targetBranchId: string) =>
      t.app.inject({
        method: "POST",
        url: "/api/v1/comparisons",
        payload: { baseBranchId, targetBranchId },
      });
    const stored = async (): Promise<Comparison[]> =>
      json<{ items: Comparison[] }>(
        await t.app.inject({ url: `/api/v1/comparisons?traceId=${scenario.traceId}` }),
      ).items;

    const busy = await fork("busy");
    const settled = await fork("settled");
    expect((await replay(settled.id)).statusCode).toBe(201);
    // What comparing the replayed fork with the original looks like.
    const reference = await compare(scenario.rootBranchId, settled.id);
    expect(reference.statusCode, reference.body).toBe(201);
    const expected = json<Comparison>(reference).result;

    // Start a replay and hold it inside the refund tool.
    let release = (): void => undefined;
    const until = new Promise<void>((resolve) => {
      release = resolve;
    });
    const began = new Promise<void>((resolve) => {
      pause = { began: resolve, until };
    });
    const running = replay(busy.id).then((response) => response);
    await began;

    for (const [baseBranchId, targetBranchId] of [
      [scenario.rootBranchId, busy.id],
      [busy.id, scenario.rootBranchId],
      [settled.id, busy.id],
    ] as const) {
      const refused = await compare(baseBranchId, targetBranchId);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(json<ErrorEnvelope>(refused).error).toMatchObject({
        code: "conflict",
        message: `branch ${busy.id} is being replayed; compare it once the replay has finished`,
        details: { branchId: busy.id, status: "replaying" },
      });
    }
    expect((await stored()).map((comparison) => comparison.id)).toEqual([
      json<Comparison>(reference).id,
    ]);
    // Branches that are not being replayed are compared as ever.
    const meanwhile = await compare(settled.id, scenario.rootBranchId);
    expect(meanwhile.statusCode, meanwhile.body).toBe(201);

    release();
    expect((await running).statusCode).toBe(201);

    // Once the replay has finished the comparison is made, and it is about the replayed events.
    const after = await compare(scenario.rootBranchId, busy.id);
    expect(after.statusCode, after.body).toBe(201);
    const result = json<Comparison>(after).result;
    expect(result.outcome).toEqual(expected.outcome);
    expect(result.metrics.toolCalls).toEqual(expected.metrics.toolCalls);
    expect(result.firstDivergence?.sequence).toBe(expected.firstDivergence?.sequence);
    expect(await stored()).toHaveLength(3);
  });
});
