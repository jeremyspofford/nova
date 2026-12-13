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
| `AppShell` | The frame: desktop sidebar, mobile bottom tab bar. At most 5 destinations; no "More", no hamburger. A destination's `badge` is a small count of things waiting for the owner there. One primary surface (`children`); `notice` is one Notice about the app itself above it (a newer version is ready). Call `fitPhone()` once when the app starts: it keeps the shell clear of a phone's keyboard and status bar. |
| `Header` | Screen title, one quiet meta line, the view's mark (`Orb`), a back link on drill-in pages. |
| `BackLink` | The link for `Header`'s `back`: a chevron and the place it goes back to ("Sessions"). A real `href`; a plain click calls `onClick` (in-app navigation), a modified click (ctrl, meta, shift, alt, middle) is left to the browser (new tab or window). |
| `Orb` | The Nova mark: the owner's artwork, once per view. Glows (accent) only while listening/working. |
| `SessionList`, `SessionRow` | Sessions grouped machine → agent → project, small live-status dot, quiet metadata on the right. With `fit`, as in the desktop sidebar, it never scrolls: it shows the selected and most recent sessions that fit, then an "All sessions" row that opens the full list as a page in the main surface. The selected session is never dropped: on a very short window it is shown alone, without its machine heading (and below 420px of height the sidebar drops the "Nova" wordmark to make room). A row's `statusLabel` replaces the dot's status word when the state is not known ("State unknown" while the hub is not answering). |
| `MessageList`, `Message` | The conversation. No avatars: the owner's messages are right-aligned bubbles, Nova's are left-aligned text. Every message has a time. Code and file lists go in the quiet `panel`. With `onDelete`, a quiet Delete next to the time asks once, in place ("Delete for good?"); each of its buttons is named after its message ("Delete your message from 14:02") and described by the message's text. While the reader is at the bottom, `MessageList` stays there as the conversation grows and as the list itself resizes (a notice changes, the keyboard opens); only the reader scrolling up stops that. A new message from the owner (they just sent) brings the list to its newest message and it follows again, wherever the reader was (a message marked `elsewhere`, sent from another tab or device, does not). Scrolled up while something new arrives, the list stays put and a "Jump to latest" button (a real button, pill-shaped, sticky at the list's foot) takes the reader down; it goes away at the bottom. `Message`'s `busy` marks a message still arriving (aria-busy), so the log is not re-read per streamed piece; once whole, it is said once. `notices` (Notice elements) sit after the messages, in the same scroll region. The owner's text is plain (Nova's: `ReplyText`): `.nova-message-body > p` keeps single line breaks (white-space: pre-wrap). Keyboard focus follows Delete: the confirming Delete when it opens, back to Delete after Keep or a refused delete, the next message (or the list) after a delete. |
| `ReplyText` | Nova's reply as formatted text (`Message`'s children): paragraphs, calm headings, lists, bold, italic, code with Copy, quotes, tables, links; anything else as written. The text is hostile input: no HTML, no image (shown as a link), nothing that loads by itself; a link is http(s), opens a new tab without referrer or opener, and always shows the site it opens (as the browser will: punycode, a port that is not the usual one) in a chip inside the link: a link glyph on an accent fill, which nothing a reply can write looks like, with the registered name ("evil.com", "bank.co.uk") in bold, unbroken, and on top when the site needs two lines; a screen reader hears the site as part of the link's name. A link with its site is one left-to-right box that never breaks across lines among the text around it (a long one wraps inside its box; the site breaks only after a dot), so its site is never beside other words; punctuation right after a link stays in its box, and combining marks right after it are dropped; a table with a link never scrolls: its columns share the width when each has 9rem, and otherwise each row is drawn as lines of "column: value" (its column names then plain words, kept for screen readers only), so a link's words never show with its site out of view; code in a link's words is drawn as plain words; the site's registered name is bold only when certain (two labels, or three under a known shared suffix); at most four combining marks are kept on one letter; `unfinished` draws text that stopped part-way as while it was being written; a reply's direction controls and marks (U+061C, U+200E, U+200F, U+202A-202E, U+2066-2069) are dropped. A web address still being written becomes a link only once it is whole. With `streaming`, what is shown never changes as more arrives. Wide code and tables scroll sideways inside themselves. Parsed by `@lezer/markdown` (MIT, pinned): small, gives positions and never HTML; what it is given is bounded (`src/reply/parse.ts`). Styles in `styles/reply.css`. |
| `Composer` | The message field. The placeholder says who receives it; the hint says the seat or why sending is queued. Enter sends, Shift+Enter is a new line (Enter while an input method is composing does not send). Without `onSend`, Send is disabled. `onSend` returns `"sent"`, `{ queued: note }`, `{ notSent: reason }`, `{ unconfirmed: reason }` (it is not known whether the message arrived: "Not confirmed — <reason>", the text kept, never called "Not sent"; keep the reason to two lines on a phone and put details in a notice) or `{ saved: note }` (it had already arrived: the text leaves the field, the note is shown). Once an unconfirmed send is known, `settleSend(draftKey, { saved } | { notSent })` says so: saved takes the text out of the field (if the owner hasn't changed it) and shows the note; not sent shows "Not sent — <reason>", the text kept. On sent or queued only the text that was sent leaves the field, so anything typed while the send was pending stays exactly as typed (spaces and new lines included); if the owner changed the sent text itself while the send was pending (cleared and retyped it, pasted over it, edited inside it), the field is left untouched. Queued shows its note under the field. On `notSent` or an error the text stays and a "Not sent — <reason>" line says why, until the owner edits the draft. Sent text is removed as an edit, never by assigning the field's value: the caret stays where the owner left it, the browser's undo history is kept (Ctrl+Z brings the sent text back), and while an input method is composing nothing is touched until the composition ends. **Drafts** (see below): `draftKey`, and optionally a controlled `value` + `onDraftChange`. A long draft scrolls inside the field, which grows to at most 200px or 30% of the main area, and never shrinks below its full height (see "Layout"). Stop (with `onStop`, while a reply is coming) sits beside Send, never in its place, so a second tap on Send can't stop what was just sent; `stopping` while it is ending. Dictate (a mic button next to Send) shows only with `onDictate`: a button that does nothing is never shown. A `{ notSent, cause }` result is cleared by `clearNotSent(cause)` once its cause is over (the console clears "signed-out" lines when the owner signs in again); the text stays. `unsentDrafts()` lists the keys holding unsent text and `clearDrafts()` forgets every keyed draft (the owner signed out on purpose). |
| `Choices` | One choice from a short list (radio buttons, a `legend`), each option with a status dot and words and one plain line (`detail`). An `unavailable` option is shown muted (dashed edge) with its `detail` in view, and can still be chosen (the hub answers a chosen seat with its own refusal); whatever submits the choice must refuse it. Each radio is named by its label and status and described by its detail, so the detail is announced once. Ids come from React and the option's position, never its value, so they cannot collide. |
| `Page`, `Section`, `Prose`, `Actions` | The scroll container for a non-chat page; a titled group (a room, scenes). One scroll container per view. `Page`'s `notices` (Notice elements) are compact cards at its top, inside the scroll region. `Prose` is plain text someone wrote (line breaks kept); `Actions` a row of buttons. |
| `ActivityList` | Background work (Things 3): a title of at most two lines, one line of state, one quiet line of facts with the time at its end. Rows keep their height while their words and time change. Icon buttons sit at the row's end, outside its link; `below` takes a `ConfirmBar` or a `Notice`; `children` are indented under it (a coordinator's subagents). `focusActivity(id)` puts focus on a row. |
| `Code` | A short code or number to copy to, or compare with, another screen (pairing a phone). |
| `ConfirmBar` | Asks in place before something that can't be undone. Focus starts on the way out, so Enter twice never confirms; Escape keeps; `returnFocus` says where focus goes when the question goes. With `ended`, there is nothing left to confirm: it says so, at the same height, until it is closed. |
| `Tile`, `TileGrid` | One device, one tile (Apple Home). Status in plain words. `on` uses the accent; `unavailable` says "No response". |
| `Button` | `primary` (one per surface at most), `secondary`, `quiet`, `critical` (only to confirm what can't be undone, in a `ConfirmBar`). Text says what happens. Icon-only buttons need `label`. |
| `StatusText`, `StatusDot` | Status as small quiet text + dot: `live`, `attention`, `idle`, `down`, `off`. |
| `StatePanel` | Loading, empty and error surfaces. With `takeFocus`, when it replaces content whose focus fell to the page (the last message was deleted), its title takes focus. |
| `Notice` | An in-flow line above content that is still shown: hub offline, a service down. Never a popover. In a conversation or an empty state, pass notices to `MessageList`/`StatePanel` (`notices`): compact cards inside the scroll region. |

Every screen designs five states besides the happy path: loading, empty,
error, hub-offline, service-down (Chat, Sessions and Home in `gallery/`).

### Composer drafts

The Composer unmounts whenever its view does (switching tabs, Back, opening
another session), so an app keeps drafts in one of two ways:

```tsx
// Uncontrolled: the Composer keeps the draft per key (memory + sessionStorage `nova-draft:<key>`).
<Composer placeholder="Message Claude on the Dell" draftKey={sessionId} onSend={send} />

// Controlled: the app holds the text; draftKey still names the draft.
<Composer
  placeholder="Message Claude on the Dell"
  draftKey={sessionId}
  value={drafts[sessionId] ?? ""}
  onDraftChange={(d) => setDrafts((all) => ({ ...all, [sessionId]: d }))}
  onSend={send}
/>
```

With `draftKey`, a send that is still pending when the Composer unmounts
keeps its guarantees: remount the same key and Send stays disabled until it
lands; when it lands only the sent text is removed (from the shown field, or
from the kept draft when nothing shows it), text typed after it is kept, and
if the owner rewrote the sent text (even after remounting) the draft is left
alone. Drafts for different keys never mix. Without a key, a send that lands
after unmount leaves the app's draft unchanged (nothing is lost; the sent text
may stay). One Composer per key at a time. `keptDraft(key)` reads a kept
draft (so a view can keep the field while it holds something);
`discardDraft(key)` throws it away, when the owner asks. The gallery keeps a draft per
session this way (controlled, in `gallery/main.tsx`).

