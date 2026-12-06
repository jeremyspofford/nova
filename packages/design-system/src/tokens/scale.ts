// Shared scales: type, spacing, radius, motion, density, layout. These do not
// change between themes -- a theme only changes colour. Values are CSS
// strings so they can be emitted as custom properties unchanged.

export const font = {
  /** System-native face on every platform: SF on Apple, Segoe on Windows, the distro face on Linux. */
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif',
  mono: 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, "Liberation Mono", monospace',
} as const;

/** Type scale. Each step is a size and a line height. Desktop is Linear-dense; mobile is one step larger. */
export const type = {
  desktop: {
    xs: { size: "11px", line: "16px" },
    sm: { size: "12px", line: "16px" },
    md: { size: "13px", line: "20px" },
    lg: { size: "15px", line: "24px" },
    xl: { size: "17px", line: "24px" },
    xxl: { size: "24px", line: "32px" },
  },
  mobile: {
    xs: { size: "12px", line: "16px" },
    sm: { size: "13px", line: "18px" },
    md: { size: "15px", line: "22px" },
    lg: { size: "16px", line: "25px" },
    xl: { size: "20px", line: "26px" },
    xxl: { size: "28px", line: "34px" },
  },
} as const;

export const weight = {
  regular: "400",
  medium: "500",
  semibold: "600",
} as const;

/** 4px grid. */
export const space = {
  "0": "0px",
  "0-5": "2px",
  "1": "4px",
  "1-5": "6px",
  "2": "8px",
  "3": "12px",
  "4": "16px",
  "5": "20px",
  "6": "24px",
  "8": "32px",
  "10": "40px",
  "12": "48px",
  "16": "64px",
} as const;

export const radius = {
  sm: "4px",
  md: "6px",
  lg: "10px",
  xl: "14px",
  full: "999px",
} as const;

export const motion = {
  fast: "120ms",
  base: "180ms",
  slow: "260ms",
  easing: "cubic-bezier(0.2, 0, 0, 1)",
} as const;

/** Hit targets and row heights. Desktop: Linear density. Mobile: Apple-size targets (44px minimum). */
export const density = {
  desktop: { row: "32px", control: "32px", tile: "68px", tabbar: "0px" },
  mobile: { row: "48px", control: "44px", tile: "76px", tabbar: "56px" },
} as const;

export const layout = {
  /** At or below this width the shell switches to the bottom tab bar. */
  mobileMaxWidth: 760,
  sidebarWidth: "280px",
  readingWidth: "720px",
  contentWidth: "1120px",
} as const;
