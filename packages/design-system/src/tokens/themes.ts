// Colour themes. Each variant is a pair of token files -- light and dark --
// with exactly the same keys (tested). Neutral foundation, ONE accent: the
// accent marks state (live session, a device that is on, the primary action,
// focus) and the orb's glow. It is never decoration.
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

export interface Variant {
  id: string;
  name: string;
  /** Which reference apps on the UI reference board this variant follows. */
  follows: string;
  summary: string;
  light: ColorTokens;
  dark: ColorTokens;
}

export const graphite: Variant = {
  id: "graphite",
  name: "Graphite",
  follows: "Linear (density, borders over shadows, quiet status) and Raycast (list rows)",
  summary: "Cool neutral grey; accent is the cobalt blue from the inner ring of the Nova mark.",
  light: {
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
  },
  dark: {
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
  },
};

export const linen: Variant = {
  id: "linen",
  name: "Linen",
  follows: "Claude app (chat calm, warm paper neutral) and Things 3 (typography doing the work)",
  summary: "Warm neutral grey; accent is the ember orange from the lower curve of the Nova mark.",
  light: {
    canvas: "#FDFCFA",
    sidebar: "#F5F3EF",
    surface: "#F2F0EB",
    surfaceHover: "#EBE8E2",
    surfaceSelected: "#E4E0D8",
    bubbleOwn: "#EFECE6",
    border: "#E5E1D9",
    borderStrong: "#CEC8BD",
    text: "#1E1C19",
    textMuted: "#5E5850",
    accent: "#B94818",
    accentText: "#A23F15",
    accentSoft: "#FBEDE3",
    onAccent: "#FFFFFF",
    critical: "#B0261F",
    criticalSoft: "#FBECEA",
  },
  dark: {
    canvas: "#181715",
    sidebar: "#121110",
    surface: "#211F1C",
    surfaceHover: "#292623",
    surfaceSelected: "#312E2A",
    bubbleOwn: "#2B2825",
    border: "#2C2926",
    borderStrong: "#433F3A",
    text: "#EFEBE5",
    textMuted: "#A8A197",
    accent: "#F0803F",
    accentText: "#F59B66",
    accentSoft: "#35231A",
    onAccent: "#1C0E06",
    critical: "#F47A6A",
    criticalSoft: "#301816",
  },
};

export const deepField: Variant = {
  id: "deep-field",
  name: "Deep Field",
  follows: "Apple Home (white tiles on a tinted ground, larger targets) with the Nova mark's night-sky navy",
  summary: "Blue-tinted neutral that goes deep navy in dark mode; accent is the magenta from the right edge of the Nova mark.",
  light: {
    canvas: "#F2F4F8",
    sidebar: "#E9EDF3",
    surface: "#FFFFFF",
    surfaceHover: "#E4E8F0",
    surfaceSelected: "#DCE2EC",
    bubbleOwn: "#E2E7F0",
    border: "#D9DFE9",
    borderStrong: "#BCC4D2",
    text: "#121726",
    textMuted: "#4C566B",
    accent: "#A231C2",
    accentText: "#8E2AAB",
    accentSoft: "#F6E9FA",
    onAccent: "#FFFFFF",
    critical: "#B3262B",
    criticalSoft: "#FBECEC",
  },
  dark: {
    canvas: "#0B1020",
    sidebar: "#070B17",
    surface: "#141A2C",
    surfaceHover: "#1A2135",
    surfaceSelected: "#212940",
    bubbleOwn: "#1E2538",
    border: "#1F2639",
    borderStrong: "#323B55",
    text: "#E8EBF4",
    textMuted: "#9CA4BB",
    accent: "#D46EEB",
    accentText: "#E095F1",
    accentSoft: "#2A1838",
    onAccent: "#1A0820",
    critical: "#F47B70",
    criticalSoft: "#2E1418",
  },
};

export const variants: readonly Variant[] = [graphite, linen, deepField];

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
