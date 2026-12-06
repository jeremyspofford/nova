import { useId } from "react";
import type { ReactNode } from "react";
import { StatusDot } from "./StatusText.tsx";
import type { Status } from "./StatusText.tsx";

export interface ActivityRowData {
  id: string;
  /** What the work is for, in plain words. At most two lines here; the whole text is on its page. */
  title: string;
  href: string;
  status: Status;
  /**
   * The state in a few plain words, then what it is doing: "Running ·
   * counted 3 of 7 files". One line, cut short when long, so a row never
   * changes height while its words change.
   */
  line: string;
  /** Let `line` take two lines: a question the owner has to read. For words that do not keep changing. */
  wrapLine?: boolean;
  /** How long, e.g. "4m 12s". In a column of fixed width: it may change every second without moving anything. */
  time: ReactNode;
  /** The quiet rest of the last line: spend, machine, seat. */
  facts: string;
  /** Icon buttons at the row's end (Pause, Stop). Outside the row's link. */
  actions?: ReactNode;
  /** Shown under the row, in place: a ConfirmBar, or a Notice about its last action. */
  below?: ReactNode;
  /** Work this one started (a coordinator's subagents), shown indented under it. */
  children?: readonly ActivityRowData[];
}

export interface ActivityListProps {
  /** Names the list for assistive tech: "Running now", "Subagents of ...". */
  label: string;
  items: readonly ActivityRowData[];
  onOpen: (id: string) => void;
}

const linkId = (id: string) => `nova-activity-${id}`;

/** Puts keyboard focus on a row's link (it moved to another list, or its button went away). False when it is not shown. */
export function focusActivity(id: string): boolean {
  const el = document.getElementById(linkId(id));
  // Where focus goes is never a reason to scroll.
  el?.focus({ preventScroll: true });
  return el !== null;
}

function Row({ item, onOpen }: { item: ActivityRowData; onOpen: (id: string) => void }) {
  const base = useId();
  return (
    <li className="nova-activity-item">
      <div className="nova-activity-row">
        <a
          id={linkId(item.id)}
          className="nova-activity-link"
          href={item.href}
          aria-labelledby={`${base}-title`}
          aria-describedby={`${base}-line ${base}-facts`}
          onClick={(e) => {
            // A modified click is the browser's (a new tab), as on BackLink.
            if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            onOpen(item.id);
          }}
        >
          <StatusDot status={item.status} />
          <span className="nova-activity-main">
            <span id={`${base}-title`} className="nova-activity-title">
              {item.title}
            </span>
            <span id={`${base}-line`} className="nova-activity-line" data-status={item.status} data-wrap={item.wrapLine ? "" : undefined}>
              {item.line}
            </span>
            <span id={`${base}-facts`} className="nova-activity-facts">
              <span className="nova-activity-rest">{item.facts}</span>{" "}
              <span className="nova-activity-time">{item.time}</span>
            </span>
          </span>
        </a>
        {item.actions ? <div className="nova-activity-actions">{item.actions}</div> : null}
      </div>
      {item.below ? <div className="nova-activity-below">{item.below}</div> : null}
      {item.children && item.children.length > 0 ? <ActivityList label={`Subagents of ${item.title}`} items={item.children} onOpen={onOpen} /> : null}
    </li>
  );
}

/** Background work as a calm list (Things 3): the goal, its state, and one quiet line of time and spend. */
export function ActivityList({ label, items, onOpen }: ActivityListProps) {
  return (
    <ul className="nova-activity" aria-label={label}>
      {items.map((item) => (
        <Row key={item.id} item={item} onOpen={onOpen} />
      ))}
    </ul>
  );
}
