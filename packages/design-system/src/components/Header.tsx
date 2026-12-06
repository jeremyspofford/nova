import type { ReactNode } from "react";

export interface HeaderProps {
  title: ReactNode;
  /** One quiet line under the title: where this runs, a plain-words summary. */
  meta?: ReactNode;
  /** Usually the Orb -- the view's one mark. */
  mark?: ReactNode;
  /** A back link on drill-in pages. Shown on mobile only unless backOnDesktop. */
  back?: ReactNode;
  backOnDesktop?: boolean;
  actions?: ReactNode;
}

export function Header({ title, meta, mark, back, backOnDesktop = false, actions }: HeaderProps) {
  return (
    <header className="nova-header">
      {back ? (
        <div className="nova-header-back" data-desktop={backOnDesktop || undefined}>
          {back}
        </div>
      ) : null}
      <div className="nova-header-row">
        {mark ? <div className="nova-header-mark">{mark}</div> : null}
        <div className="nova-header-text">
          <h1 className="nova-header-title">{title}</h1>
          {meta ? <div className="nova-header-meta">{meta}</div> : null}
        </div>
        {actions ? <div className="nova-header-actions">{actions}</div> : null}
      </div>
    </header>
  );
}
