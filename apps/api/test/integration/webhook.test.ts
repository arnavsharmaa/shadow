import { recordExecution, type AgentDefinition } from "@shadow/core";
import type { Outcome } from "@shadow/schemas";
import { MockToolAdapter, RuleBasedPolicyAdapter, ScriptedModelAdapter } from "@shadow/testkit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebhook, type Notification } from "../../src/notify/webhook.js";
import { createLogger } from "../../src/logger.js";
import { createDefaultRegistry } from "../../src/replay/registry.js";
import {
  BASE_TIME,
  createTestApp,
  findEvent,
  ingestRefundScenario,
  json,
  type TestApp,
} from "../helpers.js";

const received: Notification[] = [];
let t: TestApp;

/** Calls different tools on its second run, so a deterministic replay cannot reproduce the prefix. */
let runs = 0;
const fickleAgent: AgentDefinition = {
  slug: "fickle-agent",
  name: "Fickle Agent",
  createAdapters: () => ({
    model: new ScriptedModelAdapter({}),
    tools: new MockToolAdapter({
      ping: () => ({ result: "pong" }),
      pong: () => ({ result: "ping" }),
      other: () => ({ result: "?" }),
    }),
    policies: new RuleBasedPolicyAdapter({}),
  }),
  async program(host): Promise<Outcome> {
    runs++;
    await host.tool({ name: runs === 1 ? "ping" : "other", arguments: {} });
    await host.tool({ name: "pong", arguments: {} });
    return { kind: "completed", label: "Done" };
  },
};

/** Its adapters cannot be created while `adaptersDown` is set, as when a service is gone. */
let adaptersDown = false;
const strandedAgent: AgentDefinition = {
  slug: "stranded-agent",
  name: "Stranded Agent",
  createAdapters: () => {
    if (adaptersDown) throw new Error("TOOL_SERVICE_URL is not set");
    return {
      model: new ScriptedModelAdapter({}),
      tools: new MockToolAdapter({ ping: () => ({ result: "pong" }) }),
      policies: new RuleBasedPolicyAdapter({}),
    };
  },
  async program(host): Promise<Outcome> {
    await host.tool({ name: "ping", arguments: {} });
    return { kind: "completed", label: "Done" };
  },
};

