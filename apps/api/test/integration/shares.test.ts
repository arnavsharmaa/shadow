import { VirtualClock } from "@shadow/core";
import type { AuditEntry, Trace, TraceExport, TraceShare } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  ingestRefundScenario,
  json,
  type RefundScenario,
  type TestApp,
} from "../helpers.js";

const TOKEN = "team-secret";
const auth = { authorization: `Bearer ${TOKEN}` };
const clock = new VirtualClock(Date.parse("2026-09-28T09:00:00.000Z"));
let t: TestApp;
let scenario: RefundScenario;

interface Created {
  share: TraceShare;
  token: string;
  path: string;
}

async function share(
  payload: Record<string, unknown> = {},
  traceId = scenario.traceId,
): Promise<Created> {
  const response = await t.app.inject({
    method: "POST",
    url: `/api/v1/traces/${traceId}/shares`,
    headers: { ...auth, "x-shadow-actor": "arnav" },
    payload,
  });
  expect(response.statusCode).toBe(201);
  return json<Created>(response);
}

beforeAll(async () => {
  t = await createTestApp({ env: { SHADOW_API_TOKEN: TOKEN }, clock });
  scenario = await ingestRefundScenario(t, "trc_shared", { headers: auth });
});

afterAll(async () => {
  await t.close();
});

describe("read-only share links", () => {
  it("serves the trace bundle without the API token until revoked", async () => {
    const created = await share({ expiresInHours: 48, note: "for the vendor" });
    expect(created.token).toMatch(/^shs_[A-Za-z0-9_-]{43}$/);
    expect(created.path).toBe(`/api/v1/shared/${created.token}`);
    expect(created.share).toMatchObject({
      traceId: scenario.traceId,
      note: "for the vendor",
      expiresAt: "2026-09-30T09:00:00.000Z",
      revokedAt: null,
      accessCount: 0,
    });

    // Everything else still requires the bearer token.
    expect((await t.app.inject({ url: "/api/v1/traces" })).statusCode).toBe(401);
    const opened = await t.app.inject({ url: created.path });
    expect(opened.statusCode).toBe(200);
    expect(opened.headers["cache-control"]).toBe("private, no-store");
    const bundle = json<TraceExport>(opened);
    expect(bundle.format).toBe("shadow.trace");
    expect(bundle.trace.id).toBe(scenario.traceId);
    expect(bundle.events.length).toBe(scenario.rootEvents.length);

    const listed = json<{ items: TraceShare[] }>(
      await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/shares`, headers: auth }),
    );
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ id: created.share.id, accessCount: 1 });
    expect(JSON.stringify(listed)).not.toContain(created.token);

    const revoked = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${scenario.traceId}/shares/${created.share.id}`,
      headers: { ...auth, "x-shadow-actor": "arnav" },
    });
    expect(revoked.statusCode).toBe(200);
    expect(json<TraceShare>(revoked).revokedAt).not.toBeNull();
    expect((await t.app.inject({ url: created.path })).statusCode).toBe(404);
    const again = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${scenario.traceId}/shares/${created.share.id}`,
      headers: auth,
    });
    expect(again.statusCode).toBe(404);

    const log = json<{ items: AuditEntry[] }>(
      await t.app.inject({ url: `/api/v1/audit?traceId=${scenario.traceId}`, headers: auth }),
    );
    expect(log.items.slice(0, 2).map((e) => [e.action, e.actor])).toEqual([
      ["share.revoked", "arnav"],
      ["share.created", "arnav"],
    ]);
  });

  it("expires links and answers the same 404 for unknown tokens", async () => {
    const created = await share({ expiresInHours: 1 });
    expect((await t.app.inject({ url: created.path })).statusCode).toBe(200);
    clock.advance(60 * 60 * 1000);
    const expired = await t.app.inject({ url: created.path });
    expect(expired.statusCode).toBe(404);
    const unknown = await t.app.inject({ url: `/api/v1/shared/shs_${"x".repeat(43)}` });
    const malformed = await t.app.inject({ url: "/api/v1/shared/not-a-token" });
    expect(unknown.statusCode).toBe(404);
    expect(malformed.statusCode).toBe(404);
    expect(json<{ error: { message: string } }>(unknown).error.message).toBe(
      json<{ error: { message: string } }>(expired).error.message,
    );
  });

  it("validates the lifetime and dies with the trace", async () => {
    const tooLong = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/shares`,
      headers: auth,
      payload: { expiresInHours: 24 * 31 },
    });
    expect(tooLong.statusCode).toBe(400);
    const defaults = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/shares`,
      headers: auth,
    });
    expect(defaults.statusCode).toBe(201);
    const created = json<Created>(defaults);
    expect(Date.parse(created.share.expiresAt) - Date.parse(created.share.createdAt)).toBe(
      7 * 24 * 60 * 60 * 1000,
    );
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${scenario.traceId}`,
      headers: auth,
    });
    expect((await t.app.inject({ url: created.path })).statusCode).toBe(404);
  });
});