### Layout

One scroll container per view: the desktop sidebar never scrolls; the view's
`MessageList`, `Page` or `StatePanel` is the only thing that does (a state page
scrolls on a short window, such as a phone on its side, so its content is
always reachable), and nothing overflows the main area. One allowed exception:
the composer's own field scrolls a long draft once it reaches its maximum
height, as every chat app's does; `gallery/check-gates.js` skips form fields
explicitly.

In a chat view, the parts share the main area in this order: the header and
the whole composer (its field, up to 200px or 30% of the main area with a long
draft scrolling inside it, and its status lines: the "Queued" / "Not sent" /
"Not confirmed" line and the hint) always keep their full height; **the
conversation takes the rest, at least 25% of the main area**. Notices about
the conversation are not stacked above it: they sit after the last message,
inside its scroll region (`MessageList`'s `notices`, or an empty
`StatePanel`'s), so however many there are they never squeeze the
composer. On a short phone window (760px wide or less,
520px tall or less: a phone on its side, or with little height) the frame
gives the content more room: a compact tab bar (icon beside label, still
44px), the back link in the header's row, the header's meta on one line, a
notice's action on the same row as its text. So at every size the status
lines stay above the tab bar and nothing in the main area is out of reach.

`gallery/check-gates.js` checks all of this at 12 viewports (1440x900 down to
1024x360 on desktop; 844x390, 740x360, 667x375, 568x320, 390x844 and 390x500
on phones) in every screen and state, while resizing the window live (large
to small and back), with a 30-line draft, and on short phone windows with a
notice, a 12-line draft and a queued or "Not sent" line; plus CLS and INP
(`screenshots/perf.md`).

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

novad's recovery page, which must work with no hub, carries copies of `tokens.css`
and `components.css`. After changing either, run `npm run sync:recovery-css` (a test
fails until you do).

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
Chat loaded at 1100x600, 1100x480 and 1024x400, and
`resize-chat-from-1440x900-to-<size>-<theme>.png` showing the sidebar re-fitting
when the window is resized live, down and back up) and
`screenshots/graphite/composite.png`. The five designed states for Chat,
Sessions and Home: `screenshots/states/<screen>-<state>-<device>-<theme>.png`,
plus `states/chat-not-sent-<device>-<theme>.png` (the composer after a refused
send) and `states/chat-queued-<device>-<theme>.png` (hub offline: a send is
queued on this device). Short windows:
`states/home-<hub-offline|service-down>-<844x390|1024x360>-<theme>.png` (the
state page scrolled to its end) and
`graphite/chat-phone-390x500-long-draft-<theme>.png` (a 30-line draft). Short
phone windows, phone layout:
`states/chat-<hub-offline|service-down>-<667x375|740x360|568x320|390x500>-long-draft-<theme>.png`
(a queued send, then a 12-line draft) and
`states/sessions-hub-offline-<size>-<theme>.png`; the desktop sidebar at
`graphite/chat-desktop-1024x360-<theme>.png` (the open session kept).
The parts the console's drill-in pages use (BackLink, Field with a hint, an
error and a password, Form, Choices with an unavailable choice, Facts):
`graphite/parts-<device>-<theme>.png` and, scrolled to its end,
`graphite/parts-end-<device>-<theme>.png` (gallery `?screen=parts`). Gate
measurements: `screenshots/perf.md`.

