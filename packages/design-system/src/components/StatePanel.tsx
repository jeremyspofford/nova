import type { LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";

export interface StatePanelProps {
  /** loading / empty / error: the whole surface has nothing else to show. */
  kind: "loading" | "empty" | "error";
  icon?: LucideIcon;
  title: string;
  /** One or two plain sentences: what happened and what to do. */
  body?: ReactNode;
  action?: ReactNode;
  /**
   * Notice elements about the surface (the hub is offline, nothing is
   * connected): shown at the panel's foot, inside its scroll region, so they
   * never squeeze what sits below the panel (a composer).
   */
  notices?: ReactNode;
  /**
   * The panel replaced content that may have held focus (the last message
   * was deleted): if focus fell to the page, its title takes it, so keyboard
   * and screen reader users stay in place. Focus that went somewhere on
   * purpose is left alone.
   */
  takeFocus?: boolean;
}

/** A designed state for a surface with nothing else to show. */
export function StatePanel({ kind, icon: Icon, title, body, action, notices, takeFocus = false }: StatePanelProps) {
  const titleRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (!takeFocus) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    titleRef.current?.focus();
  }, [takeFocus]);
  return (
    <div className="nova-state" data-kind={kind} role={kind === "error" ? "alert" : "status"}>
      {kind === "loading" ? <span className="nova-state-spinner" aria-hidden="true" /> : null}
      {Icon && kind !== "loading" ? (
        <span className="nova-state-icon">
          <Icon size={22} strokeWidth={1.75} aria-hidden="true" />
        </span>
      ) : null}
      <p ref={titleRef} className="nova-state-title" tabIndex={takeFocus ? -1 : undefined}>
        {title}
      </p>
      {body ? <p className="nova-state-body">{body}</p> : null}
      {action ? <div className="nova-state-action">{action}</div> : null}
      {notices ? <div className="nova-state-notices">{notices}</div> : null}
    </div>
  );
}

export interface NoticeProps {
  /** neutral: degraded but working (hub offline, showing cached). critical: something is down. */
  tone?: "neutral" | "critical";
  icon?: LucideIcon;
  children: ReactNode;
  action?: ReactNode;
  /** It answers something the owner just did: scrolled into view when it appears, if it isn't already. */
  reveal?: boolean;
}

/** A one-line, in-flow notice above content that is still shown (hub offline, a service down). Never a popover. */
export function Notice({ tone = "neutral", icon: Icon, children, action, reveal = false }: NoticeProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (reveal) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [reveal]);
  return (
    <div ref={ref} className="nova-notice" data-tone={tone} role="status">
      {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" className="nova-notice-icon" /> : null}
      <div className="nova-notice-text">{children}</div>
      {action ? <div className="nova-notice-action">{action}</div> : null}
    </div>
  );
}
