import type { ReactNode } from "react";

export interface Fact {
  label: string;
  value: ReactNode;
}

/**
 * Quiet label/value lines (Linear's property list): what a seat is, why it
 * was picked. Labels muted on the left, values in text colour; stacked on
 * phones, unless `compact` (a few short ones, before what matters more).
 */
export function Facts({ items, compact = false }: { items: readonly Fact[]; compact?: boolean }) {
  return (
    <dl className="nova-facts" data-compact={compact || undefined}>
      {items.map((f, i) => (
        <div key={`${f.label}-${i}`} className="nova-fact">
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}
