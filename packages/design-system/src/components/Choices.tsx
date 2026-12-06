import type { ReactNode } from "react";
import { StatusText } from "./StatusText.tsx";
import type { Status } from "./StatusText.tsx";

export interface ChoiceOption {
  /** The value onChange reports; "" is a fine value for a default ("Let Nova pick"). */
  value: string;
  label: ReactNode;
  /** Its state in plain words, with a status dot: "Not connected", "Connected". */
  status?: { status: Status; words: string };
  /** One quiet line: what choosing it means, or why it can't be used now. */
  detail?: ReactNode;
  /**
   * It can't be used now. It can still be chosen, so the owner can see why
   * (in `detail`); whatever submits the choice must refuse it.
   */
  unavailable?: boolean;
}

export interface ChoicesProps {
  /** Names the group: "Seat". */
  legend: string;
  name: string;
  value: string;
  options: readonly ChoiceOption[];
  onChange: (value: string) => void;
}

/**
 * One choice from a short list (radio buttons), each with its state and a
 * plain-words line. For lists of a handful; a long list wants search.
 */
export function Choices({ legend, name, value, options, onChange }: ChoicesProps) {
  return (
    <fieldset className="nova-choices">
      <legend className="nova-choices-legend">{legend}</legend>
      {options.map((o) => {
        const id = `nova-choice-${name}-${o.value || "default"}`;
        return (
          <label key={o.value} className="nova-choice" htmlFor={id} data-unavailable={o.unavailable ? "" : undefined}>
            <input id={id} className="nova-choice-input" type="radio" name={name} value={o.value} checked={o.value === value} onChange={() => onChange(o.value)} aria-describedby={o.detail ? `${id}-detail` : undefined} />
            <span className="nova-choice-text">
              <span className="nova-choice-label">{o.label}</span>
              {o.status ? (
                <StatusText dot status={o.status.status}>
                  {o.status.words}
                </StatusText>
              ) : null}
              {o.detail ? (
                <span id={`${id}-detail`} className="nova-choice-detail">
                  {o.detail}
                </span>
              ) : null}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
