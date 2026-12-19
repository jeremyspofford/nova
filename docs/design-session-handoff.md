# Design session handoff

Status on 19 Dec 2026. Read this first when a new chat or agent picks up the Nova design. Nothing here needs the owner to restate context.

## How to resume

1. Attach the repo `jeremyspofford/nova` with push access and check out the `rebuild` branch.
2. Read `CLAUDE.md`, then `docs/implementation-spec.md`, then `docs/design-overview.md`.
3. Start on the first item under Next scopes, unless the owner names another.

## Working agreement with the owner

- Design happens in chat. Building happens in Claude Code on the owner's machine. This repo is the bridge.
- One scope at a time. Stay on it until it is fleshed out and written into the docs, then move on.
- Update the spec first, then the overview, then the README. Docs-only commits go straight to `rebuild`. Ask before pushing to `main`.
- One question at a time, in plain words, with a concrete example and one recommended pick. No jargon.
- Never ask the owner something that is already decided. Check the decision log first.
- A yes only approves the question it answers. If it is unclear which question a yes belongs to, ask.
- Think person first, not device first. All of a person's devices are one synced client (D-49).
- Push back when the owner is wrong.
- When the owner is on a voice call, do not ask design questions from the chat side as well. Write down what the call decides.
- On a voice call, ask only the question: short, direct, one at a time. No status report and no second topic in the same breath. Status goes in the chat.
- A short spoken answer such as "yes" reaches the chat without its question. Read the voice transcript to see what it answered before recording it.
- Anything the owner has not said yes to is marked Proposed.
- A preference becomes a setting with a default (D-46), not a constant.
- The hub's real address is configuration. Never write it in this repo.
- Nova works on its own (HR-19, D-67). Home Assistant is the owner's first harness and not a requirement, and neither is any other harness. Do not design a feature that needs one, and take examples from more than one kind of harness.
- Keep Nova fluid (D-70). No feature per job, and nothing the owner has to define or manage in advance. Prefer: the person says it in plain words, Nova and the harnesses work out how, and Nova asks once and remembers. When a proposal adds a rule, a guard or a setting, say what it would cost in fluidity.
- No em dashes in docs or commit messages.

## Where things stand

| Scope | State |
| --- | --- |
| Foundations (M-00) | Design approved (D-23). Building it is Claude Code's job. |
| Sign-in and devices | Closed. D-24 to D-35. One item parked: whether a hub can have a second owner (Q-13). |
| Hub address | Closed. D-36 and D-37. |
| Task tracker | Closed. D-38 to D-50. |
| Coding harness | One rule so far: worktrees (D-51). On 19 Dec 2026 the owner asked that it drive coding-agent command-line tools in headless mode, such as Claude Code with `claude -p`, Codex and Gemini's, and read back the files they changed. He was told yes in outline. Not designed. Not verified: each tool's flags, what Gemini's tool is called now, and whether a subscription sign-in may be used (Q-21). |
| Reminders and the scheduler | Closed. D-52 to D-62, with the detail in `docs/design/scheduler-and-notifications.md`. One part is open: what can trigger a schedule besides a clock time (Q-23). |
| Triggers and proactive behaviour | In progress. The direction is agreed (D-63). A full proposal is in `docs/design/triggers-and-check-ins.md`, all Proposed. Its seven questions were asked one at a time. Questions 1 to 5 are answered (D-64 to D-66, D-68, D-69). Question 6, ask once then remember, is answered too (D-71). It came out of the owner's concern that the design was turning rigid (D-70). Question 7, where this is built, is answered (D-72). The six things a person would notice are approved (D-73). The plumbing behind them is still Proposed. See Next scopes for what is left. Record each answer in the spec as a decision and in the note's approval record. |
| Policy | Not opened as a scope. Two decisions landed early. The auto-run setting, which changes HR-12 (D-54): off by default, owner only and for themselves, never on a shared device. And the rule that only a signed-in person's own message is a command (D-58). |

## Next scopes, suggested order

1. Triggers and proactive behaviour (Q-23). In progress, see Where things stand. The six things a person would notice are approved (D-73). Pick up here. First, if the note's approval record does not yet show it, ask the owner one direct question: does he approve the remaining plumbing choices as written, which the note lists by number under Questions for the owner. Then write the approved design into the spec: C-08 and C-09 where they change, a new component for events and check-ins, a provider interface for decisions, the data model and the Settings table. Then close Q-23 and unblock M-13.
2. The two audit blockers that are not yet in the spec. Routing has to resolve to a skill, not only a harness (audit B-1). A harness's own model spend has to be measurable (audit B-2). See `docs/audits/2026-12-18-spec-audit.md`. The owner has not said whether to adopt the audit's proposed questions.
3. The remaining open questions in the spec, in the order of the milestones they block.

## Waiting for the owner's yes

- The order of the milestones, apart from the two positions decided in D-61.
- Defaults marked Proposed in the Settings section of the spec.
- The live task view's layout and the OpenTelemetry event format (C-05).
- What happens to the worktree of a failed or cancelled coding job (D-51).
- The fallback address for a user with no domain (Hub address).
- The choices in the triggers and check-ins design note.
- Two smaller auto-run details (D-54): limiting it to chosen harnesses, and marking its actions in the audit log.
- Two details of D-58: listing it as a hard rule, and giving a harness only the access the task's risk level needs.
- To revisit once Nova is in daily use: the quiet-hours default (D-59). The owner wants to get a feel for it first.

## Not verified

- Passkey sign-in inside the installed web app on the owner's iPhone. M-01 starts by testing it.
- That the installed web app reaches the standby's address after a promote. M-09 tests it.
- The outside claims in the 18 Dec audit and the version numbers in the M-00 design note.
- Push to the installed web app on the owner's iPhone, and the other items under Not verified in the scheduler and notifications design note.
- What Jev returns and costs (Q-03). Taken from research papers and guides on 19 Dec 2026, not from the vendor's own API reference. The owner had said he did not know what Jev returns.
