import type { ReactNode } from "react";

/** live: running now (accent). attention: waiting on the owner (accent ring). idle: quiet. down: error/unreachable (critical). off: asleep or offline. */
export type Status = "live" | "attention" | "idle" | "down" | "off";

export function StatusDot({ status, label }: { status: Status; label?: string }) {
  return (
    <span
      className="nova-dot"
      data-status={status}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

export interface StatusTextProps {
  /** Plain words: "Locked", "At its usage limit until 14:00". */
  children: ReactNode;
  status?: Status;
  /** Show the dot before the words. */
  dot?: boolean;
}

export function StatusText({ children, status = "idle", dot = false }: StatusTextProps) {
  return (
    <span className="nova-status-text" data-status={status}>
      {dot ? <StatusDot status={status} /> : null}
      <span>{children}</span>
    </span>
  );
}
