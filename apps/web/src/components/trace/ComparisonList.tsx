"use client";

import { api, ApiRequestError } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import type { Comparison } from "@shadow/schemas";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, Dialog, EmptyState, ErrorState, Skeleton } from "../ui/primitives";

type OutcomeFilter = "changed" | "same";

const OUTCOME_FILTERS: { value: OutcomeFilter; label: string }[] = [
  { value: "changed", label: "Outcome changed" },
  { value: "same", label: "Same outcome" },
];

/** The API's `stale` filter: overtaken by a later replay of one of the branches, or not. */
type StaleFilter = "true" | "false";

const STALE_FILTERS: { value: StaleFilter; label: string }[] = [
  { value: "true", label: "Outdated only" },
  { value: "false", label: "Current only" },
];

/** What the listed comparisons have in common, for the line that says none has it. */
function describeFilters(outcome?: OutcomeFilter, stale?: StaleFilter): string {
  const parts: string[] = [];
  if (outcome) parts.push(outcome === "same" ? "has the same outcome" : "has a changed outcome");
  if (stale) parts.push(stale === "true" ? "is outdated" : "is current");
  return parts.join(" and ");
}

/**
 * Saved comparisons involving this trace, newest first, optionally only those whose two
 * branches ended differently or alike, and only those a later replay made outdated or left
 * current, with a CSV download of what is listed. Each can be deleted; its branches stay.
 */
