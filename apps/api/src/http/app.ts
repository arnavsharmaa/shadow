import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { LogController } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import type { Logger } from "pino";
import { ZodError, z } from "zod";
import { corsOrigins, type ApiConfig } from "../config.js";
import { createSampler, type Sampler } from "../sampling.js";
import { ApiError } from "../errors.js";
import type { ServiceContext } from "../services/context.js";
import { batchRoutes } from "./routes/batch.js";
import { viewRoutes } from "./routes/views.js";
import { auditRoutes } from "./routes/audit.js";
import { shareRoutes } from "./routes/shares.js";
import { alertRoutes } from "./routes/alerts.js";
import { collectionRoutes } from "./routes/collections.js";
import { importRoutes } from "./routes/import.js";
import { keyRoutes } from "./routes/keys.js";
import { webhookRoutes } from "./routes/webhook.js";
import { KEY_PREFIX, authenticateApiKey, scopeAllows } from "../services/keys.js";
import { enforceProjectScope } from "./project-scope.js";
import { MAX_JSON_DEPTH, nestsDeeperThan, nulIssues } from "./input.js";
import { storableJson } from "../services/storable.js";
import type { ApiKey } from "@shadow/schemas";
import { branchRoutes } from "./routes/branches.js";
import { comparisonRoutes } from "./routes/comparisons.js";
import { otlpRoutes } from "./routes/otlp.js";
import { healthRoutes } from "./routes/health.js";
import { metricsRoutes } from "./routes/metrics.js";
import { projectRoutes } from "./routes/projects.js";
import { traceRoutes } from "./routes/traces.js";

export const API_VERSION = "0.1.0";

/** How a request was authenticated, once `SHADOW_API_TOKEN` is set. */
export type RequestAuth = { kind: "token" } | { kind: "key"; key: ApiKey };

declare module "fastify" {
  interface FastifyInstance {
    services: ServiceContext;
    apiConfig: ApiConfig;
    sampler: Sampler;
  }
  interface FastifyRequest {
    auth: RequestAuth | null;
  }
}

export interface BuildAppOptions {
  config: ApiConfig;
  services: ServiceContext;
  logger: Logger;
}

/** Response headers a browser client on an allowed origin may read. */
export const EXPOSED_HEADERS = [
  "content-disposition",
  "x-request-id",
  "x-shadow-trace-count",
  "x-shadow-matched",
  "x-shadow-truncated",
  "x-shadow-missing",
] as const;

