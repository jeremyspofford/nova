import type { FormEvent, ReactNode } from "react";

export interface FieldProps {
  /** Says what goes in, in plain words: "Namespace". */
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  /** One quiet line under the field: an example, or what the value is for. */
  hint?: ReactNode;
  /** Replaces the hint when the value cannot be used, and says how to fix it. */
  error?: string | undefined;
  placeholder?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  /** "password" hides what is typed: a sign-in token, never shown on screen. */
  type?: "text" | "password";
  /** A code copied from another screen: a phone's keyboard starts in capitals. The value's case is left alone. */
  capitals?: boolean;
}

/** One labelled text field. The label is always visible; the error says how to fix it. */
export function Field({ label, name, value, onChange, hint, error, placeholder, autoFocus, disabled, type = "text", capitals = false }: FieldProps) {
  const id = `nova-field-${name}`;
  const note = error ?? hint;
  return (
    <div className="nova-field" data-invalid={error ? "" : undefined}>
      <label className="nova-field-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="nova-field-input"
        type={type}
        name={name}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        disabled={disabled}
        autoComplete="off"
        autoCapitalize={capitals ? "characters" : "none"}
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={note ? `${id}-note` : undefined}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      {note ? (
        <p id={`${id}-note`} className="nova-field-note" role={error ? "alert" : undefined}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

export interface FormProps {
  /** Called with the submit event already prevented. */
  onSubmit: () => void;
  children: ReactNode;
  /** The buttons, under the fields. One primary at most. */
  actions?: ReactNode;
  /** Names the form for assistive tech: "Start a session". */
  label: string;
}

/** A stack of fields with its buttons under them. Lives inside a Page. */
export function Form({ onSubmit, children, actions, label }: FormProps) {
  return (
    <form
      className="nova-form"
      aria-label={label}
      noValidate
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
      {actions ? <div className="nova-form-actions">{actions}</div> : null}
    </form>
  );
}
