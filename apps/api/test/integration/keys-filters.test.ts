import { VirtualClock } from "@shadow/core";
import type { ApiKey } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, json, type TestApp } from "../helpers.js";

const TOKEN = "admin-token";
const admin = { authorization: `Bearer ${TOKEN}` };
const DAY = 24 * 60 * 60 * 1000;
const clock = new VirtualClock("2026-10-01T09:00:00.000Z");
const secrets = new Map<string, string>();
let t: TestApp;

const get = (query: string) => t.app.inject({ url: `/api/v1/keys?${query}`, headers: admin });

async function names(query: string): Promise<string[]> {
  const response = await get(query);
  expect(response.statusCode, response.body).toBe(200);
  return json<{ items: ApiKey[] }>(response).items.map((key) => key.name);
}

async function createKey(payload: Record<string, unknown>): Promise<void> {
  const response = await t.app.inject({
    method: "POST",
    url: "/api/v1/keys",
    headers: admin,
    payload,
  });
  if (response.statusCode !== 201) throw new Error(`create failed: ${response.body}`);
  const { key, secret } = json<{ key: ApiKey; secret: string }>(response);
  secrets.set(key.name, secret);
}

beforeAll(async () => {
  t = await createTestApp({ env: { SHADOW_API_TOKEN: TOKEN }, clock });
  await createKey({ name: "ci-ingest", scope: "ingest", project: "support-agent" });
  await createKey({ name: "dashboards", scope: "read", expiresInDays: 1 });
  await createKey({ name: "ops", scope: "admin" });
  await createKey({ name: "old-ingest", scope: "ingest" });
  const revoked = await t.app.inject({
    method: "DELETE",
    url: "/api/v1/keys/old-ingest",
    headers: admin,
  });
  if (revoked.statusCode !== 200) throw new Error(`revoke failed: ${revoked.body}`);
});

afterAll(async () => {
  await t.close();
});

describe("API key list filters", () => {
  it("narrows the list to a state, a scope or a project pin", async () => {
    expect(await names("")).toEqual(["ci-ingest", "dashboards", "old-ingest", "ops"]);
    expect(await names("state=active")).toEqual(["ci-ingest", "dashboards", "ops"]);
    expect(await names("state=revoked")).toEqual(["old-ingest"]);
    expect(await names("state=expired")).toEqual([]);

    expect(await names("scope=ingest")).toEqual(["ci-ingest", "old-ingest"]);
    expect(await names("scope=ingest&state=active")).toEqual(["ci-ingest"]);
    expect(await names("scope=admin")).toEqual(["ops"]);
    expect(await names("project=support-agent")).toEqual(["ci-ingest"]);
    expect(await names("project=support-agent&scope=read")).toEqual([]);
    expect(await names("project=billing")).toEqual([]);

    // The listing never carries a secret or its hash, filtered or not.
    const listed = await get("state=active");
    expect(listed.body).not.toContain("secretHash");
    for (const secret of secrets.values()) expect(listed.body).not.toContain(secret);

    expect((await get("state=stale")).statusCode).toBe(400);
    expect((await get("scope=root")).statusCode).toBe(400);
  });

  it("moves a key from active to expired when its expiry passes", async () => {
    clock.advance(DAY - 1);
    expect(await names("state=expired")).toEqual([]);
    clock.advance(1);
    expect(await names("state=expired")).toEqual(["dashboards"]);
    expect(await names("state=active")).toEqual(["ci-ingest", "ops"]);
    // A revoked key is revoked, not expired, whatever its expiry.
    expect(await names("state=revoked")).toEqual(["old-ingest"]);
  });

  it("finds the keys that have not been used for a number of days", async () => {
    clock.advance(10 * DAY);
    // The admin key is used now; its stamp is written off the request path.
    const used = await t.app.inject({
      url: "/api/v1/keys",
      headers: { authorization: `Bearer ${secrets.get("ops") ?? ""}` },
    });
    expect(used.statusCode).toBe(200);
    await expect
      .poll(async () => {
        const listed = json<{ items: ApiKey[] }>(await get("")).items;
        return listed.find((key) => key.name === "ops")?.lastUsedAt ?? null;
      })
      .not.toBeNull();

    // Ten days in: everything but the key that was just used has been idle for a week.
    expect(await names("unusedDays=7")).toEqual(["ci-ingest", "dashboards", "old-ingest"]);
    expect(await names("unusedDays=7&state=active")).toEqual(["ci-ingest"]);
    expect(await names("unusedDays=30")).toEqual([]);

    // A key that was never used counts from its creation: a new one is not idle yet.
    await createKey({ name: "fresh", scope: "read" });
    expect(await names("unusedDays=7")).not.toContain("fresh");
    clock.advance(7 * DAY + 1);
    expect(await names("unusedDays=7&scope=read&state=active")).toEqual(["fresh"]);
    // By then the admin key has been idle for a week as well.
    expect(await names("unusedDays=7")).toContain("ops");

    expect((await get("unusedDays=0")).statusCode).toBe(400);
    expect((await get("unusedDays=366")).statusCode).toBe(400);
    expect((await get("unusedDays=soon")).statusCode).toBe(400);
  });

  it("finds the working keys that expire within a number of days", async () => {
    await createKey({ name: "deploy", scope: "ingest", expiresInDays: 3 });
    await createKey({ name: "reports", scope: "read", expiresInDays: 20 });
    await createKey({ name: "temp", scope: "read", expiresInDays: 2 });
    const revoked = await t.app.inject({
      method: "DELETE",
      url: "/api/v1/keys/temp",
      headers: admin,
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    // The window reaches as far as the day it names, and no further.
    expect(await names("expiringDays=7")).toEqual(["deploy"]);
    expect(await names("expiringDays=3")).toEqual(["deploy"]);
    expect(await names("expiringDays=2")).toEqual([]);
    expect(await names("expiringDays=30")).toEqual(["deploy", "reports"]);
    expect(await names("expiringDays=30&scope=read")).toEqual(["reports"]);
    // Keys without an expiry never match, nor one that already ran out or was revoked.
    expect(await names("expiringDays=365")).toEqual(["deploy", "reports"]);
    expect(await names("expiringDays=365&state=expired")).toEqual([]);
    expect(await names("expiringDays=365&state=revoked")).toEqual([]);
    expect(await names("expiringDays=365&state=active")).toEqual(["deploy", "reports"]);

    // Once its expiry passes a key is expired, not expiring.
    clock.advance(3 * DAY);
    expect(await names("expiringDays=30")).toEqual(["reports"]);
    expect(await names("state=expired")).toEqual(["dashboards", "deploy"]);

    expect((await get("expiringDays=0")).statusCode).toBe(400);
    expect((await get("expiringDays=366")).statusCode).toBe(400);
    expect((await get("expiringDays=soon")).statusCode).toBe(400);
  });
});
