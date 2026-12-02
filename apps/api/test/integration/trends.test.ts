import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentTrend, Overview } from "../../src/services/stats.js";
import { createTestApp, json, type TestApp } from "../helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
  await t.seed();
});

afterAll(async () => {
  await t.close();
});

async function trend(query: string): Promise<AgentTrend> {
  const response = await t.app.inject({
    url: `/api/v1/stats/agents/refund-agent/timeseries?${query}`,
  });
  expect(response.statusCode, response.body).toBe(200);
  return json<AgentTrend>(response);
}

describe("GET /stats/agents/:agentSlug/timeseries", () => {
  it("buckets an agent's traces by UTC day with empty days filled in", async () => {
    const body = await trend(
      "bucket=day&from=2026-08-31T00:00:00.000Z&to=2026-09-03T12:00:00.000Z&project=support-agent",
    );
    expect(body).toMatchObject({
      agent: "refund-agent",
      project: "support-agent",
      bucket: "day",
      from: "2026-08-31T00:00:00.000Z",
      to: "2026-09-04T00:00:00.000Z",
    });
    expect(body.points.map((p) => p.start)).toEqual([
      "2026-08-31T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
      "2026-09-02T00:00:00.000Z",
      "2026-09-03T00:00:00.000Z",
    ]);
    const [before, violation, enterprise, after] = body.points;
    expect(before).toMatchObject({ traces: 0, avgDurationMs: null, totalEstimatedCost: 0 });
    expect(violation).toMatchObject({ traces: 1, failed: 1, policyViolations: 1 });
    expect(violation?.totalEstimatedCost).toBeGreaterThan(0);
    expect(violation?.totalTokens).toBeGreaterThan(0);
    expect(violation?.p95DurationMs).toBeGreaterThan(0);
    expect(enterprise).toMatchObject({ traces: 1, completed: 1, failed: 0 });
    expect(after?.traces).toBe(0);
  });

  it("supports hourly buckets and a default range ending now", async () => {
    const hourly = await trend(
      "bucket=hour&from=2026-09-01T08:30:00.000Z&to=2026-09-01T10:59:59.000Z",
    );
    expect(hourly.points.map((p) => [p.start, p.traces])).toEqual([
      ["2026-09-01T08:00:00.000Z", 0],
      ["2026-09-01T09:00:00.000Z", 1],
      ["2026-09-01T10:00:00.000Z", 0],
    ]);
    expect((await trend("")).points).toHaveLength(31);
    expect((await trend("bucket=hour")).points).toHaveLength(49);
  });

  it("answers the buckets as a spreadsheet, empty ones included", async () => {
    const query = "bucket=day&from=2026-08-31T00:00:00.000Z&to=2026-09-03T12:00:00.000Z";
    const body = await trend(query);
    const response = await t.app.inject({
      url: `/api/v1/stats/agents/refund-agent/timeseries?${query}&format=csv`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toContain("text/csv");
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="shadow-agent-trend.csv"',
    );
    const [header, ...rows] = response.body
      .split("\r\n")
      .filter((line) => line.length > 0)
      .map((line) => line.split(","));
    expect(header?.join(",")).toBe(
      "start,traces,completed,failed,policyViolations,avgDurationMs,p95DurationMs,totalEstimatedCost,totalTokens",
    );
    // One row per bucket of the JSON, in its order.
    expect(body.points).toHaveLength(4);
    expect(rows.map((row) => row[0])).toEqual(body.points.map((p) => p.start));
    for (const [i, p] of body.points.entries()) {
      expect(rows[i]?.slice(1, 5).map(Number)).toEqual([
        p.traces,
        p.completed,
        p.failed,
        p.policyViolations,
      ]);
      expect(Number(rows[i]?.[7])).toBeCloseTo(p.totalEstimatedCost);
      expect(Number(rows[i]?.[8])).toBe(p.totalTokens);
    }
    // A day without traces is a row of zeros whose latencies are empty cells, not zeros.
    expect(rows[0]?.slice(1)).toEqual(["0", "0", "0", "0", "", "", "0", "0"]);
    expect(Number(rows[1]?.[6])).toBeGreaterThan(0);

    // Errors stay JSON errors, and only the two formats exist.
    const missing = await t.app.inject({
      url: "/api/v1/stats/agents/nobody/timeseries?format=csv",
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).toContain("application/json");
    const badFormat = await t.app.inject({
      url: "/api/v1/stats/agents/refund-agent/timeseries?format=xml",
    });
    expect(badFormat.statusCode).toBe(400);
  });

  it("narrows the buckets to the traces of a collection", async () => {
    const query = "bucket=day&from=2026-09-01T00:00:00.000Z&to=2026-09-02T12:00:00.000Z";
    const all = await trend(query);
    expect(all.points.map((p) => p.traces)).toEqual([1, 1]);
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/collections",
      payload: { name: "trend-scope", traceIds: ["trc_demo_refund_violation"] },
    });
    expect(created.statusCode, created.body).toBe(201);
    try {
      // The window keeps its buckets; only the collected run is counted in them.
      const collected = await trend(`${query}&collection=trend-scope`);
      expect(collected.points.map((p) => p.start)).toEqual(all.points.map((p) => p.start));
      expect(collected.points.map((p) => p.traces)).toEqual([1, 0]);
      expect(collected.points[0]).toEqual(all.points[0]);
      expect(collected.points[1]).toMatchObject({ traces: 0, completed: 0, avgDurationMs: null });

      // The CSV is narrowed the same way.
      const csv = await t.app.inject({
        url: `/api/v1/stats/agents/refund-agent/timeseries?${query}&collection=trend-scope&format=csv`,
      });
      const lines = csv.body.split("\r\n").filter((line) => line.length > 0);
      expect(lines).toHaveLength(3);
      expect(lines[2]).toBe("2026-09-02T00:00:00.000Z,0,0,0,0,,,0,0");

      // A collection that does not exist holds no traces; the agent is still found.
      const none = await trend(`${query}&collection=no-such-collection`);
      expect(none.points.map((p) => p.traces)).toEqual([0, 0]);
    } finally {
      await t.app.inject({ method: "DELETE", url: "/api/v1/collections/trend-scope" });
    }
    expect((await trend(query)).points).toEqual(all.points);
  });

  it("rejects unknown agents and oversized or inverted ranges", async () => {
    const missing = await t.app.inject({ url: "/api/v1/stats/agents/nobody/timeseries" });
    expect(missing.statusCode).toBe(404);
    const wrongProject = await t.app.inject({
      url: "/api/v1/stats/agents/refund-agent/timeseries?project=elsewhere",
    });
    expect(wrongProject.statusCode).toBe(404);
    const tooMany = await t.app.inject({
      url: "/api/v1/stats/agents/refund-agent/timeseries?bucket=hour&from=2026-01-01T00:00:00.000Z&to=2026-09-01T00:00:00.000Z",
    });
    expect(tooMany.statusCode).toBe(400);
    const inverted = await t.app.inject({
      url: "/api/v1/stats/agents/refund-agent/timeseries?from=2026-09-02T00:00:00.000Z&to=2026-09-01T00:00:00.000Z",
    });
    expect(inverted.statusCode).toBe(400);
    const badBucket = await t.app.inject({
      url: "/api/v1/stats/agents/refund-agent/timeseries?bucket=week",
    });
    expect(badBucket.statusCode).toBe(400);
  });
});

