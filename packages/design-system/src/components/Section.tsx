import type { ReactNode } from "react";

/** A titled group on a page: a room on Home, scenes. With an `id`, it can be given focus (the page goes to it). */
export function Section({ title, meta, id, children }: { title: string; meta?: ReactNode; id?: string; children: ReactNode }) {
  return (
    <section id={id} tabIndex={id === undefined ? undefined : -1} className="nova-section" aria-label={title}>
      <h2 className="nova-section-title">
        <span>{title}</span>
        {meta ? <span className="nova-section-meta">{meta}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/**
 * The scroll container for a non-chat page. One per view.
 * notices: compact cards at its top, inside its scroll region, so they never
 * squeeze it.
 */
export function Page({ children, width = "content", notices }: { children: ReactNode; width?: "content" | "reading"; notices?: ReactNode }) {
  return (
    <div className="nova-page">
      <div className="nova-page-column" data-width={width}>
        {notices ? <div className="nova-page-notices">{notices}</div> : null}
        {children}
      </div>
    </div>
  );
}

/** Plain text someone wrote (a goal, a question, a result): line breaks kept, long words wrapped. `lead`: the page's main words. */
export function Prose({ children, lead = false }: { children: string; lead?: boolean }) {
  return (
    <p className="nova-prose" data-lead={lead || undefined}>
      {children}
    </p>
  );
}

/** A row of buttons on a page. */
export function Actions({ children }: { children: ReactNode }) {
  return <div className="nova-actions">{children}</div>;
}
