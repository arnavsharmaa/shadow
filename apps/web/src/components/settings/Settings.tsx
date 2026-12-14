"use client";

import { api } from "@/lib/api";
import { describeWebhook } from "@/lib/features";
import { dateTime, relativeTime } from "@/lib/format";
import type { HealthFeatures } from "@/lib/api";
import { API_KEY_STATES, type ApiKey, type ApiKeyScope } from "@shadow/schemas";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { Badge, Button, EmptyState, ErrorState, Skeleton } from "../ui/primitives";
import { PricingTable } from "./PricingTable";

const SCOPES: { value: ApiKeyScope; label: string; help: string }[] = [
  {
    value: "ingest",
    label: "Ingest",
    help: "record traces: create, events, updates, artifacts, imports",
  },
  { value: "read", label: "Read", help: "read traces and statistics, change nothing" },
  { value: "admin", label: "Admin", help: "everything the API token can do, including keys" },
];

/** Idle times the key list can be narrowed to: keys not used for at least this many days. */
const IDLE_DAYS = [7, 30, 90] as const;

/** Horizons the key list can be narrowed to: working keys that expire within this many days. */
const EXPIRY_DAYS = [7, 30, 90] as const;

/** Keys that expire within this many days get a warning badge, so they are rotated in time. */
const KEY_EXPIRY_WARNING_DAYS = 7;

function daysUntil(iso: string, now: number): number {
  return Math.ceil((Date.parse(iso) - now) / 86_400_000);
}

/** One line per deployment feature, as `/health` reports it. */
function describeFeatures(f: HealthFeatures): { key: string; label: string; value: string }[] {
  return [
    {
      key: "auth",
      label: "Authentication",
      value: f.auth ? "token or API key required" : "off (SHADOW_API_TOKEN is not set)",
    },
    {
      key: "retention",
      label: "Retention",
      value: f.retention.enabled
        ? `traces older than ${f.retention.days ?? "?"} days${f.retention.failedDays !== undefined ? ` (failed ones older than ${f.retention.failedDays} days)` : ""} are deleted every ${f.retention.intervalMinutes ?? "?"} min${f.retention.keepTag ? `, except those tagged ${f.retention.keepTag}` : ""}${f.retention.keepCollected ? " or in a collection" : ""}`
        : "off",
    },
    {
      key: "sampling",
      label: "Sampling",
      value: f.sampling?.enabled
        ? `${Math.round(f.sampling.rate * 100)}% of new traces kept`
        : "off",
    },
    {
      key: "otlp",
      label: "OTLP ingestion",
      value: f.otlp ? `${f.otlp.path} (default project ${f.otlp.defaultProject})` : "unknown",
    },
    {
      key: "otlp-export",
      label: "OTLP export",
      value: f.otlp?.export?.enabled
        ? `finished traces are forwarded (${f.otlp.export.encoding ?? "protobuf"})`
        : "off",
    },
    {
      key: "webhook",
      label: "Webhook",
      value: describeWebhook(f.webhook),
    },
    {
      key: "file-export",
      label: "File export",
      value: f.fileExport?.enabled ? `bundles written to ${f.fileExport.dir ?? "?"}` : "off",
    },
    {
      key: "s3-export",
      label: "Object storage export",
      value: f.s3Export?.enabled
        ? `bundles uploaded to ${f.s3Export.bucket ?? "?"}${f.s3Export.prefix ? `/${f.s3Export.prefix}` : ""} at ${f.s3Export.endpoint ?? "?"}`
        : "off",
    },
  ];
}