The Activity parts: `graphite/activity-<device>-<theme>.png` (gallery
`?screen=activity`).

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
Chat, Home, the session rows and "All sessions" navigate in place; browser
Back and Forward restore the screen.

**Content.** Only machines the repo's docs name, with their source:

- **Dell XPS 8960** ("the Dell"): `docs/spec/13-build-vs-integrate-map-v3.md`,
  glossary. Claude Code runs on it: `docs/spec/15-development-plan-and-builder-prompts.md`
  (Track A) and `docs/spec/16-builder-readiness.md` (Paste 1).
- **Beelink**, the hub: `docs/spec/10-nova-in-plain-words.md`, "The shape".

The docs also mention a work laptop and a phone, but nothing records their
state, so they are not shown; nor is a Codex session, since no doc or git
record says which machine Codex runs on. Sessions and the conversation are
real work from this build, with times (ET, 2026-12-05) taken
from git and GitHub: PR numbers, the CI run time, Codex's review times, the
test count (92 tests in the repo at the 23:00 commit). Nothing shows an
invented duration, latency or result. One exception for the owner to rule on:

- The owner's "Graphite." message is shown at 22:27, when the choice landed
  in git; the minute he actually sent it was not recorded.

Home shows what is true today: Nova has no home system connected, so its
default (and empty) state is "No home connected yet". There are no rooms,
devices or device states in the gallery. The populated Home (rooms, device
tiles, scenes) will be designed against real device data once the
home-automation adapter exists. `Tile` and `TileGrid` stay approved for that.

