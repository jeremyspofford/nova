import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { StatusDot } from "./StatusText.tsx";
import type { Status } from "./StatusText.tsx";

export interface SessionRowData {
  id: string;
  agent: string;
  project: string;
  /** What the session is about, in a few words. */
  title: string;
  namespace: string;
  status: Status;
  /**
   * The dot's words when the status word would not be true: "State unknown"
   * while the hub is not answering (shown with status "off"), "Seat not
   * connected" when no provider answers for the seat.
   */
  statusLabel?: string;
  /** Quiet right-hand metadata: "now", "22:47". */
  meta: string;
  /** When the session last changed (ISO 8601). Orders "recent" in the sidebar. */
  updated: string;
}

export interface SessionGroupData {
  machine: string;
  /** Plain words: "Hub · online", "Asleep". */
  machineStatus: string;
  machineState: Status;
  sessions: readonly SessionRowData[];
}

const STATUS_WORDS: Record<Status, string> = {
  live: "Running",
  attention: "Waiting for you",
  idle: "Idle",
  down: "Not responding",
  off: "Machine offline",
};

export interface SessionRowProps {
  s: SessionRowData;
  selected?: boolean;
  href?: string;
  onOpen?: (id: string) => void;
}

export function SessionRow({ s, selected, href, onOpen }: SessionRowProps) {
  return (
    <a
      className="nova-session-row"
      href={href ?? `#session/${s.id}`}
      aria-current={selected ? "page" : undefined}
      onClick={(e) => {
        if (onOpen) {
          e.preventDefault();
          onOpen(s.id);
        }
      }}
    >
      <StatusDot status={s.status} label={s.statusLabel ?? STATUS_WORDS[s.status]} />
      <span className="nova-session-main">
        <span className="nova-session-line">
          <span className="nova-session-agent">{s.agent}</span>
          <span className="nova-session-project">{s.project}</span>
        </span>
        <span className="nova-session-title">{s.title}</span>
      </span>
      <span className="nova-session-meta">{s.meta}</span>
    </a>
  );
}

/**
 * The sessions to show when only `count` fit: the selected one, then the most
 * recently updated, kept in their machine groups and original order. Groups
 * left with no sessions are dropped.
 */
export function recentSessions(
  groups: readonly SessionGroupData[],
  count: number,
  selectedId?: string,
): SessionGroupData[] {
  const all = groups.flatMap((g) => g.sessions);
  const ranked = [...all].sort((a, b) => {
    if (a.id === selectedId) return -1;
    if (b.id === selectedId) return 1;
    return b.updated.localeCompare(a.updated);
  });
  const keep = new Set(ranked.slice(0, Math.max(0, count)).map((s) => s.id));
  return groups
    .map((g) => ({ ...g, sessions: g.sessions.filter((s) => keep.has(s.id)) }))
    .filter((g) => g.sessions.length > 0);
}

export interface SessionListProps {
  groups: readonly SessionGroupData[];
  selectedId?: string | undefined;
  /** Shown instead of the groups when there are no sessions at all. */
  empty?: ReactNode;
  onOpen?: (id: string) => void;
  /**
   * Sidebar mode: the list never scrolls. It shows only as many recent
   * sessions as fit its container, then an "All sessions" row that opens the
   * full list as a page in the main surface. The selected session is always
   * shown: on a very short window it is shown alone, without its machine
   * heading.
   */
  fit?: { allHref: string; onAll?: () => void };
}

function Groups({
  groups,
  selectedId,
  onOpen,
  showEmptyGroups,
  headings = true,
}: {
  groups: readonly SessionGroupData[];
  selectedId: string | undefined;
  onOpen: ((id: string) => void) | undefined;
  showEmptyGroups: boolean;
  headings?: boolean;
}) {
  return (
    <>
      {groups
        .filter((g) => showEmptyGroups || g.sessions.length > 0)
        .map((g) => (
          <section key={g.machine} className="nova-session-group" aria-label={g.machine}>
            {headings ? (
              <h2 className="nova-session-machine">
                <span>{g.machine}</span>
                <span className="nova-session-machine-status" data-status={g.machineState}>
                  {g.machineStatus}
                </span>
              </h2>
            ) : null}
            {g.sessions.length === 0 ? <p className="nova-session-none">No sessions</p> : null}
            {g.sessions.map((s) =>
              onOpen ? (
                <SessionRow key={s.id} s={s} selected={s.id === selectedId} onOpen={onOpen} />
              ) : (
                <SessionRow key={s.id} s={s} selected={s.id === selectedId} />
              ),
            )}
          </section>
        ))}
    </>
  );
}

/** Sessions grouped machine -> agent -> project. */
export function SessionList({ groups, selectedId, empty, onOpen, fit }: SessionListProps) {
  const total = groups.reduce((n, g) => n + g.sessions.length, 0);
  const [count, setCount] = useState(total);
  // A different number of sessions: start again from the full list. (Done
  // during render, not in an effect, so it cannot undo the first shrink.)
  const [seenTotal, setSeenTotal] = useState(total);
  // Last resort on a very short window: the selected row alone, without its
  // machine heading, so the open session is never dropped from the sidebar.
  const [bare, setBare] = useState(false);
  if (total !== seenTotal) {
    setSeenTotal(total);
    setCount(total);
    setBare(false);
  }
  const hasSelected = selectedId !== undefined && groups.some((g) => g.sessions.some((s) => s.id === selectedId));
  const minCount = hasSelected ? 1 : 0;
  const ref = useRef<HTMLDivElement>(null);
  const measured = useRef<number>(-1);

  // Sidebar mode: drop the least recent session until the list fits its box,
  // never the selected one (its heading goes instead). Runs before paint, so
  // no partial list is ever shown.
  useLayoutEffect(() => {
    const box = ref.current?.parentElement;
    if (!fit || !box) return;
    measured.current = box.clientHeight;
    if (box.scrollHeight <= box.clientHeight + 0.5) return;
    if (count > minCount) setCount(count - 1);
    else if (hasSelected && !bare) setBare(true);
  });

  // When the box changes size, start again from the full list. The pass
  // counter forces a render (and so a fitting pass) even when count already
  // equals total -- otherwise React skips the render and a shrinking box is
  // left overflowing.
  const [, setPass] = useState(0);
  useEffect(() => {
    const box = ref.current?.parentElement;
    if (!fit || !box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (box.clientHeight === measured.current) return;
      setCount(total);
      setBare(false);
      setPass((p) => p + 1);
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, [fit, total]);

  if (total === 0 && !groups.some((g) => g.sessions.length === 0)) {
    return <div className="nova-session-empty">{empty ?? "No sessions"}</div>;
  }
  if (!fit) {
    return (
      <div className="nova-session-list">
        <Groups groups={groups} selectedId={selectedId} onOpen={onOpen} showEmptyGroups />
      </div>
    );
  }
  const shown = recentSessions(groups, Math.max(count, minCount), selectedId);
  return (
    <div ref={ref} className="nova-session-list" data-fit="">
      {total === 0 ? <div className="nova-session-empty">{empty ?? "No sessions"}</div> : null}
      <Groups groups={shown} selectedId={selectedId} onOpen={onOpen} showEmptyGroups={false} headings={!bare} />
      <a
        className="nova-session-all"
        href={fit.allHref}
        onClick={(e) => {
          if (fit.onAll) {
            e.preventDefault();
            fit.onAll();
          }
        }}
      >
        <span>All sessions</span>
        <span className="nova-session-meta">{total}</span>
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
      </a>
    </div>
  );
}
