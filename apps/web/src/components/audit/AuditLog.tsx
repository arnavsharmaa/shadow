"use client";

import { api } from "@/lib/api";
import { actionGroups, dayBounds, describeAudit, targetNoun } from "@/lib/audit";
import { dateTime, relativeTime } from "@/lib/format";
import { AUDIT_ACTIONS } from "@shadow/schemas";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useAddressPatch } from "@/lib/useAddressPatch";
import { useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { JsonView } from "../json/JsonView";
import { Badge, Button, EmptyState, ErrorState, Skeleton } from "../ui/primitives";

/** Counts by action or by actor; a name narrows the log to it, unless it already is the filter. */
function SummaryTable({
  heading,
  rows,
  total,
  picked,
  onPick,
  testId,
}: {
  heading: string;
  rows: { name: string; count: number }[];
  total: number;
  picked: string | undefined;
  onPick: (name: string) => void;
  testId: string;
}) {
  return (
    <table className="w-full border-collapse self-start">
      <thead className="text-left text-[11px] uppercase tracking-wide text-fg-muted">
        <tr>
          <th className="py-1">{heading}</th>
          <th className="py-1 text-right">Entries</th>
          <th className="py-1 text-right">Share</th>
        </tr>
      </thead>
      <tbody className="tabular">
        {rows.map((row) => (
          <tr
            key={row.name}
            className="border-t border-border"
            data-testid={testId}
            data-name={row.name}
          >
            <td className="py-1">
              {row.name === picked ? (
                <span className="mono">{row.name}</span>
              ) : (
                <button
                  type="button"
                  className="mono text-accent hover:underline"
                  onClick={() => onPick(row.name)}
                  title={`Show only the entries of ${row.name}`}
                >
                  {row.name}
                </button>
              )}
            </td>
            <td className="py-1 text-right">{row.count}</td>
            <td className="py-1 text-right text-fg-muted">
              {Math.round((row.count / total) * 100)}%
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Every action of one kind at once, such as `key.*` for created, rotated and revoked keys. */
const ACTION_GROUPS = actionGroups(AUDIT_ACTIONS);

/**
 * The whole audit log, newest first, with action, actor, target and day-range filters and
 * cursor paging, and on request a summary of what the filters match.
 */
export function AuditLog() {
  const setParams = useAddressPatch();
  const params = useSearchParams();
  const action = params.get("action") ?? undefined;
  const actor = params.get("actor") ?? undefined;
  const targetType = params.get("targetType") ?? undefined;
  const targetId = params.get("targetId") ?? undefined;
  const from = params.get("from") ?? undefined;
  const to = params.get("to") ?? undefined;
  // The address keeps the days as they were picked; the API takes the instants they span.
  const range = {
    from: from ? dayBounds(from)?.start : undefined,
    to: to ? dayBounds(to)?.end : undefined,
  };
  const cursor = params.get("cursor") ?? undefined;
  const [actorInput, setActorInput] = useState(actor ?? "");
  const [fromInput, setFromInput] = useState(from ?? "");
  const [toInput, setToInput] = useState(to ?? "");
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const summary = useQuery({
    queryKey: ["audit-summary", action, actor, targetType, targetId, from, to],
    queryFn: () => api.auditSummary({ action, actor, targetType, targetId, ...range }),
    enabled: summaryOpen,
  });
  const log = useQuery({
    queryKey: ["audit-log", action, actor, targetType, targetId, from, to, cursor],
    queryFn: () =>
      api.auditLog({ action, actor, targetType, targetId, cursor, limit: 50, ...range }),
    refetchInterval: cursor ? false : 30_000,
  });

  return (
    <div className="flex h-full flex-col" data-testid="audit-log">
      <div className="flex flex-wrap items-center gap-3 border-b border-border bg-panel px-3 py-2 text-[12px]">
        <h1 className="text-[13px] font-semibold">Audit log</h1>
        <label className="flex items-center gap-1 text-[11px] text-fg-muted">
          Action
          <select
            value={action ?? ""}
            onChange={(e) => setParams({ action: e.target.value || undefined, cursor: undefined })}
            className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
            data-testid="audit-action"
          >
            <option value="">All</option>
            <optgroup label="Every action of a kind">
              {ACTION_GROUPS.map((group) => (
                <option key={group} value={group}>
                  {group}
                </option>
              ))}
            </optgroup>
            <optgroup label="One action">
              {AUDIT_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <form
          className="flex items-center gap-1 text-[11px] text-fg-muted"
          onSubmit={(e) => {
            e.preventDefault();
            if (fromInput && toInput && fromInput > toInput) {
              setRangeError("From must not be after To.");
              return;
            }
            setRangeError(null);
            setParams({
              actor: actorInput.trim() || undefined,
              from: fromInput || undefined,
              to: toInput || undefined,
              cursor: undefined,
            });
          }}
        >
          <label htmlFor="audit-actor">Actor</label>
          <input
            id="audit-actor"
            value={actorInput}
            onChange={(e) => setActorInput(e.target.value)}
            placeholder="anyone"
            className="h-7 w-36 rounded border border-border bg-bg px-2 text-[12px] text-fg placeholder:text-fg-faint"
            data-testid="audit-actor"
          />
          <label htmlFor="audit-from">From</label>
          <input
            id="audit-from"
            type="date"
            value={fromInput}
            onChange={(e) => setFromInput(e.target.value)}
            className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
            data-testid="audit-from"
          />
          <label htmlFor="audit-to">To</label>
          <input
            id="audit-to"
            type="date"
            value={toInput}
            onChange={(e) => setToInput(e.target.value)}
            className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
            data-testid="audit-to"
          />
          <Button type="submit" size="xs" data-testid="audit-filter">
            Filter
          </Button>
          {rangeError && (
            <span className="text-err" role="alert" data-testid="audit-range-error">
              {rangeError}
            </span>
          )}
        </form>
        {targetId && (
          <span
            className="flex items-center gap-1 rounded border border-border bg-bg py-0.5 pl-2 pr-1 text-[11px]"
            data-testid="audit-target-filter"
          >
            Only {targetNoun(targetType ?? "target")} <span className="mono">{targetId}</span>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                setParams({ targetType: undefined, targetId: undefined, cursor: undefined })
              }
              title="Show every target again"
              data-testid="audit-target-clear"
            >
              Clear
            </Button>
          </span>
        )}
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto"
          onClick={() => setSummaryOpen((shown) => !shown)}
          aria-expanded={summaryOpen}
          aria-controls="audit-summary"
          data-testid="audit-summary-toggle"
        >
          Summary
        </Button>
        <a
          href={api.auditCsvUrl({ action, actor, targetType, targetId, ...range })}
          className="inline-flex h-6 items-center rounded border border-border px-2 text-[11px] text-fg-muted hover:bg-hover"
          download
          data-testid="audit-csv"
        >
          Download CSV
        </a>
        <span className="ml-auto text-[11px] text-fg-faint">
          Actors are self-reported unless a request used an API key.
        </span>
      </div>
      {summaryOpen && (
        <section
          id="audit-summary"
          className="max-h-72 shrink-0 overflow-auto border-b border-border px-3 py-2 text-[12px]"
          aria-label="Summary of the matching entries"
          data-testid="audit-summary"
        >
          {summary.isError ? (
            <ErrorState error={summary.error} retry={() => summary.refetch()} />
          ) : !summary.data ? (
            <Skeleton className="h-16 w-full" />
          ) : summary.data.total === 0 ? (
            <p className="text-fg-muted" data-testid="audit-summary-total">
              No entries match.
            </p>
          ) : (
            <>
              <p className="mb-2 text-fg-muted" data-testid="audit-summary-total">
                {summary.data.total} {summary.data.total === 1 ? "entry" : "entries"}
                {summary.data.firstAt && summary.data.lastAt && (
                  <>
                    {" "}
                    from {dateTime(summary.data.firstAt)} to {dateTime(summary.data.lastAt)}
                  </>
                )}
              </p>
              <div className="grid grid-cols-1 gap-x-8 gap-y-3 md:grid-cols-2">
                <SummaryTable
                  heading="Action"
                  rows={summary.data.actions.map((row) => ({ name: row.action, count: row.count }))}
                  total={summary.data.total}
                  picked={action}
                  onPick={(name) => setParams({ action: name, cursor: undefined })}
                  testId="audit-summary-action"
                />
                <SummaryTable
                  heading="Actor"
                  rows={summary.data.actors.map((row) => ({ name: row.actor, count: row.count }))}
                  total={summary.data.total}
                  picked={actor}
                  onPick={(name) => {
                    setActorInput(name);
                    setParams({ actor: name, cursor: undefined });
                  }}
                  testId="audit-summary-actor"
                />
              </div>
            </>
          )}
        </section>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {log.isError ? (
          <ErrorState error={log.error} retry={() => log.refetch()} />
        ) : !log.data ? (
          <div className="space-y-1 p-3" aria-busy="true">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        ) : log.data.items.length === 0 ? (
          <EmptyState title="Nothing recorded">
            Forks, replays, deletions, imports, shares, keys and settings changes show up here.
          </EmptyState>
        ) : (
          <table className="w-full border-collapse text-[12px]">
            <thead className="sticky top-0 bg-panel text-left text-[11px] uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-3 py-1.5">When</th>
                <th className="px-3 py-1.5">Actor</th>
                <th className="px-3 py-1.5">What</th>
                <th className="px-3 py-1.5">Trace</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {log.data.items.map((entry) => (
                <Fragment key={entry.id}>
                  <tr
                    className="border-t border-border"
                    data-testid="audit-row"
                    data-action={entry.action}
                  >
                    <td className="whitespace-nowrap px-3 py-1.5" title={dateTime(entry.at)}>
                      {relativeTime(entry.at)}
                    </td>
                    <td className="px-3 py-1.5">
                      <Badge
                        tone={entry.actor.startsWith("key:") ? "info" : "muted"}
                        title={
                          entry.actor.startsWith("key:")
                            ? "authenticated with an API key"
                            : undefined
                        }
                      >
                        {entry.actor}
                      </Badge>
                    </td>
                    <td className="px-3 py-1.5">
                      {describeAudit(entry)}
                      <span className="mono ml-2 text-[10px] text-fg-faint">{entry.action}</span>
                    </td>
                    <td className="px-3 py-1.5">
                      {entry.traceId ? (
                        <Link
                          href={`/traces/${encodeURIComponent(entry.traceId)}`}
                          className="mono text-accent hover:underline"
                        >
                          {entry.traceId}
                        </Link>
                      ) : (
                        <span className="text-fg-faint">–</span>
                      )}
                    </td>
                    <td className="space-x-1 whitespace-nowrap px-3 py-1.5 text-right">
                      {!(entry.targetType === targetType && entry.targetId === targetId) && (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            setParams({
                              targetType: entry.targetType,
                              targetId: entry.targetId,
                              cursor: undefined,
                            })
                          }
                          title={`Show only what happened to this ${targetNoun(entry.targetType)}`}
                          data-testid="audit-target"
                        >
                          History
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setOpen(open === entry.id ? null : entry.id)}
                        aria-expanded={open === entry.id}
                        data-testid="audit-details"
                      >
                        {open === entry.id ? "Hide" : "Details"}
                      </Button>
                    </td>
                  </tr>
                  {open === entry.id && (
                    <tr className="bg-bg-muted">
                      <td colSpan={5} className="px-3 py-2">
                        <JsonView
                          label="Details"
                          value={{
                            target: `${entry.targetType} ${entry.targetId}`,
                            requestId: entry.requestId,
                            ...entry.details,
                          }}
                          defaultExpandDepth={1}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {log.data && (log.data.nextCursor || cursor) && (
        <div className="flex items-center justify-end gap-2 border-t border-border bg-panel px-3 py-1.5 text-[11px]">
          <Button size="xs" disabled={!cursor} onClick={() => setParams({ cursor: undefined })}>
            Newest
          </Button>
          <Button
            size="xs"
            disabled={!log.data.nextCursor}
            onClick={() => setParams({ cursor: log.data?.nextCursor ?? undefined })}
            data-testid="audit-older"
          >
            Older
          </Button>
        </div>
      )}
    </div>
  );
}
