import { createRedactor, parsePatternList } from "@shadow/core";
import { loadConfig, loadDotEnv, repoRoot } from "./config.js";
import { createDatabase } from "./db/client.js";
import { buildApp } from "./http/app.js";
import { createLogger } from "./logger.js";
import { createDefaultRegistry, loadReplayModules, parseModuleList } from "./replay/registry.js";
import { createWebhook } from "./notify/webhook.js";
import { createFileExporter } from "./export/file.js";
import { createS3Exporter, s3Endpoint } from "./export/s3.js";
import { createOtlpForwarder } from "./otlp/forwarder.js";
import { createOtlpBuffer } from "./otlp/buffer.js";
import { createOtlpBufferFlusher } from "./otlp/import.js";
import { loadPricing } from "./pricing.js";
import { failInterruptedJobs } from "./services/batch.js";
import { failInterruptedReplays } from "./services/branches.js";
import { createRetention } from "./retention.js";
import { createAlertEvaluator } from "./alerts.js";
import { isDatabaseEmpty, seedDemoData } from "./seed/seed.js";
import { createServiceContext } from "./services/context.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger({
    level: config.SHADOW_LOG_LEVEL,
    pretty: process.stdout.isTTY && config.NODE_ENV !== "production",
    redactPatterns: config.SHADOW_REDACT_PATTERNS,
  });

  const handle = await createDatabase({
    url: config.DATABASE_URL,
    dataDir: config.SHADOW_DATA_DIR,
  });
  logger.info({ database: handle.location, kind: handle.kind }, "database connected");
  if (config.SHADOW_AUTO_MIGRATE) {
    await handle.migrate();
    logger.info("migrations applied");
  }

  const registry = createDefaultRegistry();
  for (const loaded of await loadReplayModules(
    registry,
    parseModuleList(config.SHADOW_REPLAY_MODULES, repoRoot()),
  )) {
    logger.info({ module: loaded.modulePath, agents: loaded.slugs }, "replay module loaded");
  }

  const webhook = createWebhook({ config, logger });
  if (webhook.enabled) {
    logger.info(
      {
        url: config.SHADOW_WEBHOOK_URL,
        events: config.SHADOW_WEBHOOK_EVENTS,
        format: config.SHADOW_WEBHOOK_FORMAT,
        signed: Boolean(config.SHADOW_WEBHOOK_SECRET),
      },
      "webhook enabled",
    );
  }
  const pricing = await loadPricing(config.SHADOW_PRICING_FILE);
  if (config.SHADOW_PRICING_FILE) {
    logger.info(
      { file: config.SHADOW_PRICING_FILE, models: pricing.list().length },
      "pricing file loaded",
    );
  }
  const otlpForwarder = createOtlpForwarder({ config, logger });
  if (otlpForwarder.enabled) {
    logger.info(
      { url: config.SHADOW_OTLP_EXPORT_URL, encoding: config.SHADOW_OTLP_EXPORT_ENCODING },
      "otlp forwarding enabled",
    );
  }
  const otlpBuffer = createOtlpBuffer({ windowSeconds: config.SHADOW_OTLP_BUFFER_SECONDS });
  const fileExporter = createFileExporter({ config, logger });
  if (fileExporter.enabled) {
    logger.info({ dir: config.SHADOW_EXPORT_DIR }, "file export enabled");
  }
  const s3Exporter = createS3Exporter({ config, logger });
  if (s3Exporter.enabled) {
    logger.info(
      {
        bucket: config.SHADOW_EXPORT_S3_BUCKET,
        endpoint: s3Endpoint(config),
        prefix: config.SHADOW_EXPORT_S3_PREFIX,
      },
      "s3 export enabled",
    );
  } else if (config.SHADOW_EXPORT_S3_BUCKET) {
    logger.warn(
      "SHADOW_EXPORT_S3_BUCKET is set but SHADOW_EXPORT_S3_ACCESS_KEY_ID or SHADOW_EXPORT_S3_SECRET_ACCESS_KEY is missing; s3 export stays off",
    );
  }
  const services = createServiceContext({
    handle,
    logger,
    registry,
    redactor: createRedactor({
      additionalKeyPatterns: parsePatternList(config.SHADOW_REDACT_PATTERNS),
    }),
    webhook,
    otlpForwarder,
    otlpBuffer,
    fileExporter,
    s3Exporter,
    pricing,
    replayTimeoutMs: config.SHADOW_REPLAY_TIMEOUT_SECONDS * 1000,
  });

  const interrupted = await failInterruptedJobs(services);
  if (interrupted > 0)
    logger.warn({ jobs: interrupted }, "marked interrupted batch jobs as failed");
  const stranded = await failInterruptedReplays(services);
  if (stranded > 0) logger.warn({ replays: stranded }, "marked interrupted replays as failed");

  if (config.SHADOW_AUTO_SEED && (await isDatabaseEmpty(services))) {
    logger.info("database is empty; seeding demo data");
    await seedDemoData(services);
  }

  const app = await buildApp({ config, services, logger });
  const retention = createRetention({ services, config, logger });
  const alertEvaluator = createAlertEvaluator({ services, config, logger });
  const otlpFlusher = createOtlpBufferFlusher({ services, logger });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutting down");
    const timer = setTimeout(() => {
      logger.error("shutdown timed out; exiting");
      process.exit(1);
    }, 10_000);
    timer.unref();
    try {
      retention.stop();
      alertEvaluator.stop();
      await app.close();
      // Held OTLP spans are stored before the database goes away.
      await otlpFlusher.stop();
      await webhook.settle();
      await otlpForwarder.settle();
      await fileExporter.settle();
      await s3Exporter.settle();
      await services.jobs.stop();
      await handle.close();
      logger.info("shutdown complete");
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "error during shutdown");
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "unhandled promise rejection");
  });

  await app.listen({ host: config.SHADOW_API_HOST, port: config.SHADOW_API_PORT });
  retention.start();
  alertEvaluator.start();
  otlpFlusher.start();
  logger.info(
    {
      url: `http://${config.SHADOW_API_HOST}:${config.SHADOW_API_PORT}`,
      docs: `http://${config.SHADOW_API_HOST}:${config.SHADOW_API_PORT}/docs`,
    },
    "shadow api listening",
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
