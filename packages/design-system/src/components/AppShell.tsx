import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export interface Destination {
  id: string;
  label: string;
  icon: LucideIcon;
  /** A small count of things waiting for the owner there; its label says what: "2 need your answer". */
  badge?: { count: number; label: string };
}

export interface AppShellProps {
  /** At most five. The same list is the desktop sidebar and the mobile tab bar -- no "More", no hamburger. */
  destinations: readonly Destination[];
  active: string;
  onNavigate?: (id: string) => void;
  /** Extra sidebar content under the destinations on desktop (e.g. the session list on Chat). */
  sidebar?: ReactNode;
  /** Quiet footer at the bottom of the desktop sidebar (e.g. hub status). */
  footer?: ReactNode;
  /** One Notice about the app itself (a newer version is ready), above the primary surface. */
  notice?: ReactNode;
  /** The one primary surface. */
  children: ReactNode;
}

export function AppShell({ destinations, active, onNavigate, sidebar, footer, notice, children }: AppShellProps) {
  if (destinations.length > 5) {
    throw new Error("AppShell takes at most five destinations (owner rule: no 'More' tab).");
  }
  const item = (d: Destination, where: "side" | "tab") => {
    const Icon = d.icon;
    return (
      <a
        key={d.id}
        href={`#${d.id}`}
        className={where === "side" ? "nova-nav-item" : "nova-tab"}
        aria-current={d.id === active ? "page" : undefined}
        onClick={(e) => {
          if (onNavigate) {
            e.preventDefault();
            onNavigate(d.id);
          }
        }}
      >
        <Icon size={where === "side" ? 16 : 22} strokeWidth={1.75} aria-hidden="true" />
        <span>{d.label}</span>
        {d.badge && d.badge.count > 0 ? (
          <span className="nova-badge" role="img" aria-label={d.badge.label}>
            {d.badge.count > 99 ? "99+" : d.badge.count}
          </span>
        ) : null}
      </a>
    );
  };
  return (
    <div className="nova-shell">
      <aside className="nova-sidebar">
        <div className="nova-wordmark">Nova</div>
        <nav className="nova-nav" aria-label="Main">
          {destinations.map((d) => item(d, "side"))}
        </nav>
        {sidebar ? <div className="nova-sidebar-extra">{sidebar}</div> : <div className="nova-sidebar-extra" />}
        {footer ? <div className="nova-sidebar-footer">{footer}</div> : null}
      </aside>
      <main className="nova-main">
        {notice}
        {children}
      </main>
      <nav className="nova-tabbar" aria-label="Main">
        {destinations.map((d) => item(d, "tab"))}
      </nav>
    </div>
  );
}
