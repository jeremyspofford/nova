import { ArrowUp, Mic, Square } from "lucide-react";
import { useLayoutEffect, useReducer, useRef } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { Button } from "./Button.tsx";
import { StatusText } from "./StatusText.tsx";

/**
 * What happened to a message:
 * - "sent": delivered.
 * - { queued }: accepted, will send later; `queued` is the note shown under
 *   the field ("Queued on this device until the hub is back").
 * - { notSent }: refused; `notSent` is the reason, shown as "Not sent — <reason>".
 *   `cause` names why ("signed-out"), so the app can take the line away with
 *   clearNotSent(cause) once that is over (the owner signed in again).
 * - { unconfirmed }: it is not known whether the message arrived (the
 *   connection broke and the receiver can't be asked). Never called "Not
 *   sent": shown as "Not confirmed — <reason>", the text kept in the field
 *   like a refusal, so the owner can look before sending it again. Once it
 *   is known, settleSend(draftKey, ...) says so.
 * - { saved }: it was already delivered (an earlier send that could not be
 *   confirmed then); the text leaves the field like "sent", and `saved` is
 *   the line shown under it ("Saved — ...").
 */
export type SendResult = "sent" | { queued: string } | { notSent: string; cause?: string } | { unconfirmed: string } | { saved: string };

/** Sends a draft. Throwing (or rejecting) counts as not sent, with the error's message as the reason. */
export type SendHandler = (text: string) => SendResult | Promise<SendResult>;

export type SendOutcome =
  | { status: "sent" }
  | { status: "queued"; note: string }
  | { status: "not-sent"; reason: string; cause?: string }
  | { status: "unconfirmed"; reason: string }
  | { status: "saved"; note: string };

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
    if (typeof r === "object" && r !== null && "notSent" in r) return { status: "not-sent", reason: r.notSent, ...(r.cause !== undefined ? { cause: r.cause } : {}) };
    if (typeof r === "object" && r !== null && "unconfirmed" in r) return { status: "unconfirmed", reason: r.unconfirmed };
    if (typeof r === "object" && r !== null && "saved" in r) return { status: "saved", note: r.saved };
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
  /** The first text, when nothing is kept for `draftKey` (uncontrolled only). */
  defaultValue?: string;
  disabled?: boolean;
  /** Without a handler there is nowhere to send: Send is disabled and the draft stays. */
  onSend?: SendHandler;
  /**
   * Names the draft, e.g. the session id. The draft and any send still
   * pending outlive the Composer: unmount and remount (switch tabs, go Back,
   * open another session and come back) and the same draft is shown, Send
   * stays disabled while that send is pending, and when it lands only the
   * sent text is removed, with the same guarantees as while shown.
   * Uncontrolled, the draft is also kept in sessionStorage
   * (`nova-draft:<key>`), so it survives a reload of the tab. One Composer
   * per key at a time. Changing the key shows that key's draft.
   */
  draftKey?: string;
  /**
   * Controlled draft: the app holds the text. Pass `onDraftChange` too; the
   * Composer calls it on every edit and after removing sent text. Pass
   * `draftKey` as well if the Composer can unmount while a send is pending:
   * the send then lands in the app's draft through `onDraftChange` (and the
   * app should not change that draft while no Composer shows it). Without a
   * key, a send that lands after unmount leaves the app's draft unchanged.
   */
  value?: string;
  onDraftChange?: (draft: string) => void;
  /**
   * Offers Dictate next to Send. Without it there is no Dictate button: a
   * button that does nothing is never shown.
   */
  onDictate?: () => void;
  /**
   * A reply is coming: offers Stop, next to Send and never in its place, so a
   * second tap on Send can't stop what was just sent, and a tap on Stop as the
   * reply ends can't send the draft. The draft is not touched.
   */
  onStop?: (() => void) | undefined;
  /** Stop was pressed, and the reply has not ended yet. */
  stopping?: boolean;
}

