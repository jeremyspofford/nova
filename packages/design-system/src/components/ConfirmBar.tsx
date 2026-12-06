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
  /** It can't be confirmed for now (the hub is away): the question stays, so nothing moves. */
  unavailable?: boolean;
  onKeep: () => void;
}

/**
 * A question asked in place before something that can't be undone; never a
 * dialog over the content. It takes keyboard focus on the way out (Keep), so
 * pressing Enter twice never confirms, and Escape keeps. Whoever shows it
 * puts focus back when it goes away.
 */
export function ConfirmBar({ question, confirmLabel, keepLabel, onConfirm, onKeep, unavailable = false }: ConfirmBarProps) {
  const id = useId();
  const keep = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => keep.current?.focus(), []);
  return (
    <div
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
        {question}
      </p>
      <div className="nova-actions">
        <Button variant="critical" unavailable={unavailable} onClick={onConfirm}>
          {confirmLabel}
        </Button>
        <Button ref={keep} aria-describedby={id} onClick={onKeep}>
          {keepLabel}
        </Button>
      </div>
    </div>
  );
}
