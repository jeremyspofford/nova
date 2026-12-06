import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
  /**
   * Offers "Delete" next to the time. Deletion is real (the message's file is
   * removed), so it asks once, in place: "Delete for good?" with Delete and
   * Keep -- never a dialog over the conversation. Resolve false or throw to
   * keep the message; the question goes away either way.
   */
  onDelete?: () => unknown;
}

/** The footer's delete control: a quiet text button, then an in-place confirmation. */
function DeleteControl({ onDelete }: { onDelete: () => unknown }) {
  const [step, setStep] = useState<"idle" | "confirm" | "deleting">("idle");
  if (step === "idle") {
    return (
      <span className="nova-message-actions">
        <button type="button" className="nova-message-action" onClick={() => setStep("confirm")}>
          Delete
        </button>
      </span>
    );
  }
  return (
    <span className="nova-message-actions" data-open="">
      <span className="nova-message-confirm">Delete for good?</span>
      <button
        type="button"
        className="nova-message-action"
        data-tone="critical"
        disabled={step === "deleting"}
        onClick={async () => {
          setStep("deleting");
          try {
            await onDelete();
          } finally {
            setStep("idle");
          }
        }}
      >
        Delete
      </button>
      <button type="button" className="nova-message-action" disabled={step === "deleting"} onClick={() => setStep("idle")}>
        Keep
      </button>
    </span>
  );
}

export function Message({ from, time, dateTime, children, panel, note, onDelete }: MessageProps) {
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
        {onDelete ? <DeleteControl onDelete={onDelete} /> : null}
      </footer>
    </article>
  );
}

/**
 * At most this much of a message may show as a sliver at the top edge when a
 * conversation opens; anything smaller is scrolled out of view instead.
 */
const SLIVER_LIMIT = 64;

/**
 * The scroll container for a conversation. One per view.
 *
 * A conversation opens at its latest message. Scrolled to the bottom, the top
 * edge lands wherever the content height puts it, which can leave a lone
 * fragment of an older message (often just its timestamp) stuck under the
 * header -- it reads as a rendering bug, not as "there is more above". So on
 * open, if the top edge cuts a message and only a sliver of it shows, a small
 * spacer is added under the last message and the list scrolls that sliver out
 * of view, so the top edge falls in the gap between two messages.
 *
 * While the reader is at the bottom, the list stays at the bottom as the
 * conversation grows (a new message, a reply streaming in), so the newest
 * text is always in view and nothing above it moves. Scrolled up to read,
 * the list leaves the position alone.
 */
export function MessageList({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useEffect(() => {
    const el = ref.current;
    const col = column.current;
    if (!el || !col || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(col);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    const pad = spacer.current;
    if (!el || !pad) return;
    pad.style.height = "0px";
    el.scrollTop = el.scrollHeight;
    const edge = el.getBoundingClientRect().top;
    for (const m of el.querySelectorAll<HTMLElement>(".nova-message")) {
      const r = m.getBoundingClientRect();
      if (r.bottom <= edge) continue;
      const visible = r.bottom - edge;
      if (r.top < edge && visible <= SLIVER_LIMIT) {
        const gap = m.parentElement ? parseFloat(getComputedStyle(m.parentElement).rowGap) || 0 : 0;
        pad.style.height = `${Math.ceil(visible + gap / 2)}px`;
        el.scrollTop = el.scrollHeight;
      }
      break;
    }
  }, []);
  return (
    <div
      ref={ref}
      className="nova-message-list"
      role="log"
      aria-live="polite"
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = isAtBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
      }}
    >
      <div ref={column} className="nova-message-column">
        {children}
      </div>
      <div ref={spacer} aria-hidden="true" />
    </div>
  );
}

/** Within a couple of pixels of the end counts as the bottom (zoom rounds scroll positions). */
export function isAtBottom(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - clientHeight - scrollTop <= 2;
}
