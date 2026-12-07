import type { ReactNode } from "react";

/** A titled group on a page: a room on Home, scenes. */
export function Section({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="nova-section" aria-label={title}>
      <h2 className="nova-section-title">
        <span>{title}</span>
        {meta ? <span className="nova-section-meta">{meta}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** The scroll container for a non-chat page. One per view. */
export function Page({ children, width = "content", notices }: { children: ReactNode; width?: "content" | "reading"; /** Notice elements about the page: compact cards at its top, inside its scroll region, so they never squeeze it. */ notices?: ReactNode }) {
  return (
    <div className="nova-page">
      <div className="nova-page-column" data-width={width}>
        {notices ? <div className="nova-page-notices">{notices}</div> : null}
        {children}
      </div>
    </div>
  );
}
