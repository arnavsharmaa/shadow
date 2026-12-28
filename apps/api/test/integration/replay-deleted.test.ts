import type { AgentDefinition } from "@shadow/core";
import type { Branch, Replay } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.js";
import { createWebhook, type Notification } from "../../src/notify/webhook.js";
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
const received: Notification[] = [];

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
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    received.push(JSON.parse(String(init?.body)) as Notification);
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  t.services.webhook = createWebhook({
    config: {
      SHADOW_WEBHOOK_URL: "https://hooks.example.com/shadow",
      SHADOW_WEBHOOK_SECRET: undefined,
      SHADOW_WEBHOOK_EVENTS: "policy_violations",
    },
    logger: createLogger({ level: "silent" }),
    fetch: fetchImpl,
  });
});

afterAll(async () => {
  await t.close();
});

/**
 * Forks the refund trace, starts the fork's replay and runs `meanwhile` while the replay is held
 * inside the refund tool. Answers the fork and how its replay request ended.
 */
async function replayWhile(traceId: string, meanwhile: (branch: Branch) => Promise<void>) {
  // Seeded by the trace, so that each test records events of its own.
  const scenario = await ingestRefundScenario(t, traceId, { seed: traceId });
  const forked = await t.app.inject({
    method: "POST",
    url: `/api/v1/traces/${traceId}/forks`,
    // A limit above the amount, so the replayed agent does call the refund tool.
    payload: {
      forkEventId: findEvent(scenario.rootEvents, "tool.request", "refund_order").id,
      overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 1000 }],
    },
  });
  expect(forked.statusCode, forked.body).toBe(201);
  const { branch } = json<{ branch: Branch }>(forked);
  let release = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    release = resolve;
  });
  const began = new Promise<void>((resolve) => {
    pause = { began: resolve, until };
  });
  const replay = t.app
    .inject({ method: "POST", url: `/api/v1/branches/${branch.id}/replay` })
    .then((response) => response);
  await began;
  await meanwhile(branch);
  release();
  return { branch, response: await replay };
}

describe("a replay whose branch is deleted while it runs", () => {
  it("answers 409 for a deleted branch and keeps nothing of the replay", async () => {
    const traceId = "trc_replay_deleted_branch";
    const { branch, response } = await replayWhile(traceId, async (busy) => {
      const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/branches/${busy.id}` });
      expect(deleted.statusCode, deleted.body).toBe(200);
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(json<ErrorEnvelope>(response).error).toMatchObject({
      code: "conflict",
      message: `branch ${branch.id} was deleted while it was being replayed`,
      details: { branchId: branch.id },
    });

    // The deletion stands: the trace has its recorded branch only, and no replay or event of
    // the fork is left behind.
    const detail = await t.app.inject({ url: `/api/v1/traces/${traceId}` });
    expect(json<{ branches: Branch[] }>(detail).branches.map((b) => b.name)).toEqual(["main"]);
    const replays = await t.app.inject({ url: `/api/v1/traces/${traceId}/replays` });
    expect(json<{ items: Replay[] }>(replays).items).toEqual([]);
    expect((await t.app.inject({ url: `/api/v1/branches/${branch.id}` })).statusCode).toBe(404);
  });

  it("answers 409 when the whole trace is deleted", async () => {
    const traceId = "trc_replay_deleted_trace";
    const { branch, response } = await replayWhile(traceId, async () => {
      const deleted = await t.app.inject({ method: "DELETE", url: `/api/v1/traces/${traceId}` });
      expect(deleted.statusCode, deleted.body).toBe(204);
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(json<ErrorEnvelope>(response).error.message).toBe(
      `branch ${branch.id} was deleted while it was being replayed`,
    );
    expect((await t.app.inject({ url: `/api/v1/traces/${traceId}` })).statusCode).toBe(404);
  });

  it("is not reported as a failed replay", async () => {
    await t.services.webhook.settle();
    expect(received.filter((n) => n.type === "replay.failed")).toEqual([]);
    const metrics = await t.app.inject({ url: "/metrics" });
    expect(metrics.body).not.toMatch(/shadow_replays_total\{[^}]*status="failed"[^}]*\} [1-9]/);
  });
});