describe("GET /stats/overview", () => {
  it("summarises a window, the window before it and the daily series across agents", async () => {
    const response = await t.app.inject({
      url: "/api/v1/stats/overview?days=3&to=2026-09-03T00:00:00.000Z",
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = json<Overview>(response);
    expect(body).toMatchObject({
      from: "2026-08-31T00:00:00.000Z",
      to: "2026-09-03T00:00:00.000Z",
      previousFrom: "2026-08-28T00:00:00.000Z",
    });
    expect(body.totals.traces).toBe(7);
    expect(body.totals.failed).toBeGreaterThanOrEqual(1);
    expect(body.totals.failureRate).toBeCloseTo(body.totals.failed / 7, 6);
    expect(body.totals.policyViolations).toBeGreaterThanOrEqual(1);
    expect(body.totals.totalEstimatedCost).toBeGreaterThan(0);
    expect(body.totals.p95DurationMs).toBeGreaterThan(0);
    expect(body.totals.agents).toBeGreaterThanOrEqual(3);
    expect(body.previous).toMatchObject({ traces: 0, failed: 0, failureRate: null, agents: 0 });
    // One point per day the window touches, in order, adding up to every trace.
    expect(body.daily.map((p) => p.start)).toEqual([
      "2026-08-31T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
      "2026-09-02T00:00:00.000Z",
      "2026-09-03T00:00:00.000Z",
    ]);
    expect(body.daily.reduce((sum, p) => sum + p.traces, 0)).toBe(7);
    expect(body.topAgents.length).toBeGreaterThanOrEqual(3);
    expect(body.topAgents.length).toBeLessThanOrEqual(5);
    expect(body.topAgents[0]?.traces).toBeGreaterThanOrEqual(body.topAgents[1]?.traces ?? 0);

    const scoped = json<Overview>(
      await t.app.inject({
        url: "/api/v1/stats/overview?days=3&to=2026-09-03T00:00:00.000Z&project=support-agent",
      }),
    );
    expect(scoped.totals.traces).toBeLessThan(7);
    expect(scoped.topAgents.every((a) => a.projectSlug === "support-agent")).toBe(true);
    expect(scoped.daily.reduce((sum, p) => sum + p.traces, 0)).toBe(scoped.totals.traces);

    expect((await t.app.inject({ url: "/api/v1/stats/overview?days=0" })).statusCode).toBe(400);
    expect((await t.app.inject({ url: "/api/v1/stats/overview" })).statusCode).toBe(200);
  });

  it("summarises only the traces of a collection", async () => {
    const window = "days=3&to=2026-09-03T00:00:00.000Z";
    const overviewOf = async (extra: string) => {
      const response = await t.app.inject({ url: `/api/v1/stats/overview?${window}${extra}` });
      expect(response.statusCode, response.body).toBe(200);
      return json<Overview>(response);
    };
    const all = await overviewOf("");
    const created = await t.app.inject({
      method: "POST",
      url: "/api/v1/collections",
      payload: { name: "overview-scope", traceIds: ["trc_demo_refund_violation"] },
    });
    expect(created.statusCode, created.body).toBe(201);
    try {
      // Totals, the daily series and the busiest agents all cover the one collected run.
      const collected = await overviewOf("&collection=overview-scope");
      expect(collected.totals).toMatchObject({
        traces: 1,
        completed: 0,
        failed: 1,
        failureRate: 1,
        policyViolations: 1,
        agents: 1,
      });
      expect(collected.totals.totalEstimatedCost).toBeGreaterThan(0);
      expect(collected.totals.totalEstimatedCost).toBeLessThan(all.totals.totalEstimatedCost);
      expect(collected.previous).toMatchObject({ traces: 0, failureRate: null });
      expect(collected.daily.map((p) => p.start)).toEqual(all.daily.map((p) => p.start));
      expect(collected.daily.map((p) => p.traces)).toEqual([0, 1, 0, 0]);
      expect(collected.topAgents).toHaveLength(1);
      expect(collected.topAgents[0]).toMatchObject({ agentSlug: "refund-agent", traces: 1 });

      // The project filter still applies on top.
      const otherProject = await overviewOf("&collection=overview-scope&project=no-such-project");
      expect(otherProject.totals.traces).toBe(0);
      expect(otherProject.topAgents).toEqual([]);

      // A collection that does not exist holds no traces.
      const none = await overviewOf("&collection=no-such-collection");
      expect(none.totals).toMatchObject({ traces: 0, failureRate: null, agents: 0 });
      expect(none.daily.every((p) => p.traces === 0)).toBe(true);
      expect(none.topAgents).toEqual([]);
    } finally {
      await t.app.inject({ method: "DELETE", url: "/api/v1/collections/overview-scope" });
    }
    expect(await overviewOf("")).toEqual(all);
  });
});
