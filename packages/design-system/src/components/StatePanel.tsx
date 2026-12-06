import type { LucideIcon } from "lucide-react";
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
}

/** A designed state for a surface with nothing else to show. */
export function StatePanel({ kind, icon: Icon, title, body, action, notices }: StatePanelProps) {
  return (
    <div className="nova-state" data-kind={kind} role={kind === "error" ? "alert" : "status"}>
      {kind === "loading" ? <span className="nova-state-spinner" aria-hidden="true" /> : null}
      {Icon && kind !== "loading" ? (
        <span className="nova-state-icon">
          <Icon size={22} strokeWidth={1.75} aria-hidden="true" />
        </span>
      ) : null}
      <p className="nova-state-title">{title}</p>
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
}

/** A one-line, in-flow notice above content that is still shown (hub offline, a service down). Never a popover. */
export function Notice({ tone = "neutral", icon: Icon, children, action }: NoticeProps) {
  return (
    <div className="nova-notice" data-tone={tone} role="status">
      {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" className="nova-notice-icon" /> : null}
      <div className="nova-notice-text">{children}</div>
      {action ? <div className="nova-notice-action">{action}</div> : null}
    </div>
  );
}
