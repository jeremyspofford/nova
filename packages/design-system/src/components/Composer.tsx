import { ArrowUp, Mic } from "lucide-react";
import { useState } from "react";
import { Button } from "./Button.tsx";

/**
 * Sends a draft. Return (or resolve) true once the message is accepted --
 * sent, or queued to send later. Return false or throw to refuse it; the
 * draft is then kept in the field.
 */
export type SendHandler = (text: string) => boolean | Promise<boolean>;

/** Whether the draft should be cleared after trying to send it. Never clears on refusal or error. */
export async function trySend(text: string, onSend: SendHandler | undefined): Promise<boolean> {
  if (!onSend || text.trim() === "") return false;
  try {
    return (await onSend(text)) === true;
  } catch {
    return false;
  }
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

export function Composer({ placeholder, hint, defaultValue, disabled = false, onSend }: ComposerProps) {
  const [sending, setSending] = useState(false);
  const canSend = !disabled && !sending && onSend !== undefined;
  return (
    <form
      className="nova-composer"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!canSend) return;
        const field = e.currentTarget.elements.namedItem("message") as HTMLTextAreaElement;
        setSending(true);
        const accepted = await trySend(field.value, onSend);
        setSending(false);
        if (accepted) field.value = "";
      }}
    >
      <div className="nova-composer-field">
        <textarea
          name="message"
          rows={1}
          placeholder={placeholder}
          aria-label={placeholder}
          defaultValue={defaultValue}
          disabled={disabled}
        />
        <div className="nova-composer-actions">
          <Button variant="quiet" icon={Mic} label="Dictate" disabled={disabled} />
          <Button variant="primary" icon={ArrowUp} label="Send" type="submit" disabled={!canSend} />
        </div>
      </div>
      {hint ? <p className="nova-composer-hint">{hint}</p> : null}
    </form>
  );
}
