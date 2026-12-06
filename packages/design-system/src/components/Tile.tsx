import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export interface TileProps {
  icon: LucideIcon;
  name: string;
  /** Plain words: "Locked", "On · 60%", "Heating to 70°". Scenes have none. */
  status?: string;
  /** On / active / secure: the accent marks it. */
  on?: boolean;
  /** The device is not answering ("No response"). */
  unavailable?: boolean;
  onPress?: () => void;
}

/** One device, one tile (Apple Home). Detail lives one tap deeper, never on the tile. */
export function Tile({ icon: Icon, name, status, on = false, unavailable = false, onPress }: TileProps) {
  return (
    <button
      type="button"
      className="nova-tile"
      data-on={on && !unavailable ? true : undefined}
      data-unavailable={unavailable || undefined}
      aria-pressed={on}
      onClick={onPress}
    >
      <span className="nova-tile-icon">
        <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="nova-tile-text">
        <span className="nova-tile-name">{name}</span>
        {status ? <span className="nova-tile-status">{status}</span> : null}
      </span>
    </button>
  );
}

export function TileGrid({ children, size = "device" }: { children: ReactNode; size?: "device" | "scene" }) {
  return (
    <div className="nova-tile-grid" data-size={size}>
      {children}
    </div>
  );
}
