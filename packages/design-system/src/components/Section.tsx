import type { ReactNode } from "react";

/** A titled group on a page: a room on Home, scenes. */
export function Section({ title, meta, id, children }: { title: string; meta?: ReactNode; id?: string; children: ReactNode }) {
  return (
    <section id={id} className="nova-section" aria-label={title}>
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
 * squeeze it. dock: what comes and goes by itself while the page is open. It
 * sits at the page's foot, so nothing on the page moves as it changes; in a
 * short window (a phone on its side, the keyboard open) it follows the page's
 * first child instead, as there is no room to keep it in view.
 */
export function Page({ children, width = "content", notices, dock }: { children: ReactNode; width?: "content" | "reading"; notices?: ReactNode; dock?: ReactNode }) {
  return (
    <div className="nova-page" data-dock={dock === undefined ? undefined : ""}>
      <div className="nova-page-column" data-width={width}>
        {notices ? <div className="nova-page-notices">{notices}</div> : null}
        {children}
        {dock === undefined ? null : <div className="nova-page-dock">{dock}</div>}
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
