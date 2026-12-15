import { VirtualClock } from "@shadow/core";
import type { AuditSummary } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, json, type TestApp } from "../helpers.js";

const HOUR = 3_600_000;
const clock = new VirtualClock("2026-10-01T10:00:00.000Z");
let t: TestApp;

async function summary(query = ""): Promise<AuditSummary> {
  const response = await t.app.inject({ url: `/api/v1/audit/summary?${query}` });
  expect(response.statusCode, response.body).toBe(200);
  return json<AuditSummary>(response);
}

async function change(
  actor: string,
  method: "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: Record<string, unknown>,
): Promise<void> {
  const response = await t.app.inject({
    method,
    url,
    headers: { "x-shadow-actor": actor },
    ...(payload ? { payload } : {}),
  });
  if (response.statusCode >= 300) throw new Error(`${method} ${url} failed: ${response.body}`);
}

beforeAll(async () => {
  t = await createTestApp({ clock });
  // 10:00 ana creates a collection, 11:00 she describes it, 12:00 ben deletes it,
  // 13:00 ben adds an alert rule and ana creates another collection.
  await change("ana", "POST", "/api/v1/collections", { name: "incident" });
  clock.advance(HOUR);
  await change("ana", "PATCH", "/api/v1/collections/incident", { description: "refund limit" });
  clock.advance(HOUR);
  await change("ben", "DELETE", "/api/v1/collections/incident");
  clock.advance(HOUR);
  await change("ben", "POST", "/api/v1/alerts/rules", {
    name: "tool errors",
    metric: "tool_errors",
    threshold: 1,
  });
  await change("ana", "POST", "/api/v1/collections", { name: "other" });
});

afterAll(async () => {
  await t.close();
});

describe("audit summary", () => {
  it("counts the entries by action and by actor, most frequent first", async () => {
    expect(await summary()).toEqual({
      total: 5,
      firstAt: "2026-10-01T10:00:00.000Z",
      lastAt: "2026-10-01T13:00:00.000Z",
      actions: [
        { action: "collection.created", count: 2 },
        { action: "alert.created", count: 1 },
        { action: "collection.deleted", count: 1 },
        { action: "collection.updated", count: 1 },
      ],
      actors: [
        { actor: "ana", count: 3 },
        { actor: "ben", count: 2 },
      ],
    });
  });

  it("counts only what the filters keep", async () => {
    expect(await summary("actor=ben")).toEqual({
      total: 2,
      firstAt: "2026-10-01T12:00:00.000Z",
      lastAt: "2026-10-01T13:00:00.000Z",
      actions: [
        { action: "alert.created", count: 1 },
        { action: "collection.deleted", count: 1 },
      ],
      actors: [{ actor: "ben", count: 2 }],
    });
    // A group of actions inside a time range.
    expect(await summary("action=collection.*&from=2026-10-01T11:00:00.000Z")).toMatchObject({
      total: 3,
      firstAt: "2026-10-01T11:00:00.000Z",
      actions: [
        { action: "collection.created", count: 1 },
        { action: "collection.deleted", count: 1 },
        { action: "collection.updated", count: 1 },
      ],
      actors: [
        { actor: "ana", count: 2 },
        { actor: "ben", count: 1 },
      ],
    });
    expect(await summary("targetType=alert")).toMatchObject({
      total: 1,
      actions: [{ action: "alert.created", count: 1 }],
      actors: [{ actor: "ben", count: 1 }],
    });
    expect(await summary("to=2026-10-01T10:30:00.000Z")).toMatchObject({
      total: 1,
      firstAt: "2026-10-01T10:00:00.000Z",
      lastAt: "2026-10-01T10:00:00.000Z",
    });
  });

  it("agrees with the listing it summarises", async () => {
    const query = "action=collection.*&actor=ana";
    const listed = await t.app.inject({ url: `/api/v1/audit?${query}` });
    const items = json<{ items: { action: string }[] }>(listed).items;
    const counted = await summary(query);
    expect(counted.total).toBe(items.length);
    expect(counted.actions.reduce((sum, row) => sum + row.count, 0)).toBe(items.length);
    // Paging and the format belong to the listing; a summary ignores them.
    expect(await summary(`${query}&limit=1&format=csv`)).toEqual(counted);
  });

  it("answers zeros when nothing matches and refuses bad ranges", async () => {
    expect(await summary("actor=nobody")).toEqual({
      total: 0,
      firstAt: null,
      lastAt: null,
      actions: [],
      actors: [],
    });
    const statusOf = async (query: string) =>
      (await t.app.inject({ url: `/api/v1/audit/summary?${query}` })).statusCode;
    expect(await statusOf("from=yesterday")).toBe(400);
    expect(await statusOf("from=2026-10-01T12:00:00.000Z&to=2026-10-01T10:00:00.000Z")).toBe(400);
  });
});
