import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";

export interface MessageProps {
  /** owner: right-aligned bubble. nova: left-aligned, no bubble. No avatars, ever. */
  from: "owner" | "nova";
  /** Every message is timestamped, e.g. "09:41". */
  time: string;
  /** Machine-readable time for the <time> element. */
  dateTime?: string;
  children: ReactNode;
  /** Code or a file list, shown as a quiet panel under the text. */
  panel?: { label: string; body: string };
  /** One quiet line next to the time: "Queued -- sends when the hub is back". */
  note?: string;
}

export function Message({ from, time, dateTime, children, panel, note }: MessageProps) {
  return (
    <article className="nova-message" data-from={from}>
      <div className="nova-message-body">{children}</div>
      {panel ? (
        <figure className="nova-message-panel">
          <figcaption>{panel.label}</figcaption>
          <pre>{panel.body}</pre>
        </figure>
      ) : null}
      <footer className="nova-message-time">
        <time dateTime={dateTime}>{time}</time>
        {note ? <span className="nova-message-note">{note}</span> : null}
      </footer>
    </article>
  );
}

/** The scroll container for a conversation. One per view. */
export function MessageList({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // A conversation opens at its latest message.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  return (
    <div ref={ref} className="nova-message-list" role="log" aria-live="polite">
      <div className="nova-message-column">{children}</div>
    </div>
  );
}
