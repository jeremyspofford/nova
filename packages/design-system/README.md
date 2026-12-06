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
| `SessionList`, `SessionRow` | Sessions grouped machine → agent → project, small live-status dot, quiet metadata on the right. |
| `MessageList`, `Message` | The conversation. No avatars: the owner's messages are right-aligned bubbles, Nova's are left-aligned text. Every message has a time. Code and file lists go in the quiet `panel`. |
| `Composer` | The message field. The placeholder says who receives it; the hint says the seat or why sending is queued. |
| `Page`, `Section` | The scroll container for a non-chat page; a titled group (a room, scenes). One scroll container per view. |
| `Tile`, `TileGrid` | One device, one tile (Apple Home). Status in plain words. `on` uses the accent; `unavailable` says "No response". |
| `Button` | `primary` (one per surface at most), `secondary`, `quiet`. Text says what happens. Icon-only buttons need `label`. |
| `StatusText`, `StatusDot` | Status as small quiet text + dot: `live`, `attention`, `idle`, `down`, `off`. |
| `StatePanel` | Loading, empty and error surfaces. |
| `Notice` | An in-flow line above content that is still shown: hub offline, a service down. Never a popover. |

Every screen designs five states besides the happy path: loading, empty,
error, hub-offline, service-down (see `gallery/Chat.tsx`, `gallery/Home.tsx`).

Icons come from one set only: `lucide-react`. No emoji, no sparkles, no
hand-drawn SVG, no gradients, no glass (`src/test/slop.test.ts` enforces this).

## Tokens

The typed source of truth is `src/tokens/`:

- `scale.ts` — font stacks (system-native), type scale (desktop and mobile),
  weights, spacing (4px grid), radius, motion, density, layout.
- `themes.ts` — colour. Each variant is a `light` and a `dark` token set with
  exactly the same keys. Neutral foundation plus ONE accent, used for state
  (live, on, primary action, focus) and the orb's glow. `critical` is only for
  errors and things that are down.

`src/styles/tokens.css` is generated from them — never edit it by hand:

```sh
npm run tokens -w @nova/design-system
```

In CSS, use the custom properties: `var(--nova-color-text-muted)`,
`var(--nova-space-4)`, `var(--nova-text-md-size)`, `var(--nova-radius-lg)`,
`var(--nova-size-control)`. `components.css` contains no raw colour values (tested).

Import the styles once, then set the variant and (optionally) theme on `<html>`:

```ts
import "@nova/design-system/styles.css";
document.documentElement.dataset.novaVariant = "graphite"; // or "linen", "deep-field"
document.documentElement.dataset.novaTheme = "dark";       // omit to follow the system
```

Tests (`npm test` from the repo root) check: every text/background token pair
in every theme is at least 4.5:1 (WCAG), every theme has the same keys, the
generated CSS is current, and component sources have no emoji, gradients,
glass, inline SVG or raw colours.

## Variants (for the owner to pick one)

| Variant | Follows | Neutral | Accent |
|---|---|---|---|
| Graphite | Linear + Raycast | cool grey | cobalt blue, from the mark's inner ring |
| Linen | Claude app + Things 3 | warm grey | ember orange, from the mark's lower curve |
| Deep Field | Apple Home, with the mark's night-sky navy | blue-tinted grey, deep navy in dark | magenta, from the mark's right edge |

Same components and layout; only tokens differ. Screenshots:
`screenshots/<variant>/<screen>-<device>-<theme>.png` and
`screenshots/<variant>/composite.png`; designed states (Graphite):
`screenshots/states/`.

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

Query: `?variant=graphite|linen|deep-field&screen=chat|sessions|home&state=ready|loading|empty|error|hub-offline|service-down&theme=light|dark`.
All content is real (the owner's machines, seats, namespaces, home).

Screenshots are taken with the Playwright MCP: run
`gallery/take-screenshots.js` through `browser_run_code_unsafe` (filename)
while the gallery runs, then `uv run --with pillow python scripts/composite.py`.