type Feedback = { tone: "queued" | "not-sent" | "unconfirmed" | "saved"; text: string; cause?: string } | null;
type Pending = { text: string; rewritten: boolean };

/** The mounted Composer showing a draft. */
interface Owner {
  field: HTMLTextAreaElement;
  /** An input method is composing: the field must not be edited from outside. */
  composing: boolean;
  /** A send that landed mid-composition: its text is removed on compositionend. */
  deferred: Pending | null;
  rerender: () => void;
}

/**
 * A draft and what is happening to it. Keyed slots live in `slots` and
 * outlive the Composer; an unkeyed one belongs to one Composer instance.
 */
interface DraftSlot {
  key: string | undefined;
  text: string;
  /** Uncontrolled with a key: kept in sessionStorage. */
  persist: boolean;
  /** A send in flight, and whether the owner has touched the sent text since. */
  pending: Pending | null;
  /** The text of a send that came back unconfirmed, until settleSend says what happened to it. */
  unconfirmed: Pending | null;
  feedback: Feedback;
  owner: Owner | null;
  /** The Composer itself is editing the field (taking sent text out): its input events are not the owner's. */
  editing: boolean;
  notify: ((draft: string) => void) | undefined;
}

const slots = new Map<string, DraftSlot>();
const STORAGE_PREFIX = "nova-draft:";

function stored(key: string): string | null {
  try {
    return sessionStorage.getItem(STORAGE_PREFIX + key);
  } catch {
    return null;
  }
}

function commitText(slot: DraftSlot, text: string): void {
  const changed = slot.text !== text;
  slot.text = text;
  if (slot.persist && slot.key !== undefined) {
    try {
      if (text === "") sessionStorage.removeItem(STORAGE_PREFIX + slot.key);
      else sessionStorage.setItem(STORAGE_PREFIX + slot.key, text);
    } catch {
      // Storage blocked (private window, quota): the draft still lives in memory.
    }
  }
  if (changed) slot.notify?.(text);
}

function openSlot(key: string | undefined, value: string | undefined, defaultValue: string | undefined): DraftSlot {
  const existing = key !== undefined ? slots.get(key) : undefined;
  if (existing) {
    existing.persist = value === undefined;
    if (value !== undefined) existing.text = value;
    return existing;
  }
  const slot: DraftSlot = {
    key,
    text: value ?? (key !== undefined ? stored(key) : null) ?? defaultValue ?? "",
    persist: key !== undefined && value === undefined,
    pending: null,
    unconfirmed: null,
    feedback: null,
    owner: null,
    editing: false,
    notify: undefined,
  };
  if (key !== undefined) slots.set(key, slot);
  return slot;
}

/**
 * Removes `start..end` from the field as an edit, not a value assignment:
 * the browser's undo history and the caret survive. execCommand is the
 * edit that keeps undo history (only when the field has focus, so focus is
 * never stolen); setRangeText with "preserve" is the fallback, which keeps
 * the caret and selection, shifted by the removed text.
 */
function removeRange(field: HTMLTextAreaElement, start: number, end: number): void {
  const doc = field.ownerDocument;
  if (doc.activeElement === field && typeof doc.execCommand === "function") {
    const [s, e, dir] = [field.selectionStart, field.selectionEnd, field.selectionDirection];
    const before = field.value;
    field.setSelectionRange(start, end);
    let ok = false;
    try {
      ok = doc.execCommand("delete");
    } catch {
      ok = false;
    }
    if (ok && field.value === before.slice(0, start) + before.slice(end)) {
      const shift = (i: number) => (i <= start ? i : i >= end ? i - (end - start) : start);
      field.setSelectionRange(shift(s), shift(e), dir ?? undefined);
      return;
    }
    field.value = before;
    field.setSelectionRange(s, e, dir ?? undefined);
  }
  field.setRangeText("", start, end, "preserve");
}

