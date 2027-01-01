import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) =>
    typeof v === "boolean" ? v : ["1", "true", "yes", "on"].includes(v.toLowerCase()),
  );

/** A comma-separated list without blanks or repeats; empty counts as unset. */
const csvList = z
  .string()
  .optional()
  .transform((v) => {
    const items = (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return items.length > 0 ? [...new Set(items)] : undefined;
  });

/** An optional `http(s)` URL; blank values count as unset. */
/** An optional string; blank counts as unset. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const optionalHttpUrl = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v.trim() === "") return undefined;
    try {
      const parsed = new URL(v.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
      return parsed.toString();
    } catch {
      ctx.addIssue({ code: "custom", message: "must be an http(s) URL" });
      return z.NEVER;
    }
  });

/** A positive number of days, or unset when empty. */
const optionalDays = z
  .union([z.string(), z.number()])
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || (typeof v === "string" && v.trim() === "")) return undefined;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0) {
      ctx.addIssue({ code: "custom", message: "must be a positive number of days" });
      return z.NEVER;
    }
    return n;
  });

const configSchema = z.object({
  DATABASE_URL: z.string().optional(),
  SHADOW_DATA_DIR: z.string().default(".shadow/data"),
  SHADOW_API_HOST: z.string().default("127.0.0.1"),
  SHADOW_API_PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  SHADOW_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  SHADOW_AUTO_MIGRATE: boolish.default(true),
  SHADOW_AUTO_SEED: boolish.default(true),
  SHADOW_MAX_BODY_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(10 * 1024 * 1024),
  SHADOW_REDACT_PATTERNS: z.string().default(""),
  SHADOW_CORS_ORIGINS: z.string().default("http://localhost:3000,http://127.0.0.1:3000"),
  /** Comma-separated ES modules exporting AgentDefinitions to make replayable. */
  SHADOW_REPLAY_MODULES: z.string().default(""),
  /**
   * Seconds an agent program may take to run one replay before the replay is abandoned as
   * failed. Wall time, unlike a replay's `maxDurationMs` budget; 0 waits for as long as it takes.
   */
  SHADOW_REPLAY_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  /** When set, every /api/* request must carry `Authorization: Bearer <token>`. */
  SHADOW_API_TOKEN: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  /** Requests per client IP per minute on /api/* (0 disables rate limiting). */
  SHADOW_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(1_000_000).default(0),
  /** Outgoing webhook for finished traces (unset disables notifications). */
  SHADOW_WEBHOOK_URL: optionalHttpUrl,
  /** HMAC-SHA256 secret used to sign webhook bodies (`x-shadow-signature-256`). */
  SHADOW_WEBHOOK_SECRET: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  /** Which finished traces to notify about. */
  SHADOW_WEBHOOK_EVENTS: z.enum(["policy_violations", "failures", "all"]).default("failures"),
  /** Only finished traces of these projects notify (comma-separated slugs; unset = every project). */
  SHADOW_WEBHOOK_PROJECTS: csvList,
  /** Only finished traces carrying one of these tags notify (comma-separated; unset = any). */
  SHADOW_WEBHOOK_TAGS: csvList,
  /**
   * Only finished traces whose outcome is of one of these kinds notify (comma-separated, such
   * as `policy_violation,escalated`; `none` stands for traces without an outcome; unset = any).
   */
  SHADOW_WEBHOOK_OUTCOMES: csvList,
  /**
   * Only finished traces whose estimated cost reached this many US dollars notify (0, the
   * default, notifies whatever they cost).
   */
  SHADOW_WEBHOOK_MIN_COST: z.coerce.number().min(0).default(0),
  /** Body shape: Shadow's JSON notification, or a Slack-compatible chat message. */
  SHADOW_WEBHOOK_FORMAT: z.enum(["json", "slack", "discord"]).default("json"),
  /** Public base URL of the web app, used for links in chat notifications. */
  SHADOW_WEB_URL: optionalHttpUrl,
  /** Project slug for OTLP traces whose resource has no `service.namespace`. */
  SHADOW_OTLP_DEFAULT_PROJECT: z.string().min(1).max(64).default("otel"),
  /**
   * How long the spans of an OTLP trace whose root span has not ended are held before they
   * are stored, so a trace exported across batches gets one ordering (0 = store at once).
   */
  SHADOW_OTLP_BUFFER_SECONDS: z.coerce.number().int().min(0).max(3600).default(0),
  /** OTLP/HTTP traces endpoint that finished traces are forwarded to (unset disables). */
  SHADOW_OTLP_EXPORT_URL: optionalHttpUrl,
  /** Extra request headers for the collector: `name=value` pairs separated by commas. */
  SHADOW_OTLP_EXPORT_HEADERS: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  /** Encoding for forwarded traces; protobuf is what collectors expect by default. */
  SHADOW_OTLP_EXPORT_ENCODING: z.enum(["protobuf", "json"]).default("protobuf"),
  /** Directory that finished traces are written to as bundles (unset disables). */
  SHADOW_EXPORT_DIR: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  /** Bucket that finished traces are uploaded to as bundles (unset disables S3 export). */
  SHADOW_EXPORT_S3_BUCKET: optionalText,
  /** S3-compatible endpoint; defaults to the regional AWS endpoint. */
  SHADOW_EXPORT_S3_ENDPOINT: optionalHttpUrl,
  SHADOW_EXPORT_S3_REGION: z.string().trim().min(1).max(64).default("us-east-1"),
  /** Key prefix (folder) inside the bucket, without leading or trailing slashes. */
  SHADOW_EXPORT_S3_PREFIX: z
    .string()
    .optional()
    .transform((v) => v?.trim().replace(/^\/+|\/+$/g, "") || undefined),
  SHADOW_EXPORT_S3_ACCESS_KEY_ID: optionalText,
  SHADOW_EXPORT_S3_SECRET_ACCESS_KEY: optionalText,
  /** Temporary credentials (STS) carry a session token as well. */
  SHADOW_EXPORT_S3_SESSION_TOKEN: optionalText,
  /** Delete traces older than this many days (unset disables retention). */
  SHADOW_RETENTION_DAYS: optionalDays,
  /**
   * Failed traces (including policy violations) are kept for this many days instead of the
   * window that applies to their project, since failures are what gets debugged later. Unset
   * keeps them on the same clock as every other trace.
   */
  SHADOW_RETENTION_FAILED_DAYS: optionalDays,
  /** Delete audit entries older than this many days (unset keeps them forever). */
  SHADOW_AUDIT_RETENTION_DAYS: optionalDays,
  /**
   * Per-project retention, `slug=days` pairs separated by commas (`support=90,ci=7`). A listed
   * project keeps its traces for its own number of days instead of SHADOW_RETENTION_DAYS, and
   * is swept even when the global retention is off.
   */
  SHADOW_RETENTION_PROJECT_DAYS: z
    .string()
    .optional()
    .transform((v, ctx) => {
      const out: Record<string, number> = {};
      for (const item of (v ?? "").split(",")) {
        const pair = item.trim();
        if (!pair) continue;
        const index = pair.indexOf("=");
        const slug = index > 0 ? pair.slice(0, index).trim() : "";
        const n = Number(pair.slice(index + 1).trim());
        if (!slug || index <= 0 || !Number.isFinite(n) || n <= 0) {
          ctx.addIssue({
            code: "custom",
            message: `'${pair}' is not <project>=<positive days>`,
          });
          return z.NEVER;
        }
        out[slug] = n;
      }
      return out;
    }),
  /** Traces tagged with this are exempt from retention (empty disables the exemption). */
  SHADOW_RETENTION_KEEP_TAG: z
    .string()
    .max(64)
    .default("keep")
    .transform((v) => (v.trim().length > 0 ? v.trim() : undefined)),
  /** Whether retention leaves traces that are in a collection alone (default: yes). */
  SHADOW_RETENTION_KEEP_COLLECTED: boolish.default(true),
  /** How often the retention sweep runs (minutes). */
  SHADOW_RETENTION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(10_080).default(60),
  /** Fraction of new traces the API stores, 0 to 1 (default 1: everything). */
  SHADOW_INGEST_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
  /** JSON price list that adds to or overrides the built-in model prices. */
  SHADOW_PRICING_FILE: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
  /** How often alert rules are evaluated (minutes); 0 turns the timer off. */
  SHADOW_ALERT_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).default(5),
  NODE_ENV: z.string().default("development"),
});

export type ApiConfig = z.infer<typeof configSchema>;

/** Load `.env` from the repo root (or cwd) without overriding real env vars. */
export function loadDotEnv(): void {
  const candidates = [path.resolve(process.cwd(), ".env"), path.resolve(repoRoot(), ".env")];
  for (const file of candidates) {
    if (existsSync(file)) {
      try {
        process.loadEnvFile(file);
      } catch {
        // Ignore malformed .env files; explicit env always wins.
      }
      return;
    }
  }
}

/** Nearest ancestor directory containing `pnpm-workspace.yaml`, else cwd. */
export function repoRoot(from: string = process.cwd()): string {
  let current = path.resolve(from);
  for (let i = 0; i < 10; i++) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(from);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  }
  const config = parsed.data;
  if (!path.isAbsolute(config.SHADOW_DATA_DIR)) {
    config.SHADOW_DATA_DIR = path.resolve(repoRoot(), config.SHADOW_DATA_DIR);
  }
  return config;
}

export function corsOrigins(config: ApiConfig): string[] {
  return config.SHADOW_CORS_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
