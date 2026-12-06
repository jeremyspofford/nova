import { ArrowUp, Mic } from "lucide-react";
import { Button } from "./Button.tsx";

export interface ComposerProps {
  /** Says who will receive it: "Message Claude on the Dell". */
  placeholder: string;
  /** Quiet line under the field: the seat, or why sending is queued. */
  hint?: string;
  defaultValue?: string;
  disabled?: boolean;
  onSend?: (text: string) => void;
}

export function Composer({ placeholder, hint, defaultValue, disabled, onSend }: ComposerProps) {
  return (
    <form
      className="nova-composer"
      onSubmit={(e) => {
        e.preventDefault();
        const field = e.currentTarget.elements.namedItem("message") as HTMLTextAreaElement;
        if (field.value.trim() && onSend) onSend(field.value);
        field.value = "";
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
          <Button variant="primary" icon={ArrowUp} label="Send" type="submit" disabled={disabled} />
        </div>
      </div>
      {hint ? <p className="nova-composer-hint">{hint}</p> : null}
    </form>
  );
}
