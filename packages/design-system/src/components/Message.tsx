import { ArrowDown } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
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
  /**
   * The text is still arriving (a reply streaming in): aria-busy, so a
   * screen reader reading the conversation's log waits for it to finish
   * instead of re-reading it piece by piece. Once it is whole, it is said once.
   */
  busy?: boolean;
  /** An owner's message sent from another tab or device: its arrival does not scroll the reader, as one sent here does. */
  elsewhere?: boolean;
}

/**
 * The footer's delete control: a quiet text button, then an in-place
 * confirmation. Each button is named after its message ("Delete your message
 * from 14:02") and described by the message's text, so a screen reader's
 * list of buttons says which message each one deletes.
 *
 * Keyboard focus follows the question: opening it focuses the confirming
 * Delete; Keep, or a delete that did not remove the message, returns focus
 * to the message's Delete. A delete that removed the message leaves focus to
 * MessageList, which moves it to the next message (or the list).
 */
function DeleteControl({ onDelete, whose, bodyId }: { onDelete: () => unknown; whose: string; bodyId: string }) {
  const [step, setStep] = useState<"idle" | "confirm" | "deleting">("idle");
  const button = useRef<HTMLButtonElement>(null);
  /** Set by the owner's own action: the button to focus once the step it leads to has rendered. */
  const focusAfter = useRef(false);
  useLayoutEffect(() => {
    if (!focusAfter.current || step === "deleting") return;
    focusAfter.current = false;
    button.current?.focus();
  }, [step]);
  const go = (next: "idle" | "confirm") => {
    focusAfter.current = true;
    setStep(next);
  };
  if (step === "idle") {
    return (
      <span className="nova-message-actions">
        <button ref={button} type="button" className="nova-message-action" aria-label={`Delete ${whose}`} aria-describedby={bodyId} onClick={() => go("confirm")}>
          Delete
        </button>
      </span>
    );
  }
  return (
    <span className="nova-message-actions" data-open="">
      <span className="nova-message-confirm">Delete for good?</span>
      <button
        ref={button}
        type="button"
        className="nova-message-action"
        data-tone="critical"
        aria-label={`Delete ${whose} for good`}
        aria-describedby={bodyId}
        disabled={step === "deleting"}
        onClick={async () => {
          setStep("deleting");
          try {
            await onDelete();
          } finally {
            // Still here (refused, or kept): focus back on this message's Delete. Gone: nothing renders.
            go("idle");
          }
        }}
      >
        Delete
      </button>
      <button type="button" className="nova-message-action" aria-label={`Keep ${whose}`} aria-describedby={bodyId} disabled={step === "deleting"} onClick={() => go("idle")}>
        Keep
      </button>
    </span>
  );
}

const MAX_SAID = 3000;

/** What a screen reader is to say of a message: its words, with blocks, items and cells apart ("5, 10", never "510"); buttons left out. */
function spoken(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return (node as Text).data;
  if (!(node instanceof Element) || node.tagName === "BUTTON" || node.getAttribute("aria-hidden") === "true") return "";
  const parts = [...node.childNodes].map(spoken);
  const tag = node.tagName;
  if (tag === "TR") return `\n${parts.filter((p) => p.trim() !== "").join(", ")}\n`;
  if (tag === "TD" || tag === "TH") return parts.join("");
  return /^(P|LI|H[1-6]|BLOCKQUOTE|PRE|FIGCAPTION|DIV|UL|OL|TABLE|FIGURE|HR)$/.test(tag) ? `\n${parts.join("")}\n` : parts.join("");
}

