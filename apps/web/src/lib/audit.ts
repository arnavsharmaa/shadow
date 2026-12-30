import type { AuditEntry } from "@shadow/schemas";

const LABELS: Record<string, string> = {
  "trace.updated": "updated the trace",
  "trace.deleted": "deleted the trace",
  "trace.imported": "imported the trace",
  "traces.pruned": "pruned traces",
  "traces.tagged": "tagged traces",
  "fork.created": "forked",
  "matrix.run": "ran a scenario matrix",
  "replay.run": "replayed",
  "branch.updated": "renamed or edited a branch",
  "branch.deleted": "deleted a branch",
  "comparison.created": "compared branches",
  "comparison.deleted": "deleted a comparison",
  "artifact.created": "attached an artifact",
  "batch.run": "ran a batch counterfactual",
  "batch.queued": "queued a batch job",
  "batch.cancelled": "cancelled a batch job",
  "view.saved": "saved a shared view",
  "view.deleted": "deleted a shared view",
  "share.created": "created a share link",
  "share.revoked": "revoked a share link",
  "alert.created": "created an alert rule",
  "alert.updated": "changed an alert rule",
  "alert.deleted": "deleted an alert rule",
  "collection.created": "created a collection",
  "collection.updated": "changed a collection",
  "collection.deleted": "deleted a collection",
  "collection.traces_added": "added traces to a collection",
  "collection.traces_removed": "removed a trace from a collection",
  "key.created": "created an API key",
  "key.rotated": "rotated an API key",
  "key.revoked": "revoked an API key",
};

/**
 * The instants at which a calendar day (`YYYY-MM-DD`, as a date input gives it) starts and ends
 * in the browser's time zone, or `null` when the text is not a day that exists.
 */
export function dayBounds(day: string): { start: string; end: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = (hours: number, minutes: number, seconds: number, ms: number): Date => {
    const instant = new Date(0);
    instant.setFullYear(year, month - 1, date);
    instant.setHours(hours, minutes, seconds, ms);
    return instant;
  };
  const start = at(0, 0, 0, 0);
  // A day that does not exist, such as 02-30, would roll over into the next month.
  if (start.getMonth() !== month - 1 || start.getDate() !== date) return null;
  return { start: start.toISOString(), end: at(23, 59, 59, 999).toISOString() };
}

const TARGET_NOUNS = new Map([
  ["key", "API key"],
  ["view", "shared view"],
  ["alert", "alert rule"],
  ["job", "batch job"],
]);

/** What an audit entry's target type is called in a sentence; unknown types read as they are. */
export function targetNoun(targetType: string): string {
  return TARGET_NOUNS.get(targetType) ?? targetType;
}

/**
 * The groups that hold more than one of the given actions, as the API's `action` filter takes
 * them (`key.*`), in the order their first action appears.
 */
export function actionGroups(actions: readonly string[]): string[] {
  const sizes = new Map<string, number>();
  for (const action of actions) {
    const dot = action.indexOf(".");
    if (dot <= 0) continue;
    const kind = action.slice(0, dot);
    sizes.set(kind, (sizes.get(kind) ?? 0) + 1);
  }
  return [...sizes].filter(([, size]) => size > 1).map(([kind]) => `${kind}.*`);
}

/** One line saying what an audit entry did, from its action and details. */
export function describeAudit(entry: AuditEntry): string {
  const d = entry.details;
  const name = typeof d.name === "string" ? d.name : null;
  // Revoking every link of a trace is one entry that carries how many went.
  if (entry.action === "share.revoked" && typeof d.count === "number") {
    return `revoked ${d.count} share link${d.count === 1 ? "" : "s"} at once`;
  }
  switch (entry.action) {
    case "fork.created":
      return `forked ${name ?? entry.targetId}`;
    case "replay.run":
      return `replayed ${entry.targetId} (${String(d.status ?? "?")})`;
    case "branch.deleted":
      return `deleted branch ${name ?? entry.targetId}`;
    case "branch.updated": {
      const changes = d.changes as { name?: unknown } | undefined;
      return typeof changes?.name === "string"
        ? `renamed ${entry.targetId} to ${changes.name}`
        : `edited branch ${entry.targetId}`;
    }
    case "comparison.deleted":
      return typeof d.base === "string" && typeof d.target === "string"
        ? `deleted the comparison of ${d.base} with ${d.target}`
        : "deleted a comparison";
    case "artifact.created":
      return `attached ${String(d.kind ?? "an artifact")}${name ? ` "${name}"` : ""}`;
    case "traces.pruned":
      return `pruned ${String(d.deleted ?? "?")} trace(s) started before ${String(d.before ?? "?")}`;
    case "traces.tagged": {
      const list = (value: unknown) => (Array.isArray(value) ? value.map(String).join(", ") : "");
      const changes = [
        list(d.add) ? `added ${list(d.add)}` : "",
        list(d.remove) ? `removed ${list(d.remove)}` : "",
      ].filter((part) => part.length > 0);
      return `${changes.join(" and ") || "edited tags"} on ${String(d.updated ?? "?")} trace(s)`;
    }
    case "trace.deleted":
      return `deleted trace ${name ?? entry.targetId}`;
    case "key.created":
      return `created API key ${name ?? entry.targetId} (${String(d.scope ?? "?")})`;
    case "key.rotated":
      return `rotated API key ${name ?? entry.targetId}`;
    case "key.revoked":
      return `revoked API key ${name ?? entry.targetId}`;
    case "collection.traces_added": {
      const ids = Array.isArray(d.traceIds) ? d.traceIds.length : 0;
      return `added ${ids} trace(s) to collection ${name ?? entry.targetId}`;
    }
    default: {
      const label = LABELS[entry.action] ?? entry.action;
      return name && !label.includes(name) ? `${label}: ${name}` : label;
    }
  }
}
