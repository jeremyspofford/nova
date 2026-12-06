# Nova — UI Reference Board

Written 2026-12-05. The owner has no screenshots/examples of his own to provide, so this board is the design target. It names specific apps, what Nova borrows from each, and what it must not copy. Used with the Design System & UX Quality Gates section of the spec (`13-build-vs-integrate-map-v3.md`).

How builders use this: every screen design names which reference(s) it follows, in the PR. A design that follows none of these is not ready. For each screen, builders generate 2–3 variants *within* the reference's language — not free-form inventions — and the owner picks from screenshots.

## The primary board (Nova's default language)

| Reference | Borrow | Do not copy |
|---|---|---|
| **Linear** (project/issue app) | Overall density and calm; keyboard-first navigation; command menu (⌘K) as the way to do everything; subtle borders instead of shadows/cards; status and priority shown as small, quiet text+icon, never big coloured pills; speed — every interaction feels instant | Its issue-tracker-specific layouts; its purple brand tint (Nova has its own identity) |
| **Raycast** (launcher/AI) | The command palette as Nova's universal "do anything" surface; list rows with icon + title + quiet metadata on the right; extensions model as the visual language for packages/skills (grid of simple tiles, one-line descriptions); settings organised as a searchable list of extensions | Its macOS-only assumptions; red brand colour |
| **Claude app** (chat) | Chat calm: generous line spacing, no chrome competing with the text, sender shown by layout not avatars, code/artefacts presented as quiet panels; streaming that doesn't make the layout jump | Its lack of multi-session/machine awareness — Nova's chat must show *where* a session runs (machine/agent/project) as quiet metadata, which Claude never has to do |
| **Apple Home** (home surfaces) | Room-by-room grid; one big simple tile per device; status in plain words ("Front door locked"); a non-technical person can use it with zero instruction (the Katie test); scenes as single tappable items | Its limited depth — Nova can offer detail, but only one tap deeper, never by cluttering the tile grid |
| **Things 3** (task app) | Calm task/ledger lists; beautiful empty states; typography doing the work instead of colour; the feeling that a list is *finished* software, not a wireframe. Reference for Work Ledger and Activity views | Its playful rounded softness at large sizes — Nova stays slightly more technical |
| **Obsidian** (notes/graph) | Files-as-truth made visible: a file tree the user can always see and trust; graph view exists but is *secondary* to the list/read views; local-first feeling | Its graph as a hairball — Nova's Brain must be curated and spatial (see below), not a physics blob; its plugin-chaos settings |

## Per-surface references

- **Chat console** — Claude app (calm) + Linear (session list as a quiet sidebar, keyboard switching). Sessions listed by machine → agent → project with a small live-status dot. No avatars per message; timestamps on every message.
- **The Brain (memory graph)** — Obsidian graph's *idea*, executed like a star map: Nova at the centre (the owner's artwork), knowledge arranged in clusters with labels that appear as you zoom, instanced rendering at 60fps, retrieval lighting up the path a query actually used. References for feel: the "Stellar Map" concept from the owner's own Nova theme work, and astronomy apps' zoom (semantic zoom: clusters → groups → items), NOT node-link hairballs (Obsidian/Gephi default look is the anti-reference).
- **Topology / devices view** — Linear's list density + a simple machine tree (name, status, what it's running). Anti-reference: server-admin dashboards (Grafana-style chart walls). One status per machine in plain words; charts only on drill-in.
- **Services / packages view** — Raycast's extension grid + an app-store list done quietly: name, one-line description, version, health, Update button. No marketing banners, no ratings stars in v1.
- **Home view** — Apple Home, almost unchanged in spirit (see above).
- **Work Ledger** — Things 3 calm + a timesheet table that looks like a finished document. Numbers aligned, totals obvious, no dashboard widgets.
- **Onboarding wizard** — Raycast/Arc setup flows: one question per screen, a real progress indicator, plain words, skippable sections with sensible defaults. Anti-reference: YAML/config-first setup and multi-page settings forms.
- **Mobile client** — Apple Home + Claude app: one primary surface, bottom tab bar with ≤5 destinations, no hamburger menus, no overflow 'More' tab (owner rule).
- **Voice / orb surfaces** — the orb is the owner's provided artwork, shown once per view. Reference for restraint: Siri's single glowing element on an otherwise empty screen. Anti-reference: animated mascots, per-message avatars, waveform clutter.

## Global anti-references (instant reject in review)

- Generic AI-app look: purple/blue gradient backgrounds, glassmorphism cards, glowing edges, gradient text headlines
- SaaS dashboard kits: walls of equal-sized stat cards, chart confetti, grey-on-grey admin tables
- Emoji as icons, anywhere
- Mascots, illustrations of robots, "AI sparkle" iconography (✦-style sparkles as a brand device)
- Marketing copy in product UI ("supercharge", "unlock", "seamless", "AI-powered" as a label)
- Dark-mode-only designs, or light mode as an afterthought — both themes are token files with identical layout, designed together
- Placeholder/lorem content in any design presented for review

## Colour & type direction (starting point for the design system milestone)

- Neutral foundation (warm or cool grey, builder picks from the reference apps' palettes and presents variants), ONE accent colour used sparingly for state and the orb's glow — accent is a signal, not decoration.
- System-native typeface per platform for body text; one display face only for the Nova wordmark/large titles if the owner's artwork doesn't already settle it.
- Density: Linear-like on desktop, Apple-like (larger targets, more air) on mobile and home surfaces.

## What the owner does with this

Nothing up front. At the Design System milestone (Phase 0, item 2), builders present screenshot variants of the token/component system applied to two screens (chat + home) following this board; the owner reacts in one line each ("more like 2", "too dark") and the system locks. After that, this board + the locked system decide disputes without him.
