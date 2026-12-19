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
- Offered nine parts in one question, the owner chose to go through them one at a time. Default to that for anything he has not heard yet. A typed question card also has a length limit of about 2,000 characters.
- Never ask the owner something that is already decided. Check the decision log first.
- A yes only approves the question it answers. If it is unclear which question a yes belongs to, ask.
- Think person first, not device first. All of a person's devices are one synced client (D-49).
- Push back when the owner is wrong.
- When the owner is on a voice call, do not ask design questions from the chat side as well. Write down what the call decides.
- On a voice call, ask only the question: short, direct, one at a time. No status report and no second topic in the same breath. Status goes in the chat.
- On a voice call the owner often asks for a question to be repeated or rephrased. Lead with a concrete example, keep it to a few sentences, and record the wording he said yes to.
- A short spoken answer such as "yes" reaches the chat without its question. Read the voice transcript to see what it answered before recording it.
- Anything the owner has not said yes to is marked Proposed.
- A preference becomes a setting with a default (D-46), not a constant.
- The hub's real address is configuration. Never write it in this repo.
- Nova works on its own (HR-19, D-67). Home Assistant is the owner's first harness and not a requirement, and neither is any other harness. Do not design a feature that needs one, and take examples from more than one kind of harness.
- Keep Nova fluid (D-70). No feature per job, and nothing the owner has to define or manage in advance. Prefer: the person says it in plain words, Nova and the harnesses work out how, and Nova asks once and remembers. When a proposal adds a rule, a guard or a setting, say what it would cost in fluidity.
- Every model is swappable, local or cloud, any provider, whenever the owner wants (D-75). Do not design anything that ties a job to one model.
- No em dashes in docs or commit messages.

## Where things stand

| Scope | State |
| --- | --- |
| Foundations (M-00) | Design approved (D-23). Building it is Claude Code's job. |
| Sign-in and devices | Closed. D-24 to D-35. One item parked: whether a hub can have a second owner (Q-13). |
| Hub address | Closed. D-36 and D-37. |
| Task tracker | Closed. D-38 to D-50. |
| Coding harness | One rule so far: worktrees (D-51). On 19 Dec 2026 the owner asked that it drive coding-agent command-line tools in headless mode, such as Claude Code with `claude -p`, Codex and Gemini's, and read back the files they changed. He was told yes in outline. Not designed. Not verified: each tool's flags, what Gemini's tool is called now, and whether a subscription sign-in may be used (Q-21). |
| Reminders and the scheduler | Closed. D-52 to D-62, with the detail in `docs/design/scheduler-and-notifications.md`. Sun times were added by D-72 and D-74. |
| Triggers and proactive behaviour | Closed. D-63 to D-75, with the detail in `docs/design/triggers-and-check-ins.md`. The owner approved the last nine parts one at a time, by voice (D-74). The design is in the spec as the new C-16, with changes to C-08, C-09, C-11 and C-13, the data model and the Settings table. Q-23 is closed. M-13 is blocked only by Q-10. Twelve builder's details were never put to the owner. They are listed as Proposed under C-16. |
| Policy | Not opened as a scope. Two decisions landed early. The auto-run setting, which changes HR-12 (D-54): off by default, owner only and for themselves, never on a shared device. And the rule that only a signed-in person's own message is a command (D-58). On 19 Dec 2026 the owner asked whether D-58 guards against prompt injection. He was told it limits what an injection can do and does not detect one. The next layer is the least-access proposal under D-58, which still waits for his yes. |

## Next scopes, suggested order

1. Leftovers of triggers, a few minutes. Three of the Proposed details under C-16 are things a person would notice. Ask them one at a time. Item 7: a rule's own "tell me" pushes at once, in quiet hours too. Item 5: who is asked when a harness raises something. Item 8: what a shared device may set up. Then one more: whether a model swap is made in the app or in the config file (D-75). The other nine details are for a builder, and the owner can approve them as a set.
2. The two audit blockers that are not yet in the spec. Routing has to resolve to a skill, not only a harness (audit B-1). A harness's own model spend has to be measurable (audit B-2). See `docs/audits/2026-12-18-spec-audit.md`. The owner has not said whether to adopt the audit's proposed questions. B-2 matters more since check-ins were approved: a look-up can cost a harness a model call on every beat, and the hub cannot see that spend.
3. The remaining open questions in the spec, in the order of the milestones they block.

## Waiting for the owner's yes

- The order of the milestones, apart from the three positions decided in D-61 and D-72.
- Defaults marked Proposed in the Settings section of the spec.
- The live task view's layout and the OpenTelemetry event format (C-05).
- What happens to the worktree of a failed or cancelled coding job (D-51).
- The fallback address for a user with no domain (Hub address).
- The twelve builder's details listed as Proposed under C-16 in the spec.
- Whether a model swap is made in the app or in the config file (D-75).
- Two smaller auto-run details (D-54): limiting it to chosen harnesses, and marking its actions in the audit log.
- Two details of D-58: listing it as a hard rule, and giving a harness only the access the task's risk level needs.
- To revisit once Nova is in daily use: the quiet-hours default (D-59). The owner wants to get a feel for it first.

## Not verified

- Passkey sign-in inside the installed web app on the owner's iPhone. M-01 starts by testing it.
- That the installed web app reaches the standby's address after a promote. M-09 tests it.
- The outside claims in the 18 Dec audit and the version numbers in the M-00 design note.
- Push to the installed web app on the owner's iPhone, and the other items under Not verified in the scheduler and notifications design note.
- What Jev costs (Q-03). What it returns was checked on 19 Dec 2026 against two pages of the vendor's own docs: a yes or no question returns only the probability of yes. The vendor's full API reference page and its pricing were not read. M-13 starts by reading them.
- That a real harness can hold a watch open for weeks, and which way a watch is carried. The A2A specification was read up to about two thirds on 19 Dec 2026. See Not verified in the triggers and check-ins design note.
- The owner's impression, from a video, that n8n has solved prompt injection with a sandbox. One search on a voice call found a filter in front of the agent, not a sandbox. Its docs were not read.
