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
  /** Quiet right-hand metadata: "now", "10:04", "until 14:00". */
  meta: string;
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

export function SessionRow({ s, selected, href }: { s: SessionRowData; selected?: boolean; href?: string }) {
  return (
    <a className="nova-session-row" href={href ?? `#session/${s.id}`} aria-current={selected ? "page" : undefined}>
      <StatusDot status={s.status} label={STATUS_WORDS[s.status]} />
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

export interface SessionListProps {
  groups: readonly SessionGroupData[];
  selectedId?: string;
  /** Shown instead of the groups when there are none. */
  empty?: ReactNode;
}

/** Sessions grouped machine -> agent -> project. */
export function SessionList({ groups, selectedId, empty }: SessionListProps) {
  if (groups.length === 0) return <div className="nova-session-empty">{empty ?? "No sessions"}</div>;
  return (
    <div className="nova-session-list">
      {groups.map((g) => (
        <section key={g.machine} className="nova-session-group" aria-label={g.machine}>
          <h2 className="nova-session-machine">
            <span>{g.machine}</span>
            <span className="nova-session-machine-status" data-status={g.machineState}>
              {g.machineStatus}
            </span>
          </h2>
          {g.sessions.map((s) => (
            <SessionRow key={s.id} s={s} selected={s.id === selectedId} />
          ))}
        </section>
      ))}
    </div>
  );
}
