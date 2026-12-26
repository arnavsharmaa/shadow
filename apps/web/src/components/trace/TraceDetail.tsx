"use client";

import { api } from "@/lib/api";
import { classNames } from "@/lib/format";
import { isErrorEvent, isPolicyViolationEvent } from "@shadow/core";
import type { Branch, ShadowEvent } from "@shadow/schemas";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, ErrorState, Kbd, Panel, Skeleton } from "../ui/primitives";
import { BranchGraph } from "./BranchGraph";
import { ActivityList } from "./ActivityList";
import { ComparisonList } from "./ComparisonList";
import { EventDetail } from "./EventDetail";
import { EventTree } from "./EventTree";
import { ForkDialog } from "./ForkDialog";
import { MatrixDialog } from "./MatrixDialog";
import { ShareDialog } from "./ShareDialog";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { StateInspector } from "./StateInspector";
import { Timeline } from "./Timeline";
import { TraceHeader } from "./TraceHeader";

const FORKABLE_PREFIXES = ["tool.", "model.", "policy.", "context.", "state.", "human.", "agent."];

export function isForkable(event: ShadowEvent): boolean {
  if (event.eventType === "fork.created" || event.eventType.startsWith("replay.")) return false;
  if (
    event.eventType === "trace.started" ||
    event.eventType === "trace.completed" ||
    event.eventType === "trace.failed"
  )
    return false;
  const shadow = event.metadata.shadow as { origin?: string } | undefined;
  if (shadow?.origin === "override") return false;
  return FORKABLE_PREFIXES.some((p) => event.eventType.startsWith(p));
}