/** A send was accepted (sent or queued): remove only the sent text, if it is still there untouched. */
function removeSent(slot: DraftSlot, p: Pending): void {
  const o = slot.owner;
  if (o?.composing) {
    // Editing the field mid-composition garbles the input method's text.
    o.deferred = p;
    return;
  }
  // Cleared first: the edit below fires input events that must not count as a rewrite.
  slot.pending = null;
  if (o) {
    slot.editing = true;
    try {
      if (!p.rewritten && o.field.value.startsWith(p.text)) removeRange(o.field, 0, p.text.length);
    } finally {
      slot.editing = false;
    }
    commitText(slot, o.field.value);
    o.rerender();
  } else if (slot.key !== undefined) {
    commitText(slot, afterAccepted(slot.text, p.text, p.rewritten));
  }
}

/**
 * Takes away every "Not sent" line whose send was refused with this `cause`
 * (see SendResult), shown or not: the reason no longer holds (the owner
 * signed in again). The text stays in its field. Only keyed drafts outlive
 * their Composer; a shown unkeyed one is cleared too.
 */
export function clearNotSent(cause: string): void {
  for (const slot of [...slots.values(), ...unkeyed]) {
    if (slot.feedback?.tone !== "not-sent" || slot.feedback.cause !== cause) continue;
    slot.feedback = null;
    slot.owner?.rerender();
  }
}

/** The keys of the drafts kept here that hold unsent text, shown or not. */
export function unsentDrafts(): string[] {
  const keys = new Set([...slots].filter(([, s]) => s.text.trim() !== "").map(([key]) => key));
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (!k?.startsWith(STORAGE_PREFIX)) continue;
      const key = k.slice(STORAGE_PREFIX.length);
      if (!slots.has(key) && sessionStorage.getItem(k)?.trim()) keys.add(key);
    }
  } catch {
    // Storage blocked: the drafts in memory are all there are.
  }
  return [...keys];
}

/** Forgets every keyed draft (the owner signed out: their unsent text does not stay behind), and what happens to a send of one still pending. */
export function clearDrafts(): void {
  for (const slot of slots.values()) {
    slot.persist = false;
    slot.text = "";
  }
  slots.clear();
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(STORAGE_PREFIX)) sessionStorage.removeItem(k);
  } catch {
    // Nothing stored.
  }
}

/**
 * A send that came back { unconfirmed } is settled: the receiver was asked
 * again and it is now known what happened. A string result is shown as the
 * "Saved" line and the sent text leaves the field (only if the owner has not
 * changed it since); { notSent } is shown as "Not sent — <reason>", the text
 * kept; { unconfirmed } when all that can be known is known and it is still
 * not certain: shown as "Not confirmed — <reason>", the text kept. Nothing
 * happens while another send of that draft is pending, or when
 * it has no unconfirmed send (it was sent again, or settled already), unless
 * `sentText` says what was sent: then the app vouches for it (the tab was
 * reloaded since, or the field holds other text by now), and the text leaves
 * the field only if the field holds exactly that.
 */
export function settleSend(draftKey: string, result: { saved: string } | { notSent: string } | { unconfirmed: string }, sentText?: string): void {
  const slot = slots.get(draftKey) ?? (sentText !== undefined ? openSlot(draftKey, undefined, undefined) : undefined);
  if (!slot || slot.pending) return;
  const u = slot.unconfirmed ?? (sentText !== undefined ? { text: sentText, rewritten: slot.text !== sentText } : null);
  if (!u) return;
  slot.unconfirmed = null;
  if ("saved" in result) {
    slot.feedback = { tone: "saved", text: result.saved };
    // removeSent clears `pending`, which is already null; it removes the text if untouched.
    removeSent(slot, u);
  } else if ("unconfirmed" in result) {
    slot.feedback = { tone: "unconfirmed", text: `Not confirmed — ${result.unconfirmed}` };
  } else {
    slot.feedback = { tone: "not-sent", text: `Not sent — ${result.notSent}` };
  }
  slot.owner?.rerender();
}

