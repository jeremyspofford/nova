# @nova/design-system

Nova's tokens, themes and approved components. **Screens are assembled only
from these components.** A screen that needs something new adds it here first,
through review, with screenshots (phone + desktop, light + dark). No screen
invents its own card, colour, spacing or icon style.

Design references: `docs/spec/18-ui-reference-board.md`. Gates:
"Design System & UX Quality Gates" in `docs/spec/13-build-vs-integrate-map-v3.md`.

## Approved components

| Component | Use |
|---|---|
| `AppShell` | The frame: desktop sidebar, mobile bottom tab bar. At most 5 destinations; no "More", no hamburger. One primary surface (`children`). |
| `Header` | Screen title, one quiet meta line, the view's mark (`Orb`), a back link on drill-in pages. |
| `Orb` | The Nova mark: the owner's artwork, once per view. Glows (accent) only while listening/working. |
| `SessionList`, `SessionRow` | Sessions grouped machine → agent → project, small live-status dot, quiet metadata on the right. With `fit`, as in the desktop sidebar, it never scrolls: it shows the selected and most recent sessions that fit, then an "All sessions" row that opens the full list as a page in the main surface. |
| `MessageList`, `Message` | The conversation. No avatars: the owner's messages are right-aligned bubbles, Nova's are left-aligned text. Every message has a time. Code and file lists go in the quiet `panel`. |
| `Composer` | The message field. The placeholder says who receives it; the hint says the seat or why sending is queued. Without `onSend`, Send is disabled. The draft clears only when `onSend` returns or resolves `true` (sent or queued); on `false` or an error the text stays. |
| `Page`, `Section` | The scroll container for a non-chat page; a titled group (a room, scenes). One scroll container per view. |
| `Tile`, `TileGrid` | One device, one tile (Apple Home). Status in plain words. `on` uses the accent; `unavailable` says "No response". |
| `Button` | `primary` (one per surface at most), `secondary`, `quiet`. Text says what happens. Icon-only buttons need `label`. |
| `StatusText`, `StatusDot` | Status as small quiet text + dot: `live`, `attention`, `idle`, `down`, `off`. |
| `StatePanel` | Loading, empty and error surfaces. |
| `Notice` | An in-flow line above content that is still shown: hub offline, a service down. Never a popover. |

Every screen designs five states besides the happy path: loading, empty,
error, hub-offline, service-down (Chat, Sessions and Home in `gallery/`).

One scroll container per view: the desktop sidebar never scrolls; the view's
`MessageList` or `Page` is the only thing that does. `gallery/check-gates.js`
checks this at several viewports, along with CLS and INP (`screenshots/perf.md`).

Icons come from one set only: `lucide-react`. No emoji, no sparkles, no
hand-drawn SVG, no gradients, no glass (`src/test/slop.test.ts` enforces this).

## Tokens

The typed source of truth is `src/tokens/`:

- `scale.ts` — font stacks (system-native), type scale (desktop and mobile),
  weights, spacing (4px grid), radius, motion, density, layout.
- `themes.ts` — colour. Nova has one theme, **Graphite** (follows Linear +
  Raycast): a `light` and a `dark` token set with exactly the same keys,
  designed together. Cool neutral grey plus ONE accent, cobalt blue from the
  Nova mark's inner ring, used for state (live, on, primary action, focus) and
  the orb's glow. `critical` is only for errors and things that are down.

`src/styles/tokens.css` is generated from them — never edit it by hand:

```sh
npm run tokens -w @nova/design-system
```

In CSS, use the custom properties: `var(--nova-color-text-muted)`,
`var(--nova-space-4)`, `var(--nova-text-md-size)`, `var(--nova-radius-lg)`,
`var(--nova-size-control)`. `components.css` contains no raw colour values (tested).

Import the styles once. Light or dark follows the system setting; to force
one, set it on `<html>`:

```ts
import "@nova/design-system/styles.css";
document.documentElement.dataset.novaTheme = "dark"; // or "light"; omit to follow the system
```

Tests (`npm test` from the repo root) check: every text/background token pair
in every theme is at least 4.5:1 (WCAG), every theme has the same keys, the
generated CSS is current, and component sources have no emoji, gradients,
glass, inline SVG or raw colours.

## Screenshots

Graphite, light and dark: `screenshots/graphite/<screen>-<device>-<theme>.png`
(Chat, Sessions and Home, phone 390x844 and desktop 1440x900; plus the desktop
Chat at 1100x600 and 1100x480 showing the sidebar fitting) and
`screenshots/graphite/composite.png`. The five designed states for Chat,
Sessions and Home: `screenshots/states/<screen>-<state>-<device>-<theme>.png`.
Before/after for the review fixes: `screenshots/before-after/`. Gate
measurements: `screenshots/perf.md`.

## The Nova mark

`assets/nova-mark.jpeg` is the owner's artwork, byte-for-byte. Its
"transparent" background is a checkerboard baked into the JPEG, so
`assets/nova-mark.png` is the same image with only that background removed
(`scripts/cutout-mark.py`; nothing drawn or recoloured). The `Orb` shows the
PNG. Never draw a replacement mark.

## Gallery and screenshots

```sh
npm run gallery -w @nova/design-system   # http://127.0.0.1:5199/
```

Query: `?screen=chat|sessions|home&state=ready|loading|empty|error|hub-offline|service-down&theme=light|dark`.
Chat, Home, the session rows and "All sessions" navigate in place.

**Content.** Machines are the owner's real machines. Sessions and the
conversation are real work from this build, with times (ET, 2026-12-05) taken
from git and GitHub: PR numbers, the CI run time, Codex's review times, the
test count. Nothing shows an invented duration, latency or result. Two
exceptions for the owner to rule on:

- The owner's "Graphite." message is shown at 22:27, when the choice landed
  in git; the minute he actually sent it was not recorded.
- Home is not connected to a real home yet, so its devices and their states
  (Locked, On · 60%, Heating to 70°) are plausible, not read from his house.
  They carry no times.

The designed degraded states (hub offline, service down, errors) are
hypothetical by nature; their wording is real copy, with no invented times.

Screenshots are taken with the Playwright MCP: run
`gallery/take-screenshots.js` through `browser_run_code_unsafe` (filename)
while the gallery runs, then `uv run --with pillow python scripts/composite.py`.
`gallery/check-gates.js` (same way) measures the scroll-container, CLS and INP
gates. `scripts/before-after.py` builds side-by-side before/after images from
an older copy of `screenshots/` into `screenshots/before-after/`.