export function TraceDetail({ traceId }: { traceId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryClient = useQueryClient();

  const detail = useQuery({ queryKey: ["trace", traceId], queryFn: () => api.trace(traceId) });
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, staleTime: 60_000 });
  // Older APIs do not report replayable agents; assume replay is possible then.
  const replayable =
    !health.data?.agents || !detail.data
      ? true
      : health.data.agents.replayable.includes(detail.data.trace.agentSlug);
  const branches = detail.data?.branches ?? [];
  const branchId = params.get("branch") ?? detail.data?.trace.rootBranchId ?? null;
  const branch = branches.find((b) => b.id === branchId) ?? null;

  const tree = useQuery({
    queryKey: ["tree", traceId, branchId],
    queryFn: () => api.tree(traceId, branchId ?? undefined),
    enabled: branchId !== null,
  });
  const events = useMemo(() => tree.data?.events ?? [], [tree.data]);
  const eventsById = useMemo(() => new Map(events.map((e) => [e.id, e])), [events]);

  const selectedId = params.get("event");
  const selected = selectedId ? (eventsById.get(selectedId) ?? null) : null;

  const navigate = useCallback(
    (patch: { branch?: string | null; event?: string | null }) => {
      const next = new URLSearchParams(params.toString());
      if (patch.branch !== undefined) {
        if (patch.branch === null) next.delete("branch");
        else next.set("branch", patch.branch);
      }
      if (patch.event !== undefined) {
        if (patch.event === null) next.delete("event");
        else next.set("event", patch.event);
      }
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [params, pathname, router],
  );

  const selectEvent = useCallback((id: string | null) => navigate({ event: id }), [navigate]);
  const selectBranch = useCallback(
    (id: string) => navigate({ branch: id, event: null }),
    [navigate],
  );

  // Default selection: the first error/policy violation if any, else the first tool call.
  useEffect(() => {
    if (selectedId || events.length === 0) return;
    const first =
      events.find(isErrorEvent) ??
      events.find(isPolicyViolationEvent) ??
      events.find((e) => e.eventType === "tool.request") ??
      events[0];
    if (first) selectEvent(first.id);
  }, [events, selectedId, selectEvent]);

  const [forkOpen, setForkOpen] = useState(false);
  /** What could not be done after the last fork was created (its replay, the comparison). */
  const [forkProblem, setForkProblem] = useState<string | null>(null);
  const [leftTab, setLeftTab] = useState<"events" | "branches" | "comparisons" | "activity">(
    "events",
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const comparisons = useQuery({
    queryKey: ["comparisons", traceId],
    queryFn: () => api.comparisons(traceId),
  });
  const [bottomOpen, setBottomOpen] = useState(true);

  const selectedIndex = selected ? events.findIndex((e) => e.id === selected.id) : -1;
  const moveSelection = useCallback(
    (delta: number) => {
      if (events.length === 0) return;
      const next = Math.min(
        events.length - 1,
        Math.max(0, (selectedIndex === -1 ? 0 : selectedIndex) + delta),
      );
      const event = events[next];
      if (event) selectEvent(event.id);
    },
    [events, selectedIndex, selectEvent],
  );

  const jumpTo = useCallback(
    (predicate: (e: ShadowEvent) => boolean) => {
      const found = events.find(predicate);
      if (found) selectEvent(found.id);
    },
    [events, selectEvent],
  );

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      )
        return;
      if (forkOpen || matrixOpen) return;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }
      if (shortcutsOpen) return;
      if (e.key === "n") {
        const input = document.querySelector<HTMLTextAreaElement>('[data-testid="note-input"]');
        if (input) {
          e.preventDefault();
          input.focus();
        }
      } else if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        moveSelection(1);
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        moveSelection(-1);
      } else if (e.key === "f" && selected && isForkable(selected)) {
        setForkOpen(true);
      } else if (e.key === "e") {
        jumpTo(isErrorEvent);
      } else if (e.key === "p") {
        jumpTo(isPolicyViolationEvent);
      } else if (e.key === "b") {
        setLeftTab((t) => (t === "events" ? "branches" : "events"));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [moveSelection, jumpTo, selected, forkOpen, matrixOpen, shortcutsOpen]);

  const refreshBranches = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["trace", traceId] }),
      queryClient.invalidateQueries({ queryKey: ["comparisons", traceId] }),
      queryClient.invalidateQueries({ queryKey: ["replays", traceId] }),
      // A replay replaces a branch's events.
      queryClient.invalidateQueries({ queryKey: ["tree", traceId] }),
      queryClient.invalidateQueries({ queryKey: ["audit", traceId] }),
    ]);
  }, [queryClient, traceId]);

  const updateTags = useCallback(
    async (change: { addTags?: string[]; removeTags?: string[] }) => {
      await api.updateTrace(traceId, change);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["trace", traceId] }),
        queryClient.invalidateQueries({ queryKey: ["traces"] }),
        queryClient.invalidateQueries({ queryKey: ["facets"] }),
      ]);
    },
    [queryClient, traceId],
  );

  if (detail.isError) return <ErrorState error={detail.error} retry={() => detail.refetch()} />;
  if (!detail.data || !branchId) {
    return (
      <div className="space-y-2 p-3" aria-busy="true" aria-label="Loading trace">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-[60vh] w-full" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col" data-testid="trace-detail">
      <TraceHeader
        trace={detail.data.trace}
        branches={branches}
        branch={branch}
        onSelectBranch={selectBranch}
        onOpenBranches={() => setLeftTab("branches")}
        onJumpError={() => jumpTo(isErrorEvent)}
        onJumpPolicy={() => jumpTo(isPolicyViolationEvent)}
        hasError={events.some(isErrorEvent)}
        hasPolicy={events.some(isPolicyViolationEvent)}
        onUpdateTags={updateTags}
        replayable={replayable}
        onShowShortcuts={() => setShortcutsOpen(true)}
        onShare={() => setShareOpen(true)}
      />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <ShareDialog
        traceId={detail.data.trace.id}
        open={shareOpen}
        onClose={() => setShareOpen(false)}
      />
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(280px,22%)_minmax(360px,1fr)_minmax(300px,28%)] gap-px bg-border">
        <Panel
          wrapHeader
          title={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="trace-tabs">
              <TabButton
                active={leftTab === "events"}
                onClick={() => setLeftTab("events")}
                testId="tab-events"
              >
                Execution
              </TabButton>
              <TabButton
                active={leftTab === "branches"}
                onClick={() => setLeftTab("branches")}
                testId="tab-branches"
              >
                Branches ({branches.length})
              </TabButton>
              <TabButton
                active={leftTab === "comparisons"}
                onClick={() => setLeftTab("comparisons")}
                testId="tab-comparisons"
              >
                Comparisons{comparisons.data ? ` (${comparisons.data.items.length})` : ""}
              </TabButton>
              <TabButton
                active={leftTab === "activity"}
                onClick={() => setLeftTab("activity")}
                testId="tab-activity"
              >
                Activity
              </TabButton>
            </span>
          }
          actions={
            leftTab === "events" ? (
              <span className="text-[10px] text-fg-faint">{events.length} events</span>
            ) : undefined
          }
          className="border-0"
        >
          {forkProblem && (
            <div
              role="alert"
              className="flex items-start gap-2 border-b border-err/40 bg-err-bg px-2.5 py-1.5 text-[11px] text-err"
              data-testid="fork-problem"
            >
              <span className="min-w-0 flex-1 break-words">{forkProblem}</span>
              <Button size="xs" variant="ghost" onClick={() => setForkProblem(null)}>
                Dismiss
              </Button>
            </div>
          )}
          {leftTab === "events" ? (
            tree.isError ? (
              <ErrorState error={tree.error} retry={() => tree.refetch()} />
            ) : tree.isLoading ? (
              <div className="space-y-1 p-2" aria-busy="true">
                {Array.from({ length: 12 }).map((_, i) => (
                  <Skeleton key={i} className="h-5 w-full" />
                ))}
              </div>
            ) : (
              <EventTree
                events={events}
                nodes={tree.data?.nodes ?? []}
                selectedId={selected?.id ?? null}
                onSelect={selectEvent}
                forkSequence={branch?.forkSequence ?? null}
              />
            )
          ) : leftTab === "branches" ? (
            <BranchGraph
              trace={detail.data.trace}
              branches={branches}
              events={events}
              currentBranchId={branchId}
              onSelectBranch={selectBranch}
              onChanged={refreshBranches}
              replayable={replayable}
            />
          ) : leftTab === "comparisons" ? (
            <ComparisonList traceId={traceId} />
          ) : (
            <ActivityList traceId={traceId} />
          )}
        </Panel>
        <Panel
          title={selected ? `${selected.eventType} · #${selected.sequence}` : "Event"}
          className="border-0"
          actions={
            selected && isForkable(selected) ? (
              <>
                {replayable && (
                  <Button
                    size="xs"
                    onClick={() => setMatrixOpen(true)}
                    title="Replay this step with several values of one context key"
                    data-testid="open-matrix"
                  >
                    Matrix
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="xs"
                  onClick={() => setForkOpen(true)}
                  data-testid="fork-from-here"
                >
                  Fork from here <Kbd>f</Kbd>
                </Button>
              </>
            ) : undefined
          }
        >
          {selected ? (
            <EventDetail
              event={selected}
              events={events}
              eventsById={eventsById}
              onSelect={selectEvent}
            />
          ) : (
            <div className="p-4 text-[12px] text-fg-muted">
              Select an event to inspect it. Use <Kbd>j</Kbd>/<Kbd>k</Kbd> to move.
            </div>
          )}
        </Panel>
        <Panel title="State inspector" className="border-0">
          <StateInspector traceId={traceId} branchId={branchId} event={selected} />
        </Panel>
      </div>
      <div
        className={classNames(
          "shrink-0 border-t border-border bg-panel",
          bottomOpen ? "h-56" : "h-8",
        )}
      >
        <div className="flex h-8 items-center justify-between px-2.5 text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
          <span>Timeline</span>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setBottomOpen((o) => !o)}
            aria-expanded={bottomOpen}
          >
            {bottomOpen ? "Collapse" : "Expand"}
          </Button>
        </div>
        {bottomOpen && (
          <Timeline
            events={events}
            selectedId={selected?.id ?? null}
            onSelect={selectEvent}
            forkSequence={branch?.forkSequence ?? null}
          />
        )}
      </div>
      {selected && branch && (
        <MatrixDialog
          key={matrixOpen ? `matrix:${branch.id}:${selected.id}` : "matrix-closed"}
          open={matrixOpen}
          onClose={() => setMatrixOpen(false)}
          traceId={traceId}
          branch={branch}
          event={selected}
          onDone={refreshBranches}
        />
      )}
      {selected && branch && (
        <ForkDialog
          key={forkOpen ? `${branch.id}:${selected.id}` : "closed"}
          open={forkOpen}
          onClose={() => setForkOpen(false)}
          traceId={traceId}
          branch={branch}
          branches={branches}
          event={selected}
          replayable={replayable}
          agentSlug={detail.data.trace.agentSlug}
          onCreated={async (created: Branch, comparisonId: string | null, problem?: string) => {
            setForkOpen(false);
            setForkProblem(problem ?? null);
            await refreshBranches();
            if (comparisonId) {
              router.push(
                `/traces/${encodeURIComponent(traceId)}/compare?comparison=${encodeURIComponent(comparisonId)}`,
              );
            } else {
              selectBranch(created.id);
            }
          }}
        />
      )}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
  testId,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-pressed={active}
      className={classNames(
        "rounded px-1.5 py-0.5 normal-case tracking-normal",
        active ? "bg-muted text-fg" : "text-fg-muted hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}