/** The text kept for a draft key, shown or not ("" when there is none): so a view can keep showing the field while it holds something the owner typed. */
export function keptDraft(draftKey: string): string {
  return slots.get(draftKey)?.text ?? stored(draftKey) ?? "";
}

/** Throws a kept draft away, because the owner asked to. A send still pending is left to land. */
export function discardDraft(draftKey: string): void {
  const slot = openSlot(draftKey, undefined, undefined);
  slot.feedback = null;
  slot.unconfirmed = null;
  if (slot.owner) slot.owner.field.value = "";
  commitText(slot, "");
  slot.owner?.rerender();
}

/** Unkeyed slots while their Composer is mounted (keyed ones are in `slots`). */
const unkeyed = new Set<DraftSlot>();

/** The message field. Keyed by `draftKey`, so changing the key shows that key's draft. */
export function Composer(props: ComposerProps) {
  return <ComposerField key={props.draftKey ?? ""} {...props} />;
}

function ComposerField({
  placeholder,
  hint,
  defaultValue,
  disabled = false,
  onSend,
  draftKey,
  value,
  onDraftChange,
  onDictate,
  onStop,
  stopping = false,
}: ComposerProps) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const slotRef = useRef<DraftSlot | null>(null);
  if (slotRef.current === null) slotRef.current = openSlot(draftKey, value, defaultValue);
  const slot = slotRef.current;
  // The field is uncontrolled in React's terms (its text is edited in place
  // to keep the caret, undo history and input methods intact): its first text only.
  const initialText = useRef(slot.text).current;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const ownerRef = useRef<Owner | null>(null);
  const sending = slot.pending !== null;
  const canSend = !disabled && !sending && onSend !== undefined;

  // The latest handler, also for a send that lands after this Composer is gone.
  useLayoutEffect(() => {
    slot.notify = onDraftChange;
  });

  // Controlled: show the app's value (unless an input method is composing;
  // the field reports its own text when it commits).
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (value === undefined || !field || ownerRef.current?.composing) return;
    if (field.value !== value) field.value = value;
    slot.text = value;
  }, [value, slot]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const owner: Owner = { field, composing: false, deferred: null, rerender };
    ownerRef.current = owner;
    slot.owner = owner;
    if (slot.key === undefined) unkeyed.add(slot);
    // beforeinput is native only (React does not expose inputType): it sees an
    // edit that replaces the sent text in one go, e.g. select all + paste.
    const onBeforeInput = (e: Event) => {
      const inputType = (e as InputEvent).inputType ?? "";
      for (const p of [slot.pending, slot.unconfirmed]) {
        if (!p || p.rewritten) continue;
        if (editTouchesSent(inputType, field.selectionStart, field.selectionEnd, p.text.length)) p.rewritten = true;
      }
    };
    const onCompositionStart = () => {
      owner.composing = true;
    };
    const onCompositionEnd = () => {
      owner.composing = false;
      // After the input method's own last edit has landed.
      setTimeout(() => {
        const p = owner.deferred;
        if (!p || owner.composing || slot.owner !== owner) return;
        owner.deferred = null;
        removeSent(slot, p);
      }, 0);
    };
    field.addEventListener("beforeinput", onBeforeInput);
    field.addEventListener("compositionstart", onCompositionStart);
    field.addEventListener("compositionend", onCompositionEnd);
    return () => {
      field.removeEventListener("beforeinput", onBeforeInput);
      field.removeEventListener("compositionstart", onCompositionStart);
      field.removeEventListener("compositionend", onCompositionEnd);
      unkeyed.delete(slot);
      if (slot.owner !== owner) return;
      slot.text = field.value;
      slot.owner = null;
      ownerRef.current = null;
      // A send that landed mid-composition: the draft is final now.
      const p = owner.deferred;
      owner.deferred = null;
      if (p) removeSent(slot, p);
    };
  }, [slot]);

  const onInput = () => {
    const field = fieldRef.current;
    if (!field) return;
    const p = slot.pending;
    // Any moment the field stops starting with the sent text, it was rewritten,
    // even if it is later retyped to start with it again.
    if (p && !field.value.startsWith(p.text)) p.rewritten = true;
    const u = slot.unconfirmed;
    if (u && !field.value.startsWith(u.text)) u.rewritten = true;
    commitText(slot, field.value);
    if (slot.editing) return;
    // The owner is changing the draft: an old "Not sent", "Not confirmed" or "Saved" line no longer applies.
    if (slot.feedback?.tone === "not-sent" || slot.feedback?.tone === "unconfirmed" || slot.feedback?.tone === "saved") {
      slot.feedback = null;
      rerender();
    }
  };

  const send = async () => {
    const field = fieldRef.current;
    // slot.pending is set synchronously: a second Enter before React re-renders is ignored.
    if (!field || disabled || slot.pending || !onSend) return;
    const text = field.value;
    if (text.trim() === "") return;
    const p: Pending = { text, rewritten: false };
    slot.pending = p;
    slot.unconfirmed = null;
    slot.feedback = null;
    rerender();
    const outcome = await trySend(text, onSend);
    if (!outcome || outcome.status === "not-sent" || outcome.status === "unconfirmed") {
      slot.pending = null;
      slot.unconfirmed = outcome?.status === "unconfirmed" ? { text, rewritten: p.rewritten } : null;
      slot.feedback = !outcome
        ? null
        : outcome.status === "unconfirmed"
          ? { tone: "unconfirmed", text: `Not confirmed — ${outcome.reason}` }
          : { tone: "not-sent", text: `Not sent — ${outcome.reason}`, ...(outcome.cause !== undefined ? { cause: outcome.cause } : {}) };
      slot.owner?.rerender();
      return;
    }
    slot.feedback = outcome.status === "queued" ? { tone: "queued", text: outcome.note } : outcome.status === "saved" ? { tone: "saved", text: outcome.note } : null;
    removeSent(slot, p);
    slot.owner?.rerender();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    // An input method (Japanese, Chinese, ...) uses Enter to confirm a word.
    if (e.nativeEvent.isComposing || e.keyCode === 229 || ownerRef.current?.composing) return;
    e.preventDefault();
    void send();
  };

  const feedback = slot.feedback;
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
          defaultValue={initialText}
          disabled={disabled}
          onKeyDown={onKeyDown}
          onInput={onInput}
        />
        <div className="nova-composer-actions">
          {onDictate ? <Button variant="quiet" icon={Mic} label="Dictate" disabled={disabled} onClick={onDictate} /> : null}
          {onStop ? <StopButton onStop={onStop} stopping={stopping} field={fieldRef} /> : null}
          <Button variant="primary" icon={ArrowUp} label="Send" type="submit" disabled={!canSend} />
        </div>
      </div>
      {feedback ? (
        <p className="nova-composer-feedback" role="status">
          <StatusText status={feedback.tone === "not-sent" ? "down" : feedback.tone === "unconfirmed" ? "attention" : "idle"}>{feedback.text}</StatusText>
        </p>
      ) : null}
      {hint ? <p className="nova-composer-hint">{hint}</p> : null}
    </form>
  );
}

function StopButton({ onStop, stopping, field }: { onStop: () => void; stopping: boolean; field: RefObject<HTMLTextAreaElement | null> }) {
  const at = useRef<HTMLSpanElement>(null);
  // It goes away when the reply ends: keyboard focus on it goes to the field, not to the page.
  useLayoutEffect(() => {
    const button = at.current?.querySelector("button");
    return () => {
      if (button && document.activeElement === button && button.matches(":focus-visible")) field.current?.focus({ preventScroll: true });
    };
  }, [field]);
  return (
    <span ref={at}>
      <Button icon={Square} label={stopping ? "Stopping the reply" : "Stop the reply"} aria-disabled={stopping || undefined} onClick={() => !stopping && onStop()} />
    </span>
  );
}