The hub is not built yet, so its status is never shown as fact: wherever
the gallery shows the Beelink as online (ready and service-down states) it
labels that as designed: "Hub · online (designed)" on the Beelink row, and
"Designed state: the hub is not built yet" under the hub line in the desktop
sidebar's footer (gallery chrome, passed in as the shell's `footer`).

The designed degraded states (hub offline, service down, errors) are
hypothetical by nature; their wording is real copy, with no invented times. A
session whose state is unknown (hub offline) or not responding never says
"now": it shows when it was last seen, from its last update ("last seen 22:51").
With the hub offline every session's state is unknown, running or idle: each
row has a hollow dot labelled "State unknown" and its last-seen time, the
Dell reads "Unknown", and the Beelink reads "Not answering", as the notice
says.
In the gallery there is nowhere to send to, so Send answers "Not sent — the
gallery is not connected to a hub", except in the two states whose hint says
messages wait: hub offline (queued on this device) and service down (waiting
until Claude responds), which show the designed queued state.

Screenshots are taken with the Playwright MCP: run
`gallery/take-screenshots.js` through `browser_run_code_unsafe` (filename)
while the gallery runs, then `uv run --with pillow python scripts/composite.py`.
`gallery/check-gates.js` (same way) measures the scroll-container, CLS and INP
gates. `scripts/before-after.py` builds side-by-side before/after images from
an older copy of `screenshots/` into `screenshots/before-after/` when a review
asks for them (none are kept now: the last set compared a design long since
replaced).