export function ComparisonList({ traceId }: { traceId: string }) {
  const queryClient = useQueryClient();
  const [outcome, setOutcome] = useState<OutcomeFilter | undefined>(undefined);
  const [stale, setStale] = useState<StaleFilter | undefined>(undefined);
  const filtered = outcome !== undefined || stale !== undefined;
  const [deleting, setDeleting] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api.deleteComparison(deleting.id).catch((error: unknown) => {
        // Already deleted elsewhere: the list only has to catch up.
        if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
      });
      await Promise.all([
        // Every filter of the list, and the count on the tab.
        queryClient.invalidateQueries({ queryKey: ["comparisons", traceId] }),
        queryClient.invalidateQueries({ queryKey: ["audit", traceId] }),
      ]);
      setDeleting(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const comparisons = useQuery({
    // Unfiltered, this is the query the tab's count already made.
    queryKey: filtered
      ? ["comparisons", traceId, outcome ?? "", stale ?? ""]
      : ["comparisons", traceId],
    queryFn: () => api.comparisons(traceId, { outcome, stale }),
  });
  if (comparisons.isError)
    return <ErrorState error={comparisons.error} retry={() => comparisons.refetch()} />;
  const items = comparisons.data?.items;
  if (items?.length === 0 && !filtered) {
    return (
      <EmptyState title="No comparisons yet">
        Fork an event and run the counterfactual, or tick two traces in the explorer, to create one.
      </EmptyState>
    );
  }
  return (
    <>
      {/* In a narrow panel the second filter and the download go under the first. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-[11px] text-fg-muted">
        <label className="flex items-center gap-1">
          Show
          <select
            value={outcome ?? ""}
            onChange={(e) =>
              setOutcome(OUTCOME_FILTERS.find((f) => f.value === e.target.value)?.value)
            }
            className="h-6 rounded border border-border bg-bg px-1 text-[11px] text-fg"
            data-testid="comparison-outcome"
          >
            <option value="">All</option>
            {OUTCOME_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <select
          value={stale ?? ""}
          onChange={(e) => setStale(STALE_FILTERS.find((f) => f.value === e.target.value)?.value)}
          className="h-6 rounded border border-border bg-bg px-1 text-[11px] text-fg"
          aria-label="Outdated or current"
          title="A comparison is outdated once one of its branches was replayed after it was made"
          data-testid="comparison-stale-filter"
        >
          <option value="">Outdated and current</option>
          {STALE_FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <a
          href={api.comparisonsCsvUrl({ traceId, outcome, stale })}
          className="ml-auto inline-flex h-6 items-center rounded border border-border px-2 hover:bg-hover"
          download
          data-testid="comparison-csv"
        >
          Download CSV
        </a>
      </div>
      {!items ? (
        <div className="space-y-1 p-2" aria-busy="true">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <p className="px-3 py-4 text-[12px] text-fg-muted" data-testid="comparison-none">
          No comparison of this trace {describeFilters(outcome, stale)}.
        </p>
      ) : (
        <ul className="divide-y divide-border" data-testid="comparison-list">
          {items.map((c) => (
            <ComparisonRow
              key={c.id}
              comparison={c}
              traceId={traceId}
              onDelete={() => {
                setDeleteError(null);
                setDeleting(c);
              }}
            />
          ))}
        </ul>
      )}
      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete comparison"
        width="max-w-md"
        testId="delete-comparison-dialog"
      >
        <div className="space-y-3 p-4 text-[12px]">
          <p>
            Delete the comparison of{" "}
            <span className="mono font-semibold">{deleting?.result.base.name}</span> with{" "}
            <span className="mono font-semibold">{deleting?.result.target.name}</span>
            {deleting ? ` made ${relativeTime(deleting.createdAt)}` : ""}? Both branches and their
            events are kept, and they can be compared again.
          </p>
          {deleteError && (
            <p role="alert" className="text-err" data-testid="delete-comparison-error">
              {deleteError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => void remove()}
              disabled={busy}
              data-testid="confirm-delete-comparison"
            >
              Delete comparison
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

function ComparisonRow({
  comparison,
  traceId,
  onDelete,
}: {
  comparison: Comparison;
  traceId: string;
  onDelete: () => void;
}) {
  const r = comparison.result;
  const crossTrace = comparison.targetTraceId !== null && comparison.targetTraceId !== traceId;
  const otherTrace = comparison.traceId !== traceId;
  return (
    <li
      className="relative"
      data-testid="comparison-row"
      data-comparison-id={comparison.id}
      data-outcome={r.outcome.changed ? "changed" : "same"}
      data-stale={comparison.stale ? "true" : "false"}
    >
      <Link
        href={`/traces/${encodeURIComponent(comparison.traceId)}/compare?comparison=${encodeURIComponent(comparison.id)}`}
        className="block px-3 py-2 text-[12px] hover:bg-hover"
        data-testid="comparison-link"
      >
        {/* Room on the first line for the Delete button, which sits over the row's corner. */}
        <div className="flex items-center gap-2 pr-16">
          <span className="mono font-medium">{r.base.name}</span>
          <span className="text-fg-faint">vs</span>
          <span className="mono font-medium">{r.target.name}</span>
          {(crossTrace || otherTrace) && (
            <Badge tone="info" title="The other branch belongs to a different trace">
              cross-trace
            </Badge>
          )}
          <span className="ml-auto text-[11px] text-fg-faint" title={comparison.createdAt}>
            {relativeTime(comparison.createdAt)}
          </span>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
          <Badge tone={r.outcome.changed ? "warn" : "muted"}>
            {r.outcome.changed
              ? `outcome: ${r.outcome.base?.label ?? "-"} → ${r.outcome.target?.label ?? "-"}`
              : "same outcome"}
          </Badge>
          {comparison.stale && (
            <Badge
              tone="warn"
              title="A branch was replayed after this comparison was made, so it describes events that the replay replaced. Open it to compare the branches again."
            >
              <span data-testid="comparison-stale">outdated</span>
            </Badge>
          )}
          <span className="truncate" data-testid="comparison-divergence">
            {r.firstDivergence
              ? `diverges at #${r.firstDivergence.sequence}: ${r.firstDivergence.summary}`
              : "identical execution"}
          </span>
        </div>
      </Link>
      <Button
        size="xs"
        variant="ghost"
        className="absolute right-2 top-1.5"
        onClick={onDelete}
        aria-label={`Delete the comparison of ${r.base.name} with ${r.target.name} made ${relativeTime(comparison.createdAt)}`}
        data-testid="comparison-delete"
      >
        Delete
      </Button>
    </li>
  );
}
