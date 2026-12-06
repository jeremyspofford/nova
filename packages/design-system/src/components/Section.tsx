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
export function Page({ children, width = "content" }: { children: ReactNode; width?: "content" | "reading" }) {
  return (
    <div className="nova-page">
      <div className="nova-page-column" data-width={width}>
        {children}
      </div>
    </div>
  );
}