export function Message({ from, time, dateTime, children, panel, note, onDelete, busy = false, elsewhere = false }: MessageProps) {
  const bodyId = useId();
  const body = useRef<HTMLDivElement>(null);
  // Text that arrived piece by piece is said once, when it is over, by a status line nobody sees.
  const [streamed, setStreamed] = useState(busy);
  const [said, setSaid] = useState("");
  if (busy && !streamed) setStreamed(true);
  const whole = streamed && !busy;
  useEffect(() => {
    if (!whole || !body.current) return;
    const text = spoken(body.current).replace(/\s*\n\s*/g, "\n").trim();
    // A very long one is begun; the rest is in the message.
    setSaid(`${text.length > MAX_SAID ? `${text.slice(0, MAX_SAID)}…` : text} ${note ?? ""}`);
    const t = setTimeout(() => setSaid(""), 5000);
    return () => clearTimeout(t);
  }, [whole]);
  return (
    <article className="nova-message" data-from={from} data-elsewhere={elsewhere || undefined} tabIndex={-1} aria-busy={busy || undefined} aria-live={streamed ? "off" : undefined}>
      {streamed ? (
        <span role="status" className="nova-unseen">
          {said}
        </span>
      ) : null}
      <div ref={body} id={bodyId} className="nova-message-body">
        {children}
      </div>
      {panel ? (
        <figure className="nova-message-panel">
          <figcaption>{panel.label}</figcaption>
          <pre>{panel.body}</pre>
        </figure>
      ) : null}
      <footer className="nova-message-time">
        <time dateTime={dateTime}>{time}</time>
        {note ? <span className="nova-message-note">{note}</span> : null}
        {onDelete ? <DeleteControl onDelete={onDelete} whose={`${from === "owner" ? "your" : "Nova's"} message from ${time}`} bodyId={bodyId} /> : null}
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
 * conversation grows (a new message, a reply streaming in) and as the list
 * itself resizes (a notice above it changes, the phone keyboard opens), so
 * the newest text is always in view and nothing above it moves. Scrolled up
 * to read, the list leaves the position alone.
 *
 * Only the reader scrolling up stops the following, never the layout: a
 * scroll event can be delivered after the next layout change (the list grew,
 * then a taller notice arrived), so "not at the bottom" when the event is
 * read does not mean the reader moved. The rule is the direction: scrollTop
 * went down (and not to the bottom) means the reader scrolled up.
 *
 * `notices` (Notice elements about the conversation: the hub is offline, the
 * last reply failed, the seat moved) sit after the messages, inside this one
 * scroll region, so however many there are they never squeeze the composer
 * below or the header above; at the bottom they are in view right above the
 * composer, next to the message they are about.
 *
 * Sending brings the reader back: when a new message from the owner appears
 * (they just sent it), the list goes to its newest message and follows
 * again, wherever the reader had scrolled (not for one sent from elsewhere:
 * Message's `elsewhere`). Scrolled up while something new
 * arrives (a reply, a notice), the list stays put and a calm "Jump to
 * latest" button sits at its foot; it is a real button (Tab reaches it,
 * Enter presses it) and goes away at the bottom.
 *
 * Focus is never lost to the page: when the message holding focus leaves the
 * list (it was deleted), focus moves to the message after it, or to the list
 * itself when it was the last.
 */
export function MessageList({ children, notices }: { children: ReactNode; notices?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  /** The message focus was last inside, and the messages in order at the last render. */
  const focused = useRef<Element | null>(null);
  const order = useRef<Element[]>([]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const was = focused.current;
    const before = order.current;
    order.current = [...el.querySelectorAll(".nova-message")];
    if (!was || was.isConnected) return;
    focused.current = null;
    // Focus went somewhere on purpose: leave it there.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const next = before.slice(before.indexOf(was) + 1).find((m) => m.isConnected) as HTMLElement | undefined;
    (next ?? el).focus();
  });
  const spacer = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  /** scrollTop after the last scroll event or follow: a lower one later means the reader scrolled up. */
  const lastTop = useRef(0);
  /** Something new arrived below while the reader was scrolled up. */
  const [newBelow, setNewBelow] = useState(false);
  /** The content's height when last seen: taller while scrolled up means something new arrived. */
  const lastHeight = useRef(0);
  /** The owner's messages seen so far: one that was not means they just sent. Null before the first render. */
  const seenOwn = useRef<WeakSet<Element> | null>(null);
  const toBottom = () => {
    const el = ref.current;
    if (!el) return;
    atBottom.current = true;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
    lastHeight.current = el.scrollHeight;
    setNewBelow(false);
  };
  /** Called after each render and resize: follow, or note that something new is below. */
  const grew = () => {
    const el = ref.current;
    if (!el) return;
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    } else if (el.scrollHeight > lastHeight.current + 1) {
      setNewBelow(true);
    }
    lastHeight.current = el.scrollHeight;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = seenOwn.current === null;
    const seen = (seenOwn.current ??= new WeakSet());
    let sent = false;
    for (const m of el.querySelectorAll('.nova-message[data-from="owner"]')) {
      if (seen.has(m)) continue;
      seen.add(m);
      sent ||= !first && !m.hasAttribute("data-elsewhere");
    }
    if (sent) toBottom();
    else grew();
  });
  useEffect(() => {
    const el = ref.current;
    const col = column.current;
    if (!el || !col || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(grew);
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
    lastTop.current = el.scrollTop;
  }, []);
  return (
    <div
      ref={ref}
      className="nova-message-list"
      role="log"
      aria-live="polite"
      tabIndex={-1}
      onFocus={(e) => {
        focused.current = (e.target as Element).closest(".nova-message");
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        const top = el.scrollTop;
        if (isAtBottom(top, el.clientHeight, el.scrollHeight)) {
          atBottom.current = true;
          setNewBelow(false);
        } else if (top < lastTop.current - 1) atBottom.current = false;
        lastTop.current = top;
      }}
    >
      <div ref={column} className="nova-message-column">
        {children}
        {notices ? <div className="nova-message-notices">{notices}</div> : null}
      </div>
      <div ref={spacer} aria-hidden="true" />
      {newBelow ? (
        <div className="nova-jump-latest">
          <button
            type="button"
            className="nova-button"
            data-variant="secondary"
            onClick={() => {
              toBottom();
              ref.current?.focus({ preventScroll: true });
            }}
          >
            <ArrowDown size={16} strokeWidth={1.75} aria-hidden="true" />
            Jump to latest
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Within a couple of pixels of the end counts as the bottom (zoom rounds scroll positions). */
export function isAtBottom(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - clientHeight - scrollTop <= 2;
}