beforeAll(async () => {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    received.push(JSON.parse(String(init?.body)) as Notification);
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;
  const registry = createDefaultRegistry();
  registry.register(fickleAgent);
  registry.register(strandedAgent);
  t = await createTestApp({ registry });
  // Swap in a live webhook after construction so the service context stays otherwise standard.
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

describe("webhook on ingestion", () => {
  it("notifies once a root branch finishes with a policy violation", async () => {
    const scenario = await ingestRefundScenario(t, "trc_webhook");
    await t.services.webhook.settle();
    expect(received).toHaveLength(1);
    const [notification] = received;
    expect(notification).toMatchObject({
      type: "trace.finished",
      reason: "policy_violation",
      trace: {
        id: scenario.traceId,
        agentSlug: "refund-agent",
        projectSlug: "support-agent",
        status: "failed",
        outcome: { kind: "policy_violation" },
      },
    });
    expect(notification?.type === "trace.finished" ? notification.trace.completedAt : "").toMatch(
      /^2026-/,
    );
    const metrics = notification?.type === "trace.finished" ? notification.trace.metrics : null;
    expect(metrics?.toolCalls).toBeGreaterThan(0);
    expect(metrics?.modelCalls).toBeGreaterThan(0);
    expect(metrics?.durationMs).toBeGreaterThan(0);
    expect(typeof metrics?.estimatedCost).toBe("number");

    // A trace that completes normally does not match the policy_violations filter.
    const plain = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      payload: { project: "p", agent: "a", name: "plain" },
    });
    const { id } = plain.json() as { id: string };
    await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${id}/events`,
      payload: {
        events: [
          { eventType: "trace.started", name: "trace.started" },
          {
            eventType: "trace.completed",
            name: "trace.completed",
            output: { outcome: { kind: "completed", label: "Done" } },
          },
        ],
      },
    });
    await t.services.webhook.settle();
    expect(received).toHaveLength(1);
  });

  it("sends a test notification on request and reports how it went", async () => {
    received.length = 0;
    const tested = await t.app.inject({
      method: "POST",
      url: "/api/v1/webhook/test",
      headers: { "x-shadow-actor": "arnav" },
    });
    expect(tested.statusCode, tested.body).toBe(200);
    expect(
      json<{ delivered: boolean; status: number; error: null; format: string }>(tested),
    ).toMatchObject({
      delivered: true,
      status: 200,
      error: null,
      format: "json",
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "webhook.test" });
    const log = json<{ items: { action: string; actor: string; details: unknown }[] }>(
      await t.app.inject({ url: "/api/v1/audit?action=webhook.tested" }),
    );
    expect(log.items[0]).toMatchObject({
      actor: "arnav",
      details: { delivered: true, status: 200 },
    });

    // A receiver that rejects the delivery is reported, not retried, and nothing throws.
    const previous = t.services.webhook;
    t.services.webhook = createWebhook({
      config: {
        SHADOW_WEBHOOK_URL: "https://hooks.example.com/shadow",
        SHADOW_WEBHOOK_SECRET: "s3cret",
        SHADOW_WEBHOOK_EVENTS: "all",
        SHADOW_WEBHOOK_FORMAT: "slack",
      },
      logger: createLogger({ level: "silent" }),
      fetch: vi.fn(
        async () => new Response("no such hook", { status: 404 }),
      ) as unknown as typeof fetch,
    });
    try {
      const rejected = json<{ delivered: boolean; status: number; error: string; format: string }>(
        await t.app.inject({ method: "POST", url: "/api/v1/webhook/test" }),
      );
      expect(rejected).toMatchObject({ delivered: false, status: 404, format: "slack" });
      expect(rejected.error).toContain("404");
      expect(rejected.error).toContain("no such hook");
    } finally {
      t.services.webhook = previous;
    }

    // Without a webhook there is nothing to test.
    const plain = await createTestApp();
    try {
      const none = await plain.app.inject({ method: "POST", url: "/api/v1/webhook/test" });
      expect(none.statusCode).toBe(409);
    } finally {
      await plain.close();
    }
  });

  it("only notifies about the configured projects when SHADOW_WEBHOOK_PROJECTS is set", async () => {
    const seen: Notification[] = [];
    const previous = t.services.webhook;
    t.services.webhook = createWebhook({
      config: {
        SHADOW_WEBHOOK_URL: "https://hooks.example.com/shadow",
        SHADOW_WEBHOOK_SECRET: undefined,
        SHADOW_WEBHOOK_EVENTS: "all",
        SHADOW_WEBHOOK_PROJECTS: ["support-agent"],
      },
      logger: createLogger({ level: "silent" }),
      fetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as Notification);
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      const finish = async (project: string, name: string) => {
        const created = await t.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          payload: { project, agent: "a", name },
        });
        const { id } = created.json() as { id: string };
        await t.app.inject({
          method: "POST",
          url: `/api/v1/traces/${id}/events`,
          payload: {
            events: [
              { eventType: "trace.started", name: "trace.started" },
              {
                eventType: "trace.completed",
                name: "trace.completed",
                output: { outcome: { kind: "completed", label: "Done" } },
              },
            ],
          },
        });
        return id;
      };
      await finish("other-project", "elsewhere");
      const kept = await finish("support-agent", "in scope");
      await t.services.webhook.settle();
      expect(seen.map((n) => (n.type === "trace.finished" ? n.trace.id : n.type))).toEqual([kept]);
    } finally {
      t.services.webhook = previous;
    }
  });

  it("only notifies about traces carrying one of SHADOW_WEBHOOK_TAGS", async () => {
    const seen: Notification[] = [];
    const previous = t.services.webhook;
    t.services.webhook = createWebhook({
      config: {
        SHADOW_WEBHOOK_URL: "https://hooks.example.com/shadow",
        SHADOW_WEBHOOK_SECRET: undefined,
        SHADOW_WEBHOOK_EVENTS: "all",
        SHADOW_WEBHOOK_TAGS: ["prod", "canary"],
      },
      logger: createLogger({ level: "silent" }),
      fetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as Notification);
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });
    try {
      const finish = async (name: string, tags: string[]) => {
        const created = await t.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          payload: { project: "support-agent", agent: "a", name, tags },
        });
        const { id } = created.json() as { id: string };
        await t.app.inject({
          method: "POST",
          url: `/api/v1/traces/${id}/events`,
          payload: {
            events: [
              { eventType: "trace.started", name: "trace.started" },
              {
                eventType: "trace.completed",
                name: "trace.completed",
                output: { outcome: { kind: "completed", label: "Done" } },
              },
            ],
          },
        });
        return id;
      };
      await finish("staging run", ["staging"]);
      await finish("untagged run", []);
      const kept = await finish("production run", ["eu", "prod"]);
      await t.services.webhook.settle();
      expect(seen.map((n) => (n.type === "trace.finished" ? n.trace.id : n.type))).toEqual([kept]);
    } finally {
      t.services.webhook = previous;
    }
  });

  it("notifies when a replay fails, regardless of the event filter", async () => {
    const traceId = "trc_webhook_fickle";
    const recorded = await recordExecution({
      definition: fickleAgent,
      input: {},
      traceId,
      branchId: "br_webhook_fickle",
      traceName: "fickle run",
      seed: "fickle",
      startAt: BASE_TIME,
    });
    expect(recorded.status).toBe("completed");
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      payload: { id: traceId, project: "lab", agent: fickleAgent.slug, name: "fickle run" },
    });
    expect(created.statusCode).toBe(201);
    const ingested = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${traceId}/events`,
      payload: { events: recorded.events },
    });
    expect(ingested.statusCode).toBe(201);
    await t.services.webhook.settle();
    // A completed trace is outside the policy_violations filter.
    expect(received).toHaveLength(1);

    const forkEvent = findEvent(recorded.events, "tool.request", "pong");
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${traceId}/forks`,
      payload: {
        forkEventId: forkEvent.id,
        name: "what if pong said ping",
        overrides: [{ kind: "tool_result", tool: "pong", occurrence: 1, result: "ping!" }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const { branch } = json<{ branch: { id: string } }>(forked);
    const replayed = await t.app.inject({
      method: "POST",
      url: `/api/v1/branches/${branch.id}/replay`,
    });
    expect(replayed.statusCode, replayed.body).toBe(201);
    const { replay } = json<{ replay: { id: string; status: string; error: string | null } }>(
      replayed,
    );
    expect(replay.status).toBe("failed");
    await t.services.webhook.settle();
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({
      type: "replay.failed",
      replay: { id: replay.id, mode: "deterministic", error: replay.error },
      trace: { id: traceId, name: "fickle run", projectSlug: "lab", agentSlug: "fickle-agent" },
      branch: { id: branch.id, name: "what if pong said ping" },
    });
    expect(replay.error).toContain("could not reproduce");
  });

  it("notifies when a replay could not be run at all", async () => {
    const traceId = "trc_webhook_stranded";
    const recorded = await recordExecution({
      definition: strandedAgent,
      input: {},
      traceId,
      branchId: "br_webhook_stranded",
      traceName: "stranded run",
      seed: "stranded",
      startAt: BASE_TIME,
    });
    expect(recorded.status).toBe("completed");
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      payload: { id: traceId, project: "lab", agent: strandedAgent.slug, name: "stranded run" },
    });
    expect(created.statusCode).toBe(201);
    const ingested = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${traceId}/events`,
      payload: { events: recorded.events },
    });
    expect(ingested.statusCode).toBe(201);
    const forked = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${traceId}/forks`,
      payload: {
        forkEventId: findEvent(recorded.events, "tool.request", "ping").id,
        name: "tools gone",
        overrides: [{ kind: "tool_result", tool: "ping", occurrence: 1, result: "pong!" }],
      },
    });
    expect(forked.statusCode, forked.body).toBe(201);
    const { branch } = json<{ branch: { id: string } }>(forked);
    await t.services.webhook.settle();
    const before = received.length;

    adaptersDown = true;
    try {
      const replayed = await t.app.inject({
        method: "POST",
        url: `/api/v1/branches/${branch.id}/replay`,
      });
      expect(replayed.statusCode, replayed.body).toBe(500);
    } finally {
      adaptersDown = false;
    }
    const listed = await t.app.inject({ url: `/api/v1/traces/${traceId}/replays` });
    const [replay] = json<{ items: { id: string; status: string; completedAt: string }[] }>(
      listed,
    ).items;
    expect(replay?.status).toBe("failed");

    await t.services.webhook.settle();
    expect(received.slice(before)).toEqual([
      expect.objectContaining({
        type: "replay.failed",
        replay: {
          id: replay?.id,
          mode: "deterministic",
          error: "the replay could not be run: TOOL_SERVICE_URL is not set",
          startedAt: expect.any(String) as string,
          completedAt: replay?.completedAt,
        },
        trace: {
          id: traceId,
          name: "stranded run",
          projectSlug: "lab",
          agentSlug: "stranded-agent",
        },
        branch: { id: branch.id, name: "tools gone" },
      }),
    ]);
  });
});