export async function buildApp(options: BuildAppOptions) {
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: options.config.SHADOW_MAX_BODY_BYTES,
    requestIdHeader: "x-request-id",
    genReqId: () => `req_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
    // Request logging is handled by the onResponse hook below (one structured
    // line per request with the request id and duration).
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: false,
  });
  app.decorate("services", options.services);
  app.decorate("apiConfig", options.config);
  app.decorate("sampler", createSampler(options.config.SHADOW_INGEST_SAMPLE_RATE));
  app.decorateRequest("auth", null);
  app.addHook("preHandler", (request, reply) =>
    enforceProjectScope(options.services, request, reply),
  );
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Input no schema can rule out for every route at once; refused or repaired before validation.
  app.addHook("preValidation", async (request) => {
    const issues = [...nulIssues(request.params), ...nulIssues(request.query)];
    if (nestsDeeperThan(request.body, MAX_JSON_DEPTH)) {
      issues.push({ path: "/", message: `must not nest deeper than ${MAX_JSON_DEPTH} levels` });
    }
    if (issues.length > 0) {
      throw new ApiError(400, "validation_error", "request validation failed", issues);
    }
    // What agents record is kept even when the database could not hold it as it came.
    request.body = storableJson(request.body);
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  const expectedToken = options.config.SHADOW_API_TOKEN;
  if (expectedToken) {
    const expectedDigest = createHash("sha256").update(expectedToken).digest();
    app.addHook("onRequest", async (request, reply) => {
      if (!request.url.startsWith("/api/") && request.url !== "/metrics") return;
      // Share links carry their own capability token (see services/shares.ts).
      if (request.url.startsWith("/api/v1/shared/")) return;
      const header = request.headers.authorization ?? "";
      const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
      const digest = createHash("sha256").update(presented).digest();
      if (presented.length > 0 && timingSafeEqual(digest, expectedDigest)) {
        request.auth = { kind: "token" };
        return;
      }
      const key = presented.startsWith(KEY_PREFIX)
        ? await authenticateApiKey(options.services, presented)
        : null;
      if (!key) {
        reply.header("www-authenticate", 'Bearer realm="shadow"');
        return reply.status(401).send({
          error: {
            code: "unauthorized",
            message: "a valid bearer token is required (SHADOW_API_TOKEN or an API key)",
            requestId: request.id,
          },
        });
      }
      request.auth = { kind: "key", key };
      if (!scopeAllows(key.scope, request.method, request.url)) {
        return reply.status(403).send({
          error: {
            code: "forbidden",
            message: `API key '${key.name}' has scope '${key.scope}', which does not allow ${request.method} ${request.url.split("?")[0]}`,
            requestId: request.id,
          },
        });
      }
    });
  }
  if (options.config.SHADOW_RATE_LIMIT_PER_MINUTE > 0) {
    // Per-client budget for the API surface; health, metrics and docs stay unlimited. A request
    // authenticated with an API key is budgeted per key (the auth hook above runs first), so
    // deployments behind one proxy or NAT address do not share a single budget.
    await app.register(rateLimit, {
      global: true,
      max: options.config.SHADOW_RATE_LIMIT_PER_MINUTE,
      timeWindow: 60_000,
      allowList: (request) => !request.url.startsWith("/api/"),
      keyGenerator: (request) =>
        request.auth?.kind === "key" ? `key:${request.auth.key.id}` : request.ip,
      // The plugin throws this object; the error handler below turns it into the envelope.
      errorResponseBuilder: (_request, context) => ({
        statusCode: 429,
        code: "rate_limited",
        message: `rate limit of ${context.max} requests per minute exceeded; retry in ${context.after}`,
        max: context.max,
        retryAfterMs: context.ttl,
      }),
    });
  }

  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "unmatched";
    if (route !== "/metrics") {
      options.services.metrics.httpRequests.inc({
        method: request.method,
        route,
        status: String(reply.statusCode),
      });
      options.services.metrics.httpDuration.observe(
        { method: request.method, route },
        reply.elapsedTime,
      );
    }
    request.log.info(
      {
        requestId: request.id,
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      "request completed",
    );
  });

  await app.register(cors, {
    origin: corsOrigins(options.config),
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    // A browser hides every response header outside a short safelist unless the server names
    // it, so a page on another origin could not tell that an export was cut or how to name it.
    exposedHeaders: [...EXPOSED_HEADERS],
  });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Shadow API",
        description:
          "Time-travel debugging for AI agents: trace ingestion, state reconstruction, forks, deterministic replay and branch comparison.",
        version: API_VERSION,
        license: { name: "Apache-2.0" },
      },
      tags: [
        { name: "health" },
        { name: "projects" },
        { name: "traces" },
        { name: "events" },
        { name: "branches" },
        { name: "forks" },
        { name: "replays" },
        { name: "comparisons" },
        { name: "artifacts" },
        { name: "transfer" },
        { name: "views" },
        { name: "audit" },
        { name: "sharing" },
        { name: "alerts" },
        { name: "collections" },
        { name: "keys" },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        code: "not_found",
        message: `route ${request.method} ${request.url} does not exist`,
        requestId: request.id,
      },
    });
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = request.id;
    if (error instanceof ApiError) {
      if (error.status >= 500) request.log.error({ err: error, requestId }, error.message);
      reply.status(error.status).send({
        error: { code: error.code, message: error.message, details: error.details, requestId },
      });
      return;
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      reply.status(400).send({
        error: {
          code: "validation_error",
          message: "request validation failed",
          details: error.validation.map((v) => ({
            path: v.instancePath,
            message: v.message,
            params: v.params,
          })),
          requestId,
        },
      });
      return;
    }
    if (error instanceof ZodError) {
      reply.status(400).send({
        error: {
          code: "validation_error",
          message: z.prettifyError(error),
          details: error.issues,
          requestId,
        },
      });
      return;
    }
    if (isResponseSerializationError(error)) {
      request.log.error({ err: error, requestId }, "response serialization failed");
      reply.status(500).send({
        error: {
          code: "serialization_error",
          message: "response did not match its schema",
          requestId,
        },
      });
      return;
    }
    const fastifyError = error as {
      code?: string;
      statusCode?: number;
      message?: string;
      max?: number;
      retryAfterMs?: number;
    };
    if (fastifyError.statusCode === 400) {
      reply.status(400).send({
        error: { code: "bad_request", message: fastifyError.message ?? "bad request", requestId },
      });
      return;
    }
    if (fastifyError.statusCode === 429) {
      reply.status(429).send({
        error: {
          code: "rate_limited",
          message: fastifyError.message ?? "rate limit exceeded",
          details: { max: fastifyError.max, retryAfterMs: fastifyError.retryAfterMs },
          requestId,
        },
      });
      return;
    }
    if (fastifyError.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      reply.status(413).send({
        error: {
          code: "payload_too_large",
          message: `request body exceeds ${options.config.SHADOW_MAX_BODY_BYTES} bytes`,
          requestId,
        },
      });
      return;
    }
    if (
      fastifyError.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" ||
      fastifyError.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
    ) {
      reply.status(415).send({
        error: {
          code: "unsupported_media_type",
          message: fastifyError.message ?? "unsupported media type",
          requestId,
        },
      });
      return;
    }
    if (fastifyError.statusCode && fastifyError.statusCode < 500) {
      reply.status(fastifyError.statusCode).send({
        error: {
          code: fastifyError.code ?? "bad_request",
          message: fastifyError.message ?? "bad request",
          requestId,
        },
      });
      return;
    }
    request.log.error({ err: error, requestId, url: request.url }, "unhandled error");
    reply
      .status(500)
      .send({ error: { code: "internal_error", message: "internal server error", requestId } });
  });

  await app.register(healthRoutes, { config: options.config });
  await app.register(metricsRoutes);
  await app.register(projectRoutes, { prefix: "/api/v1" });
  await app.register(traceRoutes, { prefix: "/api/v1" });
  await app.register(branchRoutes, { prefix: "/api/v1" });
  await app.register(comparisonRoutes, { prefix: "/api/v1" });
  await app.register(batchRoutes, { prefix: "/api/v1" });
  await app.register(viewRoutes, { prefix: "/api/v1" });
  await app.register(auditRoutes, { prefix: "/api/v1" });
  await app.register(shareRoutes, { prefix: "/api/v1" });
  await app.register(alertRoutes, { prefix: "/api/v1" });
  await app.register(collectionRoutes, { prefix: "/api/v1" });
  await app.register(importRoutes, { prefix: "/api/v1" });
  await app.register(keyRoutes, { prefix: "/api/v1" });
  await app.register(webhookRoutes, { prefix: "/api/v1" });
  await app.register(otlpRoutes, {
    prefix: "/api/v1",
    defaultProject: options.config.SHADOW_OTLP_DEFAULT_PROJECT,
  });

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
  return app;
}

export type ShadowApp = Awaited<ReturnType<typeof buildApp>>;
