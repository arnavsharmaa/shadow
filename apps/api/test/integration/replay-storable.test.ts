import type { AgentDefinition } from "@shadow/core";
import type { Branch, Replay } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/replay/registry.js";
import {
  createTestApp,
  findEvent,
  ingestRefundScenario,
  json,
  listAllEvents,
  type TestApp,
} from "../helpers.js";

let t: TestApp | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** The refund agent, except that its `refund_order` tool answers with `receipt`. */
function registryWithReceipt(receipt: string): AgentRegistry {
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
            const result = await adapters.tools.execute(call, ctx);
            return call.tool === "refund_order" ? { ...result, result: { receipt } } : result;
          },
        },
      };
    },
  });
  return registry;
}

describe("a replay whose tool returns text the database cannot keep", () => {
  it.each([
    ["a NUL character", "PK\u0000receipt", "PK\uFFFDreceipt"],
    ["half an emoji", "refunded \ud83d", "refunded \uFFFD"],
  ])("completes and stores %s as U+FFFD", async (_what, receipt, stored) => {
    t = await createTestApp({ registry: registryWithReceipt(receipt) });
    const scenario = await ingestRefundScenario(t, "trc_replay_storable", {});
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      // A limit above the amount, so the replayed agent does call the tool.
      payload: {
        forkEventId: forkEvent.id,
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 1000 }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const { branch } = json<{ branch: Branch }>(forked);

    const replayed = await t.app.inject({
      method: "POST",
      url: `/api/v1/branches/${branch.id}/replay`,
    });
    expect(replayed.statusCode, replayed.body).toBe(201);
    expect(json<{ replay: Replay }>(replayed).replay.status).toBe("completed");

    const own = await listAllEvents(t, scenario.traceId, { branchId: branch.id, inherited: false });
    const response = findEvent(own, "tool.response", "refund_order");
    expect(JSON.stringify(response)).toContain(JSON.stringify({ receipt: stored }));
    expect(JSON.stringify(own)).not.toContain("\\u0000");
  });
});
