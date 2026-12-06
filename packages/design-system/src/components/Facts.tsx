import type { ReactNode } from "react";

export interface Fact {
  label: string;
  value: ReactNode;
}

/**
 * Quiet label/value lines (Linear's property list): what a seat is, why it
 * was picked. Labels muted on the left, values in text colour; stacked on
 * phones.
 */
export function Facts({ items }: { items: readonly Fact[] }) {
  return (
    <dl className="nova-facts">
      {items.map((f, i) => (
        <div key={`${f.label}-${i}`} className="nova-fact">
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}
