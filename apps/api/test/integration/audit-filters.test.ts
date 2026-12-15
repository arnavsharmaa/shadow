import { VirtualClock } from "@shadow/core";
import type { AlertRule, AuditEntry, Collection } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, json, type TestApp } from "../helpers.js";

interface Page {
  items: AuditEntry[];
  nextCursor: string | null;
}

const HOUR = 3_600_000;
const clock = new VirtualClock("2026-10-01T10:00:00.000Z");
let t: TestApp;

async function page(query: string): Promise<Page> {
  const response = await t.app.inject({ url: `/api/v1/audit?${query}` });
  expect(response.statusCode, response.body).toBe(200);
  return json<Page>(response);
}

async function actions(query: string): Promise<string[]> {
  return (await page(query)).items.map((entry) => entry.action);
}

beforeAll(async () => {
  t = await createTestApp({ clock });
  // 10:00 a collection is created, 11:00 it gets a description, 12:00 it is deleted.
  const created = await t.app.inject({
    method: "POST",
    url: "/api/v1/collections",
    payload: { name: "incident" },
  });
  if (created.statusCode !== 201) throw new Error(`create failed: ${created.body}`);
  clock.advance(HOUR);
  const updated = await t.app.inject({
    method: "PATCH",
    url: "/api/v1/collections/incident",
    payload: { description: "refund limit" },
  });
  if (updated.statusCode !== 200) throw new Error(`update failed: ${updated.body}`);
  clock.advance(HOUR);
  const deleted = await t.app.inject({ method: "DELETE", url: "/api/v1/collections/incident" });
  if (deleted.statusCode !== 204) throw new Error(`delete failed: ${deleted.body}`);
});

afterAll(async () => {
  await t.close();
});

