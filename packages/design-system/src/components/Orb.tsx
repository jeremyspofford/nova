// The Nova mark -- the owner's own artwork, shown once per view. Never redraw
// it. assets/nova-mark.png is assets/nova-mark.jpeg with only its baked-in
// checkerboard background removed (scripts/cutout-mark.py).

export type OrbState = "idle" | "listening" | "working" | "offline";

const MARK = new URL("../../assets/nova-mark.png", import.meta.url).href;

const SIZES = { sm: 28, md: 40, lg: 96 } as const;

const LABEL: Record<OrbState, string> = {
  idle: "Nova",
  listening: "Nova is listening",
  working: "Nova is working",
  offline: "Nova is offline",
};

export interface OrbProps {
  size?: keyof typeof SIZES;
  /** listening and working light the accent glow; offline dims the mark. */
  state?: OrbState;
}

export function Orb({ size = "sm", state = "idle" }: OrbProps) {
  const px = SIZES[size];
  return (
    <img
      className="nova-orb"
      data-state={state}
      src={MARK}
      width={px}
      height={px}
      alt={LABEL[state]}
      draggable={false}
    />
  );
}