describe("share links across traces", () => {
  it("lists every trace's links by state, newest first and without tokens", async () => {
    const traceNamed = async (name: string) =>
      json<Trace>(
        await t.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          headers: auth,
          payload: { project: "p", agent: "a", name },
        }),
      ).id;
    const shareOf = async (traceId: string, payload: Record<string, unknown>) => {
      const response = await t.app.inject({
        method: "POST",
        url: `/api/v1/traces/${traceId}/shares`,
        headers: auth,
        payload,
      });
      expect(response.statusCode, response.body).toBe(201);
      return json<Created>(response).share.id;
    };
    const [left, right] = [await traceNamed("left"), await traceNamed("right")];
    const short = await shareOf(left, { expiresInHours: 1, note: "one hour" });
    clock.advance(1000);
    const long = await shareOf(right, { expiresInHours: 48 });
    clock.advance(1000);
    const revoked = await shareOf(left, { expiresInHours: 48 });
    const revocation = await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${left}/shares/${revoked}`,
      headers: auth,
    });
    expect(revocation.statusCode).toBe(200);

    const get = (query: string) => t.app.inject({ url: `/api/v1/shares?${query}`, headers: auth });
    const mine = new Set([short, long, revoked]);
    // Only this test's links, so that the order of the tests in this file does not matter.
    const ids = async (query: string) =>
      json<{ items: TraceShare[] }>(await get(query))
        .items.map((s) => s.id)
        .filter((id) => mine.has(id));

    expect(await ids("")).toEqual([revoked, long, short]);
    expect(await ids("state=active")).toEqual([long, short]);
    expect(await ids("state=revoked")).toEqual([revoked]);
    expect(await ids("state=expired")).toEqual([]);

    // An hour on, the one-hour link has run out; revoked links stay revoked, not expired.
    clock.advance(60 * 60 * 1000);
    expect(await ids("state=active")).toEqual([long]);
    expect(await ids("state=expired")).toEqual([short]);
    expect(await ids("state=revoked")).toEqual([revoked]);

    // Each link names its trace, and the listing never carries a token or its hash.
    const expired = await get("state=expired");
    expect(json<{ items: TraceShare[] }>(expired).items.find((s) => s.id === short)).toMatchObject({
      traceId: left,
      note: "one hour",
      revokedAt: null,
      accessCount: 0,
    });
    const everything = await get("limit=500");
    expect(everything.body).not.toContain("shs_");
    expect(everything.body).not.toContain("tokenHash");

    // limit keeps the newest links.
    const newest = json<{ items: TraceShare[] }>(await get("limit=1")).items;
    expect(newest.map((s) => s.id)).toEqual([revoked]);

    expect((await get("state=stale")).statusCode).toBe(400);
    expect((await get("limit=0")).statusCode).toBe(400);
    expect((await t.app.inject({ url: "/api/v1/shares" })).statusCode).toBe(401);

    // Links die with their trace.
    await t.app.inject({ method: "DELETE", url: `/api/v1/traces/${right}`, headers: auth });
    expect(await ids("")).toEqual([revoked, short]);
  });
});

describe("paging through share links", () => {
  it("follows the cursor over every link once, also where links share an instant", async () => {
    const { traceId } = await ingestRefundScenario(t, "trc_paged", { headers: auth });
    const created: string[] = [];
    // Five links, the middle three at the same instant.
    for (const step of [0, 1000, 0, 0, 1000]) {
      clock.advance(step);
      created.push((await share({}, traceId)).share.id);
    }
    const page = async (query: string) => {
      const response = await t.app.inject({ url: `/api/v1/shares?${query}`, headers: auth });
      expect(response.statusCode, response.body).toBe(200);
      return json<{ items: TraceShare[]; nextCursor: string | null }>(response);
    };
    const all = await page("limit=500");
    expect(all.nextCursor).toBeNull();

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next: { items: TraceShare[]; nextCursor: string | null } = await page(
        `limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      );
      expect(next.items.length).toBeLessThanOrEqual(2);
      seen.push(...next.items.map((s) => s.id));
      cursor = next.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.items.map((s) => s.id));
    expect(new Set(seen.slice(0, 5))).toEqual(new Set(created));

    // A page that ends on the last link has no next one, and the state filter pages too.
    expect((await page(`limit=${all.items.length}`)).nextCursor).toBeNull();
    const first = await page("state=active&limit=1");
    const second = await page(`state=active&limit=1&cursor=${first.nextCursor ?? ""}`);
    expect(first.items[0]?.id).toBe(created[4]);
    expect(created.slice(1, 4)).toContain(second.items[0]?.id);

    const bad = await t.app.inject({ url: "/api/v1/shares?cursor=nonsense", headers: auth });
    expect(bad.statusCode).toBe(400);
  });
});

