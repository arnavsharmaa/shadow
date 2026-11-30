import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, json, type ErrorEnvelope, type TestApp } from "../helpers.js";

describe("health and error envelope", () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it("GET /health reports ok with database info", async () => {
    const response = await t.app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    const body = json<{
      status: string;
      version: string;
      uptimeSeconds: number;
      database: { kind: string; location: string; healthy: boolean };
    }>(response);
    expect(body.status).toBe("ok");
    expect(body.version).toBe("0.1.0");
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.database).toEqual({ kind: "pglite", location: "pglite:memory", healthy: true });
    expect(response.headers["x-request-id"]).toMatch(/^req_[a-f0-9]{20}$/);
  });

  it("GET /health lists replayable agents and enabled features", async () => {
    const body = json<{
      agents: { replayable: string[] };
      features: {
        auth: boolean;
        retention: { enabled: boolean; days?: number; intervalMinutes?: number };
        otlp: { path: string; defaultProject: string; export: { enabled: boolean } };
      };
    }>(await t.app.inject({ method: "GET", url: "/health" }));
    expect(body.agents.replayable).toContain("refund-agent");
    expect(body.agents.replayable).toEqual([...body.agents.replayable].sort());
    expect(body.features).toEqual({
      auth: false,
      retention: { enabled: false },
      sampling: { enabled: false, rate: 1 },
      otlp: {
        path: "/api/v1/otlp/v1/traces",
        defaultProject: "otel",
        export: { enabled: false },
      },
      webhook: { enabled: false },
      fileExport: { enabled: false },
      s3Export: { enabled: false },
    });

    const configured = await createTestApp({
      env: {
        SHADOW_API_TOKEN: "secret",
        SHADOW_RETENTION_DAYS: "30",
        SHADOW_RETENTION_INTERVAL_MINUTES: "15",
        SHADOW_RETENTION_PROJECT_DAYS: "ci=7",
        SHADOW_RETENTION_KEEP_COLLECTED: "no",

        SHADOW_OTLP_DEFAULT_PROJECT: "ingest",
        SHADOW_OTLP_BUFFER_SECONDS: "30",
        SHADOW_WEBHOOK_PROJECTS: "support, ci,support",
        SHADOW_WEBHOOK_TAGS: "prod, eu,prod",
        SHADOW_WEBHOOK_OUTCOMES: "policy_violation, escalated",
        SHADOW_WEBHOOK_URL: "https://hooks.example.com/shadow",
        SHADOW_WEBHOOK_EVENTS: "all",
        SHADOW_WEBHOOK_FORMAT: "slack",
        SHADOW_OTLP_EXPORT_URL: "http://collector.example.com:4318/v1/traces",
        SHADOW_OTLP_EXPORT_ENCODING: "json",
        SHADOW_INGEST_SAMPLE_RATE: "0.25",
        SHADOW_EXPORT_DIR: "/var/lib/shadow/export",
      },
    });
    try {
      const enabled = json<{ features: Record<string, unknown> }>(
        await configured.app.inject({ method: "GET", url: "/health" }),
      );
      expect(enabled.features).toEqual({
        auth: true,
        retention: {
          enabled: true,
          days: 30,
          intervalMinutes: 15,
          keepTag: "keep",
          keepCollected: false,
          projects: { ci: 7 },
        },
        sampling: { enabled: true, rate: 0.25 },
        otlp: {
          path: "/api/v1/otlp/v1/traces",
          defaultProject: "ingest",
          bufferSeconds: 30,
          export: { enabled: true, encoding: "json" },
        },
        webhook: {
          enabled: true,
          events: "all",
          format: "slack",
          projects: ["support", "ci"],
          tags: ["prod", "eu"],
          outcomes: ["policy_violation", "escalated"],
        },
        fileExport: { enabled: true, dir: "/var/lib/shadow/export" },
        s3Export: { enabled: false },
      });
    } finally {
      await configured.close();
    }
  });

  it("returns the not_found envelope for unknown routes", async () => {
    const response = await t.app.inject({ method: "GET", url: "/api/v1/nothing-here" });
    expect(response.statusCode).toBe(404);
    const body = json<ErrorEnvelope>(response);
    expect(body.error.code).toBe("not_found");
    expect(body.error.message).toContain("GET /api/v1/nothing-here");
    expect(body.error.requestId).toMatch(/^req_/);
    expect(response.headers["x-request-id"]).toBe(body.error.requestId);
  });

  it("echoes a caller supplied x-request-id", async () => {
    const response = await t.app.inject({
      method: "GET",
      url: "/api/v1/traces/trc_missing",
      headers: { "x-request-id": "client-req-42" },
    });
    expect(response.statusCode).toBe(404);
    expect(response.headers["x-request-id"]).toBe("client-req-42");
    expect(json<ErrorEnvelope>(response).error.requestId).toBe("client-req-42");
  });

  it("carries x-request-id on validation errors", async () => {
    const response = await t.app.inject({ method: "POST", url: "/api/v1/traces", payload: {} });
    expect(response.statusCode).toBe(400);
    const body = json<ErrorEnvelope>(response);
    expect(body.error.code).toBe("validation_error");
    expect(Array.isArray(body.error.details)).toBe(true);
    expect(response.headers["x-request-id"]).toBe(body.error.requestId);
  });

  it("rejects unsupported media types", async () => {
    const response = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      headers: { "content-type": "application/xml" },
      payload: "<trace/>",
    });
    expect(response.statusCode).toBe(415);
    const body = json<ErrorEnvelope>(response);
    expect(body.error.code).toBe("unsupported_media_type");
    expect(response.headers["x-request-id"]).toBe(body.error.requestId);
  });

  it("rejects malformed JSON with a 4xx envelope", async () => {
    const response = await t.app.inject({
      method: "POST",
      url: "/api/v1/traces",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(response.statusCode).toBe(400);
    const body = json<ErrorEnvelope>(response);
    expect(typeof body.error.code).toBe("string");
    expect(body.error.requestId).toBeDefined();
    expect(response.headers["x-request-id"]).toBe(body.error.requestId);
  });

  it("serves the OpenAPI document", async () => {
    const response = await t.app.inject({ method: "GET", url: "/openapi.json" });
    expect(response.statusCode).toBe(200);
    const body = json<{ openapi: string; paths: Record<string, unknown>; info: { title: string } }>(
      response,
    );
    expect(body.openapi).toBe("3.1.0");
    expect(body.info.title).toBe("Shadow API");
    for (const route of [
      "/api/v1/traces",
      "/api/v1/traces/{traceId}/events",
      "/api/v1/traces/{traceId}/forks",
      "/api/v1/branches/{branchId}/replay",
      "/api/v1/comparisons",
      "/api/v1/traces/import",
    ]) {
      expect(body.paths, route).toHaveProperty(route);
    }
  });

  it("answers CORS preflight for the configured origin", async () => {
    const response = await t.app.inject({
      method: "OPTIONS",
      url: "/api/v1/traces",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "POST" },
    });
    expect(response.statusCode).toBeLessThan(300);
    expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });

  it("lets a browser on the configured origin read the export headers", async () => {
    const response = await t.app.inject({
      url: "/api/v1/traces?format=csv",
      headers: { origin: "http://localhost:3000" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    const exposed = String(response.headers["access-control-expose-headers"])
      .split(",")
      .map((name) => name.trim().toLowerCase());
    expect(exposed).toEqual([
      "content-disposition",
      "x-request-id",
      "x-shadow-trace-count",
      "x-shadow-matched",
      "x-shadow-truncated",
      "x-shadow-missing",
    ]);
    // The headers it names are the ones the response carries.
    expect(response.headers["x-shadow-truncated"]).toBe("false");
    expect(response.headers["content-disposition"]).toContain("shadow-traces.csv");
    expect(response.headers["x-request-id"]).toBeTruthy();

    // Another origin is granted nothing.
    const other = await t.app.inject({
      url: "/api/v1/traces?format=csv",
      headers: { origin: "https://elsewhere.example" },
    });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