/** Settings: API keys and the deployment's features. Health shows whether the API enforces authentication at all. */
export function Settings() {
  const queryClient = useQueryClient();
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, staleTime: 60_000 });
  const webhookTest = useMutation({ mutationFn: () => api.testWebhook() });
  const [stateFilter, setStateFilter] = useState<"" | (typeof API_KEY_STATES)[number]>("");
  const [idleFilter, setIdleFilter] = useState("");
  const [expiryFilter, setExpiryFilter] = useState("");
  const filtered = stateFilter !== "" || idleFilter !== "" || expiryFilter !== "";
  const keys = useQuery({
    queryKey: ["api-keys", stateFilter, idleFilter, expiryFilter],
    queryFn: () =>
      api.apiKeys({
        state: stateFilter || undefined,
        unusedDays: idleFilter ? Number(idleFilter) : undefined,
        expiringDays: expiryFilter ? Number(expiryFilter) : undefined,
      }),
    // Keep the rows on screen while a changed filter loads.
    placeholderData: keepPreviousData,
  });
  const facets = useQuery({ queryKey: ["facets"], queryFn: api.facets });
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiKeyScope>("ingest");
  const [project, setProject] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("");
  // Taken once per mount: expiry badges only need to be right to the minute.
  const [now] = useState(() => Date.now());
  const [issued, setIssued] = useState<{
    key: ApiKey;
    secret: string;
    how: "created" | "rotated";
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["api-keys"] });
  const create = useMutation({
    mutationFn: () =>
      api.createApiKey({
        name: name.trim(),
        scope,
        ...(scope !== "admin" && project ? { project } : {}),
        ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
      }),
    onSuccess: async (result) => {
      setIssued({ ...result, how: "created" });
      setCopied(false);
      setName("");
      setProject("");
      setExpiresInDays("");
      setError(null);
      await refresh();
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const revoke = useMutation({
    mutationFn: (key: ApiKey) => api.revokeApiKey(key.id),
    onSuccess: refresh,
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const rotate = useMutation({
    mutationFn: (key: ApiKey) => api.rotateApiKey(key.id),
    onSuccess: async (result) => {
      setIssued({ key: result.key, secret: result.secret, how: "rotated" });
      setCopied(false);
      setError(null);
      await refresh();
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  const copySecret = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const authOn = health.data?.features?.auth === true;

  return (
    <div className="flex h-full flex-col" data-testid="settings">
      <div className="flex items-center gap-3 border-b border-border bg-panel px-3 py-2 text-[12px]">
        <h1 className="text-[13px] font-semibold">Settings</h1>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3 text-[12px]">
        <section className="mb-3 max-w-4xl rounded border border-border bg-panel">
          <header className="border-b border-border px-3 py-2">
            <h2 className="text-[12px] font-semibold">Deployment</h2>
            {health.data?.features?.webhook?.enabled && (
              <span className="ml-auto flex items-center gap-2 text-[11px]">
                {webhookTest.data && (
                  <span
                    className={webhookTest.data.delivered ? "text-fg-muted" : "text-err"}
                    role="status"
                    data-testid="webhook-test-result"
                  >
                    {webhookTest.data.delivered
                      ? `delivered as ${webhookTest.data.format}, answered ${webhookTest.data.status} in ${webhookTest.data.durationMs} ms`
                      : `not delivered: ${webhookTest.data.error ?? "unknown error"}`}
                  </span>
                )}
                <Button
                  size="xs"
                  disabled={webhookTest.isPending}
                  onClick={() => webhookTest.mutate()}
                  title="Send a test notification to the configured webhook"
                  data-testid="webhook-test"
                >
                  Send test notification
                </Button>
              </span>
            )}
          </header>
          {health.isError ? (
            <ErrorState error={health.error} retry={() => health.refetch()} />
          ) : health.data?.features ? (
            <dl
              className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 px-3 py-2"
              data-testid="deployment-features"
            >
              {describeFeatures(health.data.features).map((row) => (
                <Fragment key={row.key}>
                  <dt className="text-fg-muted">{row.label}</dt>
                  <dd className="mono" data-testid={`feature-${row.key}`}>
                    {row.value}
                  </dd>
                </Fragment>
              ))}
            </dl>
          ) : (
            <div className="space-y-1 p-3" aria-busy="true">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-4 w-full" />
              ))}
            </div>
          )}
        </section>
        <PricingTable />
        <section className="max-w-4xl rounded border border-border bg-panel">
          <header className="flex items-center justify-between border-b border-border px-3 py-2">
            <h2 className="text-[12px] font-semibold">API keys</h2>
            {health.data && (
              <span className="text-[11px] text-fg-muted" data-testid="auth-state">
                {authOn
                  ? "The API requires a token or key on every request."
                  : "The API is open: SHADOW_API_TOKEN is not set, so keys are not checked yet."}
              </span>
            )}
          </header>
          <p className="px-3 pt-2 text-fg-muted">
            Keys let a deployment record or read traces without the admin token. An ingest or read
            key can be pinned to one project. Secrets are shown once; only a hash is stored.
          </p>
          <form
            className="flex flex-wrap items-end gap-2 px-3 py-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) create.mutate();
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-fg-muted">Name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="ci-ingest"
                maxLength={64}
                className="h-7 w-44 rounded border border-border bg-bg px-2"
                data-testid="key-name"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-fg-muted">Scope</span>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as ApiKeyScope)}
                className="h-7 rounded border border-border bg-bg px-1"
                data-testid="key-scope"
              >
                {SCOPES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
            {scope !== "admin" && (
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-fg-muted">Pin to project (optional)</span>
                <input
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                  list="key-projects"
                  placeholder="any project"
                  maxLength={64}
                  className="h-7 w-40 rounded border border-border bg-bg px-2"
                  data-testid="key-project"
                />
                <datalist id="key-projects">
                  {(facets.data?.projects ?? []).map((p) => (
                    <option key={p.slug} value={p.slug} />
                  ))}
                </datalist>
              </label>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-fg-muted">Expires after (days)</span>
              <input
                type="number"
                min={1}
                max={365}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                placeholder="never"
                className="h-7 w-24 rounded border border-border bg-bg px-2"
                data-testid="key-expires"
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              disabled={!name.trim() || create.isPending}
              data-testid="create-key"
            >
              Create key
            </Button>
            <span className="text-[11px] text-fg-faint">
              {SCOPES.find((s) => s.value === scope)?.help}
            </span>
          </form>
          {issued && (
            <div
              className="mx-3 mb-3 rounded border border-ok/40 bg-ok-bg p-3"
              role="status"
              data-testid="issued-key"
            >
              <div className="font-semibold">
                Key {issued.key.name} {issued.how}. Copy the secret now; it will not be shown again.
                {issued.how === "rotated" ? " The previous secret has stopped working." : ""}
              </div>
              <div className="mt-1 flex items-center gap-2">
                <code className="mono select-all break-all" data-testid="issued-secret">
                  {issued.secret}
                </code>
                <Button size="xs" onClick={copySecret} data-testid="copy-secret">
                  {copied ? "Copied" : "Copy"}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setIssued(null)}>
                  Dismiss
                </Button>
              </div>
            </div>
          )}
          {error && (
            <p
              className="mx-3 mb-3 rounded border border-err/40 bg-err-bg p-2 text-err"
              role="alert"
            >
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3 border-t border-border px-3 py-2 text-[11px] text-fg-muted">
            <label className="flex items-center gap-1">
              Show
              <select
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value as typeof stateFilter)}
                className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
                data-testid="key-state-filter"
              >
                <option value="">all keys</option>
                {API_KEY_STATES.map((state) => (
                  <option key={state} value={state}>
                    {state}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              Not used for
              <select
                value={idleFilter}
                onChange={(e) => setIdleFilter(e.target.value)}
                className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
                data-testid="key-idle-filter"
              >
                <option value="">any time</option>
                {IDLE_DAYS.map((days) => (
                  <option key={days} value={days}>
                    {days} days
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              Expiring within
              <select
                value={expiryFilter}
                onChange={(e) => setExpiryFilter(e.target.value)}
                className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
                data-testid="key-expiry-filter"
              >
                <option value="">any time</option>
                {EXPIRY_DAYS.map((days) => (
                  <option key={days} value={days}>
                    {days} days
                  </option>
                ))}
              </select>
            </label>
            {keys.data && (
              <span className="ml-auto" data-testid="key-count">
                {keys.data.items.length} {keys.data.items.length === 1 ? "key" : "keys"}
              </span>
            )}
          </div>
          {keys.isError ? (
            <ErrorState error={keys.error} retry={() => keys.refetch()} />
          ) : !keys.data ? (
            <div className="space-y-1 p-3" aria-busy="true">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-full" />
            </div>
          ) : keys.data.items.length === 0 ? (
            filtered ? (
              <EmptyState title="No keys match">
                Change the filters above to see other keys.
              </EmptyState>
            ) : (
              <EmptyState title="No API keys yet">
                Create one above or with `shadow keys create`.
              </EmptyState>
            )
          ) : (
            <table
              className="w-full border-collapse border-t border-border"
              data-testid="key-table"
            >
              <thead className="text-left text-[11px] uppercase tracking-wide text-fg-muted">
                <tr>
                  <th className="px-3 py-1">Name</th>
                  <th className="px-3 py-1">Scope</th>
                  <th className="px-3 py-1">Project</th>
                  <th className="px-3 py-1">Prefix</th>
                  <th className="px-3 py-1">Last used</th>
                  <th className="px-3 py-1">Created</th>
                  <th className="px-3 py-1">Expires</th>
                  <th className="px-3 py-1" />
                </tr>
              </thead>
              <tbody>
                {keys.data.items.map((key) => (
                  <tr
                    key={key.id}
                    className="border-t border-border"
                    data-testid="key-row"
                    data-key-name={key.name}
                  >
                    <td className="px-3 py-1.5 font-medium">{key.name}</td>
                    <td className="px-3 py-1.5">
                      <Badge tone={key.scope === "admin" ? "warn" : "muted"}>{key.scope}</Badge>
                    </td>
                    <td className="px-3 py-1.5">
                      {key.project ?? <span className="text-fg-faint">any</span>}
                    </td>
                    <td className="mono px-3 py-1.5">{key.prefix}…</td>
                    <td className="px-3 py-1.5" title={key.lastUsedAt ?? ""}>
                      {key.lastUsedAt ? relativeTime(key.lastUsedAt) : "never"}
                    </td>
                    <td className="px-3 py-1.5">{dateTime(key.createdAt)}</td>
                    <td
                      className="px-3 py-1.5"
                      title={key.expiresAt ?? ""}
                      data-testid="key-expiry"
                    >
                      {key.expiresAt ? (
                        dateTime(key.expiresAt)
                      ) : (
                        <span className="text-fg-faint">never</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      {key.revokedAt ? (
                        <Badge tone="err">revoked</Badge>
                      ) : key.expiresAt && Date.parse(key.expiresAt) <= now ? (
                        <Badge tone="warn">expired</Badge>
                      ) : (
                        <>
                          {key.expiresAt &&
                            daysUntil(key.expiresAt, now) <= KEY_EXPIRY_WARNING_DAYS && (
                              <Badge
                                tone="warn"
                                title={`Expires ${dateTime(key.expiresAt)}; rotate it before then`}
                                className="mr-2"
                              >
                                <span data-testid="key-expiring">
                                  expires in {daysUntil(key.expiresAt, now)}d
                                </span>
                              </Badge>
                            )}
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => rotate.mutate(key)}
                            data-testid="rotate-key"
                          >
                            Rotate
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => revoke.mutate(key)}
                            data-testid="revoke-key"
                          >
                            Revoke
                          </Button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