describe("share links by use", () => {
  it("tells the links somebody opened from the ones nobody did", async () => {
    const traceId = json<Trace>(
      await t.app.inject({
        method: "POST",
        url: "/api/v1/traces",
        headers: auth,
        payload: { project: "p", agent: "a", name: "used" },
      }),
    ).id;
    const used = await share({}, traceId);
    const unused = await share({}, traceId);
    const closed = await share({}, traceId);
    for (const link of [used, closed]) {
      expect((await t.app.inject({ url: link.path })).statusCode).toBe(200);
    }
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${traceId}/shares/${closed.share.id}`,
      headers: auth,
    });
    const get = (query: string) =>
      t.app.inject({ url: `/api/v1/shares?limit=500&${query}`, headers: auth });
    const mine = new Set([used, unused, closed].map((link) => link.share.id));
    const ids = async (query: string) =>
      json<{ items: TraceShare[] }>(await get(query))
        .items.map((s) => s.id)
        .filter((id) => mine.has(id))
        .sort();

    expect(await ids("opened=true")).toEqual([used.share.id, closed.share.id].sort());
    expect(await ids("opened=false")).toEqual([unused.share.id]);
    expect(await ids("")).toHaveLength(3);
    // With a state: what is open and was never needed, and what was seen before it was closed.
    expect(await ids("opened=false&state=active")).toEqual([unused.share.id]);
    expect(await ids("opened=true&state=active")).toEqual([used.share.id]);
    expect(await ids("opened=true&state=revoked")).toEqual([closed.share.id]);
    expect((await get("opened=maybe")).statusCode).toBe(400);
  });
});

describe("revoking every link of a trace", () => {
  it("revokes the links that still work and leaves the rest as they were", async () => {
    const traceNamed = async (name: string) =>
      json<Trace>(
        await t.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          headers: auth,
          payload: { project: "p", agent: "a", name },
        }),
      ).id;
    const shareOf = async (traceId: string, expiresInHours: number) => {
      const response = await t.app.inject({
        method: "POST",
        url: `/api/v1/traces/${traceId}/shares`,
        headers: auth,
        payload: { expiresInHours },
      });
      expect(response.statusCode, response.body).toBe(201);
      return json<Created>(response);
    };
    const opens = async (created: Created) =>
      (await t.app.inject({ url: created.path })).statusCode === 200;
    const revokeAll = (traceId: string, headers: Record<string, string> = auth) =>
      t.app.inject({
        method: "DELETE",
        url: `/api/v1/traces/${traceId}/shares`,
        headers: { ...headers, "x-shadow-actor": "arnav" },
      });
    const [leaked, other] = [await traceNamed("leaked"), await traceNamed("other")];
    const short = await shareOf(leaked, 1);
    clock.advance(1000);
    const first = await shareOf(leaked, 48);
    clock.advance(1000);
    const second = await shareOf(leaked, 48);
    clock.advance(1000);
    const single = await shareOf(leaked, 48);
    const elsewhere = await shareOf(other, 48);
    await t.app.inject({
      method: "DELETE",
      url: `/api/v1/traces/${leaked}/shares/${single.share.id}`,
      headers: auth,
    });
    // An hour on, the short link has run out by itself.
    clock.advance(60 * 60 * 1000);
    const revokedAt = new Date(clock.now()).toISOString();

    expect((await revokeAll(leaked, {})).statusCode).toBe(401);
    const response = await revokeAll(leaked);
    expect(response.statusCode, response.body).toBe(200);
    const { items } = json<{ items: TraceShare[] }>(response);
    // Only the two links that still worked, newest first, each stamped now.
    expect(items.map((s) => s.id)).toEqual([second.share.id, first.share.id]);
    expect(items.every((s) => s.revokedAt === revokedAt)).toBe(true);
    expect(await opens(first)).toBe(false);
    expect(await opens(second)).toBe(false);
    expect(await opens(elsewhere)).toBe(true);

    const listed = json<{ items: TraceShare[] }>(
      await t.app.inject({ url: `/api/v1/traces/${leaked}/shares`, headers: auth }),
    ).items;
    const state = (id: string) => listed.find((s) => s.id === id);
    // The expired link stays expired and the earlier revocation keeps its own time.
    expect(state(short.share.id)?.revokedAt).toBeNull();
    expect(state(single.share.id)?.revokedAt).not.toBe(revokedAt);
    expect(state(single.share.id)?.revokedAt).not.toBeNull();

    // One audit entry for the whole call; a second call finds nothing and records nothing.
    const again = await revokeAll(leaked);
    expect(json<{ items: TraceShare[] }>(again).items).toEqual([]);
    const log = json<{ items: AuditEntry[] }>(
      await t.app.inject({
        url: `/api/v1/audit?traceId=${leaked}&action=share.revoked`,
        headers: auth,
      }),
    ).items;
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({
      actor: "arnav",
      targetType: "trace",
      targetId: leaked,
      details: { count: 2, shareIds: [second.share.id, first.share.id] },
    });
    expect(log[1]?.details).toMatchObject({ shareId: single.share.id });

    expect((await revokeAll("trc_missing")).statusCode).toBe(404);
  });
});