describe("audit log time range", () => {
  it("keeps the entries recorded between from and to, bounds included", async () => {
    expect(await actions("")).toEqual([
      "collection.deleted",
      "collection.updated",
      "collection.created",
    ]);
    expect(await actions("from=2026-10-01T11:00:00.000Z")).toEqual([
      "collection.deleted",
      "collection.updated",
    ]);
    expect(await actions("to=2026-10-01T11:00:00.000Z")).toEqual([
      "collection.updated",
      "collection.created",
    ]);
    expect(await actions("from=2026-10-01T10:30:00.000Z&to=2026-10-01T11:30:00.000Z")).toEqual([
      "collection.updated",
    ]);
    expect(await actions("from=2026-10-01T12:00:00.001Z")).toEqual([]);
    expect(await actions("to=2026-10-01T09:59:59.999Z")).toEqual([]);
  });

  it("reads offsets as instants and combines with the other filters", async () => {
    // 13:00 at +02:00 is 11:00 UTC.
    expect(await actions(`from=${encodeURIComponent("2026-10-01T13:00:00+02:00")}`)).toEqual([
      "collection.deleted",
      "collection.updated",
    ]);
    expect(await actions("from=2026-10-01T11:00:00.000Z&action=collection.deleted")).toEqual([
      "collection.deleted",
    ]);
    expect(await actions("to=2026-10-01T11:00:00.000Z&action=collection.deleted")).toEqual([]);
  });

  it("pages inside the range", async () => {
    const range = "from=2026-10-01T10:30:00.000Z&limit=1";
    const first = await page(range);
    expect(first.items.map((entry) => entry.action)).toEqual(["collection.deleted"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await page(`${range}&cursor=${first.nextCursor ?? ""}`);
    expect(second.items.map((entry) => entry.action)).toEqual(["collection.updated"]);
    expect(second.nextCursor).toBeNull();
  });

  it("narrows the CSV export the same way", async () => {
    const response = await t.app.inject({
      url: "/api/v1/audit?format=csv&to=2026-10-01T10:30:00.000Z",
    });
    expect(response.statusCode).toBe(200);
    const lines = response.body.split("\r\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^2026-10-01T10:00:00\.000Z,[^,]+,collection\.created,collection,/);
  });

  it("rejects bounds that are not timestamps and inverted ranges", async () => {
    const statusOf = async (query: string) =>
      (await t.app.inject({ url: `/api/v1/audit?${query}` })).statusCode;
    expect(await statusOf("from=yesterday")).toBe(400);
    expect(await statusOf("to=2026-10-01")).toBe(400);
    expect(await statusOf("from=2026-10-01T12:00:00.000Z&to=2026-10-01T10:00:00.000Z")).toBe(400);
    // A single instant is a valid range.
    expect(await statusOf("from=2026-10-01T11:00:00.000Z&to=2026-10-01T11:00:00.000Z")).toBe(200);
  });
});

describe("audit log target filters", () => {
  it("keeps the entries about one kind of resource, or about one resource", async () => {
    const incident = (await page("action=collection.created")).items[0]?.targetId ?? "";
    expect(incident).not.toBe("");
    // 13:00 a second collection and an alert rule appear.
    clock.advance(HOUR);
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/collections",
      payload: { name: "other" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const other = json<{ collection: Collection }>(created).collection.id;
    const ruled = await t.app.inject({
      method: "POST",
      url: "/api/v1/alerts/rules",
      payload: { name: "tool errors", metric: "tool_errors", threshold: 1 },
    });
    expect(ruled.statusCode, ruled.body).toBe(201);
    const rule = json<AlertRule>(ruled).id;

    expect(await actions("targetType=collection")).toEqual([
      "collection.created",
      "collection.deleted",
      "collection.updated",
      "collection.created",
    ]);
    expect(await actions("targetType=alert")).toEqual(["alert.created"]);
    expect(await actions(`targetId=${incident}`)).toEqual([
      "collection.deleted",
      "collection.updated",
      "collection.created",
    ]);
    expect(await actions(`targetType=collection&targetId=${other}`)).toEqual([
      "collection.created",
    ]);
    expect((await page(`targetId=${rule}`)).items).toMatchObject([
      { action: "alert.created", targetType: "alert", targetId: rule },
    ]);

    // The filters narrow each other and the time range.
    expect(await actions(`targetType=alert&targetId=${incident}`)).toEqual([]);
    expect(await actions(`targetId=${incident}&from=2026-10-01T11:30:00.000Z`)).toEqual([
      "collection.deleted",
    ]);
    expect(await actions("targetType=collection&action=collection.updated")).toEqual([
      "collection.updated",
    ]);
    // An unknown kind matches nothing; an oversized one is refused.
    expect(await actions("targetType=spaceship")).toEqual([]);
    const oversized = await t.app.inject({ url: `/api/v1/audit?targetType=${"x".repeat(33)}` });
    expect(oversized.statusCode).toBe(400);

    // The CSV export is narrowed the same way.
    const csv = await t.app.inject({ url: "/api/v1/audit?format=csv&targetType=alert" });
    const lines = csv.body.split("\r\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`,alert.created,alert,${rule},`);
  });
});

describe("audit log action groups", () => {
  it("takes a trailing .* for every action of a group", async () => {
    expect(await actions("action=collection.*")).toEqual([
      "collection.created",
      "collection.deleted",
      "collection.updated",
      "collection.created",
    ]);
    expect(await actions("action=alert.*")).toEqual(["alert.created"]);
    expect(await actions("action=key.*")).toEqual([]);
    // One action still means exactly that action.
    expect(await actions("action=collection.created")).toEqual([
      "collection.created",
      "collection.created",
    ]);
    // A group ends at the dot, and nothing else in it is a pattern.
    expect(await actions("action=coll.*")).toEqual([]);
    expect(await actions("action=collection*")).toEqual([]);
    expect(await actions("action=%25.*")).toEqual([]);
    expect(await actions("action=_ollection.*")).toEqual([]);
  });

  it("combines a group with the other filters, paging and the CSV export", async () => {
    expect(await actions("action=collection.*&from=2026-10-01T11:30:00.000Z")).toEqual([
      "collection.created",
      "collection.deleted",
    ]);
    expect(await actions("action=collection.*&targetType=alert")).toEqual([]);
    const first = await page("action=collection.*&limit=3");
    expect(first.items).toHaveLength(3);
    const second = await page(`action=collection.*&limit=3&cursor=${first.nextCursor ?? ""}`);
    expect(second.items.map((entry) => entry.action)).toEqual(["collection.created"]);
    expect(second.nextCursor).toBeNull();

    const csv = await t.app.inject({ url: "/api/v1/audit?format=csv&action=alert.*" });
    const lines = csv.body.split("\r\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(",alert.created,alert,");
  });
});
