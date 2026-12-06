// Nova's colour theme: Graphite, a light and a dark token set with exactly
// the same keys (tested), designed together. It follows Linear (density,
// borders over shadows, quiet status) and Raycast (list rows): cool neutral
// grey, ONE accent -- the cobalt blue from the inner ring of the Nova mark.
// The accent marks state (live session, a device that is on, the primary
// action, focus) and the orb's glow. It is never decoration.
//
// `critical` is not a second accent: it is reserved for errors and things that
// are down.

export interface ColorTokens {
  /** Main content background. */
  canvas: string;
  /** Desktop sidebar and mobile tab bar. */
  sidebar: string;
  /** Tiles, the composer field, quiet panels. */
  surface: string;
  surfaceHover: string;
  surfaceSelected: string;
  /** The owner's own message bubble. */
  bubbleOwn: string;
  border: string;
  borderStrong: string;
  /** Primary text. */
  text: string;
  /** Secondary text: metadata, timestamps, statuses. Still >= 4.5:1. */
  textMuted: string;
  /** Accent fill: live dot, a device that is on, primary button, focus ring. */
  accent: string;
  /** Accent as text on any background. */
  accentText: string;
  /** Faint accent background: a tile that is on, a selected row's marker. */
  accentSoft: string;
  /** Text on an accent fill. */
  onAccent: string;
  /** Errors and things that are down. Text-safe. */
  critical: string;
  criticalSoft: string;
}

export type ThemeMode = "light" | "dark";

export const light: ColorTokens = {
  canvas: "#FFFFFF",
  sidebar: "#F6F7F9",
  surface: "#F3F4F6",
  surfaceHover: "#ECEEF1",
  surfaceSelected: "#E5E8EC",
  bubbleOwn: "#EEF0F3",
  border: "#E3E5E9",
  borderStrong: "#C9CED5",
  text: "#16181C",
  textMuted: "#565C66",
  accent: "#2560DC",
  accentText: "#1E55C8",
  accentSoft: "#E9F0FD",
  onAccent: "#FFFFFF",
  critical: "#B42D1C",
  criticalSoft: "#FBEEEC",
};

export const dark: ColorTokens = {
  canvas: "#111214",
  sidebar: "#0B0C0E",
  surface: "#1A1C1F",
  surfaceHover: "#212327",
  surfaceSelected: "#282B30",
  bubbleOwn: "#24272B",
  border: "#25282C",
  borderStrong: "#3A3E45",
  text: "#ECEEF1",
  textMuted: "#A0A6B0",
  accent: "#5C8FF2",
  accentText: "#8DB0F7",
  accentSoft: "#17223A",
  onAccent: "#08101F",
  critical: "#F27B6A",
  criticalSoft: "#2E1714",
};

export const theme = {
  name: "Graphite",
  follows: "Linear (density, borders over shadows, quiet status) and Raycast (list rows)",
  light,
  dark,
} as const satisfies { name: string; follows: string } & Record<ThemeMode, ColorTokens>;

export const modes: readonly ThemeMode[] = ["light", "dark"];

/** Text tokens: every one must reach 4.5:1 on every background token. */
export const textTokens = ["text", "textMuted", "accentText", "critical"] as const satisfies readonly (keyof ColorTokens)[];

/** Background tokens text can sit on. */
export const backgroundTokens = [
  "canvas",
  "sidebar",
  "surface",
  "surfaceHover",
  "surfaceSelected",
  "bubbleOwn",
  "accentSoft",
  "criticalSoft",
] as const satisfies readonly (keyof ColorTokens)[];

/** Extra pairs that are not text-on-background in the grid above. */
export const extraTextPairs = [["onAccent", "accent"]] as const satisfies readonly (readonly [keyof ColorTokens, keyof ColorTokens])[];
