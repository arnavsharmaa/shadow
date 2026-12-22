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
  type ErrorEnvelope,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

beforeAll(async () => {
  // The refund agent as a deployment would register it, with adapters that cannot start.
  const registry = new AgentRegistry();
  registry.register({
    ...(refundAgentDefinition as unknown as AgentDefinition),
    createAdapters: () => {
      throw new Error("REFUND_SERVICE_URL is not set");
    },
  });
  t = await createTestApp({ registry });
});

afterAll(async () => {
  await t.close();
});

describe("a replay that cannot be run", () => {
  it("is marked failed with the reason instead of staying in progress", async () => {
    const scenario = await ingestRefundScenario(t, "trc_replay_abandoned", {});
    const forkEvent = findEvent(scenario.rootEvents, "tool.request", "refund_order");
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks`,
      payload: {
        forkEventId: forkEvent.id,
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const { branch } = json<{ branch: Branch }>(forked);

    const replayed = await t.app.inject({
      method: "POST",
      url: `/api/v1/branches/${branch.id}/replay`,
    });
    expect(replayed.statusCode, replayed.body).toBe(500);
    expect(json<ErrorEnvelope>(replayed).error.code).toBe("internal_error");

    const listed = await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/replays` });
    const replays = json<{ items: Replay[] }>(listed).items;
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({
      branchId: branch.id,
      status: "failed",
      error: "the replay could not be run: REFUND_SERVICE_URL is not set",
    });
    expect(replays[0]?.completedAt).not.toBeNull();

    const after = await t.app.inject({ url: `/api/v1/branches/${branch.id}` });
    expect(json<Branch>(after).status).toBe("failed");
  });
});
