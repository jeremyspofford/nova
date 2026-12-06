import { ArrowUp, Mic } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Button } from "./Button.tsx";
import { StatusText } from "./StatusText.tsx";

/**
 * What happened to a message:
 * - "sent": delivered.
 * - { queued }: accepted, will send later; `queued` is the note shown under
 *   the field ("Queued on this device until the hub is back").
 * - { notSent }: refused; `notSent` is the reason, shown as "Not sent — <reason>".
 */
export type SendResult = "sent" | { queued: string } | { notSent: string };

/** Sends a draft. Throwing (or rejecting) counts as not sent, with the error's message as the reason. */
export type SendHandler = (text: string) => SendResult | Promise<SendResult>;

export type SendOutcome =
  | { status: "sent" }
  | { status: "queued"; note: string }
  | { status: "not-sent"; reason: string };

/**
 * Calls the handler and says what happened. Returns null when there is
 * nothing to send (no handler, or a blank draft): the handler is not called.
 */
export async function trySend(text: string, onSend: SendHandler | undefined): Promise<SendOutcome | null> {
  if (!onSend || text.trim() === "") return null;
  try {
    const r = await onSend(text);
    if (r === "sent") return { status: "sent" };
    if (typeof r === "object" && r !== null && "queued" in r) return { status: "queued", note: r.queued };
    if (typeof r === "object" && r !== null && "notSent" in r) return { status: "not-sent", reason: r.notSent };
    return { status: "not-sent", reason: "the send handler gave no answer" };
  } catch (e) {
    const reason = e instanceof Error && e.message ? e.message : "something went wrong";
    return { status: "not-sent", reason };
  }
}

/**
 * The field after `sent` was accepted: only the sent text is removed, so
 * anything typed while the send was pending stays exactly as typed,
 * whitespace and newlines included. If the owner touched the sent text while
 * the send was pending (`rewritten`), or the field no longer starts with it,
 * the field is left alone: "starts with the sent text" cannot tell
 * kept-and-appended from cleared-and-retyped, so the Composer tracks edits.
 */
export function afterAccepted(current: string, sent: string, rewritten = false): string {
  if (rewritten || !current.startsWith(sent)) return current;
  return current.slice(sent.length);
}

/**
 * Whether an edit (a `beforeinput` event) reaches into the first `sentLength`
 * characters of the field, i.e. changes the text that is being sent rather
 * than adding after it. Undo/redo and unknown edits count as touching it.
 */
export function editTouchesSent(
  inputType: string,
  selectionStart: number,
  selectionEnd: number,
  sentLength: number,
): boolean {
  if (!inputType.startsWith("insert") && !inputType.startsWith("delete")) return true;
  const collapsed = selectionStart === selectionEnd;
  // Backspace with no selection removes the character before the caret.
  const from = collapsed && inputType.startsWith("delete") && inputType.includes("Backward") ? selectionStart - 1 : selectionStart;
  return from < sentLength;
}

export interface ComposerProps {
  /** Says who will receive it: "Message Claude on the Dell". */
  placeholder: string;
  /** Quiet line under the field: the seat, or why sending is queued. */
  hint?: string;
  defaultValue?: string;
  disabled?: boolean;
  /** Without a handler there is nowhere to send: Send is disabled and the draft stays. */
  onSend?: SendHandler;
}

type Feedback = { tone: "queued" | "not-sent"; text: string } | null;

export function Composer({ placeholder, hint, defaultValue, disabled = false, onSend }: ComposerProps) {
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  // A ref as well as state: a second Enter can arrive before React re-renders.
  const inFlight = useRef(false);
  // While a send is pending: the text being sent, and whether the owner has
  // touched it since (then the field is left alone when the send lands).
  const pendingSend = useRef<{ text: string; rewritten: boolean } | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const canSend = !disabled && !sending && onSend !== undefined;

  // beforeinput is native only (React does not expose inputType): it sees an
  // edit that replaces the sent text in one go, e.g. select all + paste.
  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const onBeforeInput = (e: Event) => {
      const p = pendingSend.current;
      if (!p || p.rewritten) return;
      const inputType = (e as InputEvent).inputType ?? "";
      if (editTouchesSent(inputType, field.selectionStart, field.selectionEnd, p.text.length)) p.rewritten = true;
    };
    field.addEventListener("beforeinput", onBeforeInput);
    return () => field.removeEventListener("beforeinput", onBeforeInput);
  }, []);

  const onInput = () => {
    const p = pendingSend.current;
    // Any moment the field stops starting with the sent text, it was rewritten,
    // even if it is later retyped to start with it again.
    if (p && fieldRef.current && !fieldRef.current.value.startsWith(p.text)) p.rewritten = true;
    // The owner is changing the draft: an old "Not sent" line no longer applies.
    setFeedback((f) => (f?.tone === "not-sent" ? null : f));
  };

  const send = async () => {
    const field = fieldRef.current;
    if (!field || disabled || inFlight.current || !onSend) return;
    const text = field.value;
    if (text.trim() === "") return;
    inFlight.current = true;
    const p = { text, rewritten: false };
    pendingSend.current = p;
    setSending(true);
    setFeedback(null);
    const outcome = await trySend(text, onSend);
    inFlight.current = false;
    pendingSend.current = null;
    setSending(false);
    if (!outcome) return;
    if (outcome.status === "not-sent") {
      setFeedback({ tone: "not-sent", text: `Not sent — ${outcome.reason}` });
      return;
    }
    field.value = afterAccepted(field.value, text, p.rewritten);
    if (outcome.status === "queued") setFeedback({ tone: "queued", text: outcome.note });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    // An input method (Japanese, Chinese, ...) uses Enter to confirm a word.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void send();
  };

  return (
    <form
      className="nova-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="nova-composer-field">
        <textarea
          ref={fieldRef}
          name="message"
          rows={1}
          placeholder={placeholder}
          aria-label={placeholder}
          defaultValue={defaultValue}
          disabled={disabled}
          onKeyDown={onKeyDown}
          onInput={onInput}
        />
        <div className="nova-composer-actions">
          <Button variant="quiet" icon={Mic} label="Dictate" disabled={disabled} />
          <Button variant="primary" icon={ArrowUp} label="Send" type="submit" disabled={!canSend} />
        </div>
      </div>
      {feedback ? (
        <p className="nova-composer-feedback" role="status">
          <StatusText status={feedback.tone === "not-sent" ? "down" : "idle"}>{feedback.text}</StatusText>
        </p>
      ) : null}
      {hint ? <p className="nova-composer-hint">{hint}</p> : null}
    </form>
  );
}
