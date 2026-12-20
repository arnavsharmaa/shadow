import type { Trace } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  ingestEvent,
  ingestRefundScenario,
  json,
  listAllEvents,
  type ErrorEnvelope,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

/** An events batch whose one payload brings the whole body to `depth` levels. */
function batchOfDepth(depth: number): string {
  // The body, its `events`, the event and its payload are four levels by themselves.
  const inner = depth - 4;
  return `{"events":[{"eventType":"tool.completed","name":"lookup","payload":{"output":${"[".repeat(inner)}${"]".repeat(inner)}}}]}`;
}

async function post(url: string, body: string) {
  return t.app.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/json" },
    payload: body,
  });
}

beforeAll(async () => {
  t = await createTestApp();
  await ingestRefundScenario(t, "trc_input", {});
});

afterAll(async () => {
  await t.close();
});

/** Requests whose query or path carries a NUL character, with the value that does. */
const WITH_NUL: [url: string, path: string][] = [
  ["/api/v1/audit?actor=%00", "/actor"],
  ["/api/v1/audit?action=key%00.*", "/action"],
  ["/api/v1/audit/summary?targetId=a%00", "/targetId"],
  ["/api/v1/traces?q=refund%00", "/q"],
  ["/api/v1/traces?tag=vip&tag=%00", "/tag"],
  ["/api/v1/traces?meta=tier%00%3Dgold", "/meta"],
  ["/api/v1/traces/summary?groupBy=tag&agent=%00", "/agent"],
  ["/api/v1/traces/facets?project=%00", "/project"],
  ["/api/v1/traces/trc_input/events?name=%00", "/name"],
  ["/api/v1/traces/trc_input/events?eventType=tool.request%00", "/eventType"],
  ["/api/v1/collections/col_%00", "/collection"],
  ["/api/v1/keys?project=%00", "/project"],
  ["/api/v1/stats/overview?collection=%00", "/collection"],
  ["/api/v1/stats/agents?project=%00", "/project"],
  ["/api/v1/stats/tools?outcome=%00", "/outcome"],
  ["/api/v1/stats/agents/refund%00agent/timeseries", "/agentSlug"],
  ["/api/v1/agents?projectId=%00", "/projectId"],
];

describe("NUL characters in the address", () => {
  it.each(WITH_NUL)("%s answers 400 instead of failing in the database", async (url, path) => {
    const response = await t.app.inject({ url });
    expect(response.statusCode, response.body).toBe(400);
    expect(json<ErrorEnvelope>(response).error).toMatchObject({
      code: "validation_error",
      details: [{ path, message: "must not contain the NUL character (U+0000)" }],
    });
  });

  it("names every value that carries one", async () => {
    const response = await t.app.inject({ url: "/api/v1/audit?actor=%00&targetType=%00&limit=5" });
    expect(response.statusCode).toBe(400);
    expect(json<ErrorEnvelope>(response).error.details).toEqual([
      { path: "/actor", message: "must not contain the NUL character (U+0000)" },
      { path: "/targetType", message: "must not contain the NUL character (U+0000)" },
    ]);
  });

  it("leaves requests without one alone", async () => {
    for (const url of [
      "/api/v1/audit?actor=nobody",
      "/api/v1/traces?q=%2500",
      "/api/v1/traces/trc_input/events?name=refund_order",
    ]) {
      const response = await t.app.inject({ url });
      expect(response.statusCode, response.body).toBe(200);
    }
  });
});

describe("deeply nested bodies", () => {
  it("stores a batch at the limit and reads it back", async () => {
    const response = await post("/api/v1/traces/trc_input/events", batchOfDepth(256));
    expect(response.statusCode, response.body).toBe(201);
    const listed = await t.app.inject({ url: "/api/v1/traces/trc_input/events?name=lookup" });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).toContain("[".repeat(252));
    const state = await t.app.inject({ url: "/api/v1/traces/trc_input/tree" });
    expect(state.statusCode, state.body.slice(0, 200)).toBe(200);
  });

  it.each([257, 3000, 100_000])("answers 400 for %d levels", async (depth) => {
    const response = await post("/api/v1/traces/trc_input/events", batchOfDepth(depth));
    expect(response.statusCode, response.body).toBe(400);
    expect(json<ErrorEnvelope>(response).error).toMatchObject({
      code: "validation_error",
      details: [{ path: "/", message: "must not nest deeper than 256 levels" }],
    });
  });

  it("answers 400 on other routes as well", async () => {
    const metadata = `${"[".repeat(3000)}${"]".repeat(3000)}`;
    const response = await post(
      "/api/v1/traces",
      `{"project":"p","agent":"a","name":"deep","metadata":{"k":${metadata}}}`,
    );
    expect(response.statusCode, response.body).toBe(400);
    expect(json<ErrorEnvelope>(response).error.code).toBe("validation_error");
  });
});

describe("text the database cannot keep", () => {
  /** A trace of its own, so the events of this test are all it has. */
  async function newTrace(body: Record<string, unknown>): Promise<Trace> {
    const response = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      payload: { project: "input", agent: "input-agent", ...body },
    });
    expect(response.statusCode, response.body).toBe(201);
    return json<Trace>(response);
  }

  it("records events whose text has a NUL character or half an emoji", async () => {
    const trace = await newTrace({ name: "binary tool output" });
    const response = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${trace.id}/events`,
      payload: {
        events: [
          ingestEvent("tool.completed", "read_file", {
            payload: { output: "PK\u0003\u0000\u0000" },
          }),
          ingestEvent("model.response", "answer", { payload: { text: "Done \ud83d" } }),
          ingestEvent("tool.completed", "look\u0000up", { payload: { "key\u0000": "\ude00" } }),
          ingestEvent("tool.completed", "emoji", { payload: { text: "ok \ud83d\ude00" } }),
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(json<{ accepted: number }>(response).accepted).toBe(4);

    const events = await listAllEvents(t, trace.id);
    expect(events.map((event) => event.name)).toEqual([
      "read_file",
      "answer",
      "look\uFFFDup",
      "emoji",
    ]);
    expect(events.map((event) => event.payload)).toEqual([
      { output: "PK\u0003\uFFFD\uFFFD" },
      { text: "Done \uFFFD" },
      { "key\uFFFD": "\uFFFD" },
      { text: "ok \ud83d\ude00" },
    ]);
  });

  it("keeps a trace whose name, tags or metadata have such text", async () => {
    const trace = await newTrace({
      name: "cut \u0000 here",
      tags: ["half\ud83d"],
      metadata: { note: "a\u0000b" },
    });
    expect(trace).toMatchObject({
      name: "cut \uFFFD here",
      tags: ["half\uFFFD"],
      metadata: { note: "a\uFFFDb" },
    });
    const renamed = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/traces/${trace.id}`,
      payload: { name: "again\u0000" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(json<Trace>(renamed).name).toBe("again\uFFFD");
  });
});
