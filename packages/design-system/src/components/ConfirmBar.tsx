import { useId, useLayoutEffect, useRef } from "react";
import { Button } from "./Button.tsx";

export interface ConfirmBarProps {
  /** Asks, and says what cannot be undone: "Stop this and its 2 subagents? It can't be undone." */
  question: string;
  /** What happens: "Stop for good". */
  confirmLabel: string;
  /** The way out: "Keep it going". */
  keepLabel: string;
  onConfirm: () => void;
  /** There is nothing left to confirm: what to say instead, no longer than the question. It stays, the same size, until the owner closes it: nothing moves under a finger. */
  ended?: string | undefined;
  /** It can't be confirmed for now (the hub is away): the question stays, so nothing moves. */
  unavailable?: boolean;
  onKeep: () => void;
  /** Puts focus somewhere when the question goes away with focus in it, whatever ended it. */
  returnFocus: () => void;
}

/** `instead` takes the place of `now`, at the size of `now`. */
function Words({ now, instead }: { now: string; instead: string | undefined }) {
  return (
    <span className="nova-confirm-words">
      <span aria-hidden={instead !== undefined || undefined}>{now}</span>
      {instead !== undefined ? <span>{instead}</span> : null}
    </span>
  );
}

/**
 * A question asked in place before something that can't be undone; never a
 * dialog over the content. It takes keyboard focus on the way out (Keep), so
 * pressing Enter twice never confirms, and Escape keeps.
 */
export function ConfirmBar({ question, confirmLabel, keepLabel, onConfirm, onKeep, returnFocus, ended, unavailable = false }: ConfirmBarProps) {
  const id = useId();
  const keep = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const back = useRef(returnFocus);
  useLayoutEffect(() => void (back.current = returnFocus));
  useLayoutEffect(() => {
    const el = bar.current!;
    keep.current?.focus();
    return () => {
      if (!el.contains(document.activeElement)) return;
      // After it is gone.
      setTimeout(() => !el.isConnected && (!document.activeElement || document.activeElement === document.body) && back.current(), 0);
    };
  }, []);
  return (
    <div
      ref={bar}
      className="nova-confirm"
      role="group"
      aria-labelledby={id}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onKeep();
      }}
    >
      <p id={id} className="nova-confirm-question">
        <Words now={question} instead={ended} />
      </p>
      <div className="nova-actions">
        <Button variant="critical" unavailable={unavailable || ended !== undefined} onClick={onConfirm}>
          {confirmLabel}
        </Button>
        <Button ref={keep} aria-describedby={id} onClick={onKeep}>
          <Words now={keepLabel} instead={ended === undefined ? undefined : "Close"} />
        </Button>
      </div>
    </div>
  );
}
