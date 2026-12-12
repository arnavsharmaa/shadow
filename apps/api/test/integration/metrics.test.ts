import { VirtualClock } from "@shadow/core";
import type { Trace, TraceShare } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  forkReplayCompare,
  ingestRefundScenario,
  json,
  type TestApp,
} from "../helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});

afterAll(async () => {
  await t.close();
});

describe("GET /metrics", () => {
  it("exposes request, ingestion, replay and storage metrics in Prometheus format", async () => {
    const scenario = await ingestRefundScenario(t, "trc_metrics_scrape");
    await forkReplayCompare(t, scenario);
    await t.app.inject({ method: "GET", url: "/api/v1/traces/trc_nope" });

    const response = await t.app.inject({ method: "GET", url: "/metrics" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.headers["content-type"]).toContain("version=0.0.4");
    const text = response.body;
    expect(text).toContain('shadow_traces_created_total{source="api"} 1');
    expect(text).toMatch(/shadow_events_ingested_total\{source="sdk"\} \d+/);
    expect(text).toContain("shadow_forks_total 1");
    expect(text).toContain('shadow_replays_total{status="completed"} 1');
    expect(text).toContain('shadow_comparisons_total{kind="branch"} 1');
    expect(text).toContain(
      'shadow_http_requests_total{method="GET",route="/api/v1/traces/:traceId",status="404"} 1',
    );
    expect(text).toContain(
      'shadow_http_requests_total{method="POST",route="/api/v1/traces/:traceId/events",status="201"} 1',
    );
    expect(text).toMatch(
      /shadow_http_request_duration_ms_count\{method="POST",route="\/api\/v1\/traces"\} 1/,
    );
    expect(text).toContain("shadow_traces 1");
    expect(text).toContain("shadow_branches 2");
    expect(text).toMatch(/shadow_events \d+/);
    expect(text).toMatch(/shadow_replayable_agents [1-9]\d*/);
    // The scrape itself is not counted.
    expect(text).not.toContain('route="/metrics"');
  });

  it("counts the share links that are open right now", async () => {
    const clock = new VirtualClock("2026-10-05T09:00:00.000Z");
    const app = await createTestApp({ clock });
    try {
      const active = async () => {
        const scrape = await app.app.inject({ method: "GET", url: "/metrics" });
        return /^shadow_share_links_active (\d+)$/m.exec(scrape.body)?.[1];
      };
      expect(await active()).toBe("0");
      const trace = json<Trace>(
        await app.app.inject({
          method: "POST",
          url: "/api/v1/traces",
          payload: { project: "p", agent: "a", name: "shared" },
        }),
      );
      const shareFor = async (expiresInHours: number) =>
        json<{ share: TraceShare }>(
          await app.app.inject({
            method: "POST",
            url: `/api/v1/traces/${trace.id}/shares`,
            payload: { expiresInHours },
          }),
        ).share.id;
      await shareFor(1);
      await shareFor(48);
      const revoked = await shareFor(48);
      expect(await active()).toBe("3");

      // Revoked and expired links no longer count.
      await app.app.inject({
        method: "DELETE",
        url: `/api/v1/traces/${trace.id}/shares/${revoked}`,
      });
      expect(await active()).toBe("2");
      clock.advance(60 * 60 * 1000);
      expect(await active()).toBe("1");
      const scrape = await app.app.inject({ method: "GET", url: "/metrics" });
      expect(scrape.body).toContain("# TYPE shadow_share_links_active gauge");
    } finally {
      await app.close();
    }
  });

  it("counts the API keys that work and the ones about to expire", async () => {
    const clock = new VirtualClock("2026-10-05T09:00:00.000Z");
    const headers = { authorization: "Bearer scrape-me" };
    const app = await createTestApp({ env: { SHADOW_API_TOKEN: "scrape-me" }, clock });
    try {
      const gauges = async () => {
        const scrape = await app.app.inject({ method: "GET", url: "/metrics", headers });
        const value = (name: string) =>
          new RegExp(`^${name} (\\d+)$`, "m").exec(scrape.body)?.[1] ?? "missing";
        return [value("shadow_api_keys_active"), value("shadow_api_keys_expiring_soon")];
      };
      expect(await gauges()).toEqual(["0", "0"]);
      const createKey = async (payload: Record<string, unknown>) => {
        const response = await app.app.inject({
          method: "POST",
          url: "/api/v1/keys",
          headers,
          payload,
        });
        expect(response.statusCode, response.body).toBe(201);
      };
      await createKey({ name: "forever", scope: "ingest" });
      await createKey({ name: "this-week", scope: "read", expiresInDays: 3 });
      await createKey({ name: "this-month", scope: "read", expiresInDays: 30 });
      await createKey({ name: "gone", scope: "ingest", expiresInDays: 2 });
      expect(await gauges()).toEqual(["4", "2"]);

      // A revoked key no longer counts, soon to expire or not.
      await app.app.inject({ method: "DELETE", url: "/api/v1/keys/gone", headers });
      expect(await gauges()).toEqual(["3", "1"]);
      // Past its expiry a key is neither active nor expiring.
      clock.advance(3 * 24 * 60 * 60 * 1000);
      expect(await gauges()).toEqual(["2", "0"]);
      // The 30-day key comes into the week before its expiry.
      clock.advance(20 * 24 * 60 * 60 * 1000);
      expect(await gauges()).toEqual(["2", "1"]);

      const scrape = await app.app.inject({ method: "GET", url: "/metrics", headers });
      expect(scrape.body).toContain("# TYPE shadow_api_keys_active gauge");
      expect(scrape.body).toContain(
        "# HELP shadow_api_keys_expiring_soon Active API keys that expire within 7 days.",
      );
    } finally {
      await app.close();
    }
  });

  it("requires the bearer token when one is configured", async () => {
    const secured = await createTestApp({ env: { SHADOW_API_TOKEN: "scrape-me" } });
    try {
      expect((await secured.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(401);
      const ok = await secured.app.inject({
        method: "GET",
        url: "/metrics",
        headers: { authorization: "Bearer scrape-me" },
      });
      expect(ok.statusCode).toBe(200);
      expect((await secured.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    } finally {
      await secured.close();
    }
  });
});
