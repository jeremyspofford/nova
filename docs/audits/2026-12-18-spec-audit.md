# Spec audit, 18 Dec 2026

Status: findings and proposals only. Nothing in this file is a decision. Nothing here has been applied to `docs/implementation-spec.md` or `docs/design-overview.md`.

Audited: `docs/implementation-spec.md` and `docs/design-overview.md` at commit `fe8289c` (after D-21 and D-22). Line numbers below refer to the spec at that commit unless they say "overview".

## How it was done

- Four independent reviewers each read both docs through one lens: internal consistency and doc sync, completeness and buildability, external facts and feasibility, security and reliability.
- A separate skeptic then tried to refute every finding from each reviewer, re-reading the cited lines and checking external claims against primary sources (the A2A 1.0 specification, PostgreSQL, WebKit and Tailscale documentation).
- Raw result: 84 findings. 3 were refuted. Many of the rest are the same problem seen through different lenses, so they are merged below into 3 blockers, 11 major themes and a list of minor items.
- Severity here is the skeptic's corrected severity, not the reviewer's first rating.

## Bottom line

- **M-00 is not blocked by anything found.** Four findings suggest cheap things to do in M-00 so later milestones do not need rework. They are in the M-00 design note.
- **M-01 has two unlisted blockers:** how users and devices authenticate (B-3), and which hostname the web app is installed from (part of MJ-8).
- **M-02 has two unlisted blockers:** routing must resolve to a skill, not only a harness (B-1), and how a harness's model spend is measured (B-2).
- **Every milestone from M-02 to M-07 is blocked today** by an open question, and the overview does not show three of those questions (Q-07, Q-08, Q-12), so they are easy to miss.

## Blockers

A blocker is a gap or contradiction that makes a milestone unbuildable or unsafe as written.

### B-1 Policy needs a skill, but routing only produces a harness

- **Involves:** C-02, C-04, C-06, HR-12, tables `routing_examples` and `tasks`, M-02, M-05.
- **Problem:** the router returns "the top harness" (line 73), examples are stored per harness (lines 80, 223), the planner tags "a target harness" (line 86) and `tasks` holds only a target (line 226). But the policy check and confirmations need "the skill's risk level" before dispatch (lines 97, 202, 262). "Turn on the lights" and "put the Christmas lights in one group" both go to the Home Assistant harness, and nothing tells the hub one is act and the other is change-setup.
- **External fact:** in A2A 1.0 a skill is a descriptive entry on the agent card. A send-message request has no field that selects a skill, so the hub cannot name one on the wire without a Nova convention.
- **Effect:** the M-05 done check ("a guest device can flip a light and cannot create a group") cannot be built as written, and fixing it later reworks M-02's example generation.
- **Proposed fix:** route to a harness and a skill. Generate and store examples per skill, add a skill to `routing_examples` and `tasks`, have the planner output a skill per task, and carry the chosen skill and granted risk level in A2A message metadata under a Nova extension. For an adopted third-party agent that ignores the extension, treat the whole harness at its highest skill risk.
- **Owner question:** do you agree routing resolves to a skill, and that an agent that ignores the Nova extension is treated at its highest risk level?
- **Decide before:** M-02.

### B-2 The per-harness spend cap cannot see a harness's own model calls

- **Involves:** C-13, D-17, Q-09, table `spend_ledger`, M-06.
- **Problem:** harnesses are separate services that pick and call their own models (lines 52, 324, 474). The hub's ModelProvider only sees hub jobs. Nothing says harness model calls go through the hub or that harnesses report cost, so the per-harness cap and the M-06 done check ("a looping harness is paused at its cap") have nothing to measure.
- **Options:** (a) harnesses call models through a hub model endpoint, so the hub meters and can cut off; (b) harnesses report cost on each task result, which is trust based; (c) the cap counts only hub-side calls made for that harness, plus a limit on tasks per day.
- **Owner question:** which of the three? It shapes how the first harness is built, so it belongs with Q-09.
- **Decide before:** M-02.

### B-3 Authentication and device enrolment are not designed

- **Involves:** C-01, HR-04, table `devices`, M-01, and every control in M-05.
- **Problem:** the spec requires the hub to authenticate "the device and user" (line 66) and mentions a "registration handshake" (line 55), but gives no sign-in method, enrolment flow, credential storage, revocation or lost-phone flow. No open question covers it. As written, anything on the private network that sends the owner's user ID and a personal device ID passes.
- **Proposed fix:** add an open question that blocks M-01 covering: how the first device is enrolled at install; how later devices are approved; how a user signs in on a personal device; token lifetime and revocation; and a rule that user and device IDs are derived on the hub from the authenticated session, never taken from the request body.
- **Owner question:** is the Tailscale identity the login, or does Nova have its own login on top? (The spec calls Tailscale swappable, which argues for Nova's own.)
- **Decide before:** M-01.

## Major themes

A major finding will cause rework or a wrong build if left alone.

### MJ-1 A shared device has no user, but every message must carry a user ID

- **Involves:** HR-04, C-01, C-07, C-08, C-14, D-14, M-05.
- **Problem:** the `devices` table gives a shared device "a user or low-trust role" (line 218), while HR-04, C-01, `runs` and the audit log all need a user. Memory, routines and audit entries are undefined for a kitchen tablet. Binding it to a real person would let anyone in the room read that person's private facts.
- **Related gaps:** "sensitive actions" (line 264) is not tied to the four risk levels, and nothing says a confirmation or approval must be given on a personal device.
- **Proposed fix:** each shared device gets its own synthetic user with the low-trust role. It reads and writes only the shared memory space and uses only shared routines. Define sensitive as change-setup and destructive. Confirmations and approvals are accepted only from an authenticated personal device.
- **Owner question:** agree with a synthetic user per shared device, and is the low-trust role the guest role or a fifth role?
- **First bites:** M-05. The schema choice is cheap to make in M-00.

### MJ-2 HR-13 has no enforcement mechanism for remote or self-credentialed harnesses

- **Involves:** HR-13, C-06, C-12, M-06, overview lines 14 and 67 to 68.
- **Problem:** the only levers the hub has are which secrets it releases and which tasks it dispatches. For a harness that holds its own credentials (line 324) the hub controls neither its network nor its keys, so "the hub enforces this, not the harness" cannot hold. The overview also says a harness "runs isolated", which the spec never schedules.
- **Owner question:** does "enforce" mean (a) secret scoping plus dispatch checks, with self-credentialed harnesses trusted at install, or (b) local harnesses run in a hub-managed sandbox with network rules?

### MJ-3 Harness-to-hub calls have no contract

- **Involves:** HR-06, HR-14, Contracts, lines 295 and 407, M-03, M-09.
- **Problem:** the only contract is the hub calling harnesses. HR-06 says a harness "asks through the hub" and the standby section has harnesses holding a list of hub addresses, which only makes sense if harnesses open connections to the hub. No endpoint, protocol or authentication is defined, and a third-party harness cannot reach a hub that is never exposed to the internet.
- **Proposed fix:** state that all hub and harness traffic is started by the hub, using A2A streaming or polling and never webhook callbacks. A harness that needs another harness returns a request on its own task and the hub plans a new one. Remove "and harnesses" from lines 295 and 407.

### MJ-4 No defined way to hand a secret to a harness, and HR-09 has no mechanism

- **Involves:** HR-09, C-12, D-18, lifecycle step 9, M-02, M-06.
- **Problem:** step 9 says a task "carries only the memory facts and secrets it needs" over A2A, but no carrier is defined. A2A 1.0 section 7.6 says agents must receive credentials out of band unless an in-band mechanism is negotiated. A secret placed in a message part lands in the harness model's context, which breaks HR-09 by design. HR-09 also never defines "secret", so a code a user types into chat is in an undefined state.
- **Also:** the C-12 done check ("revoking a secret in one place cuts off every harness") is not achievable for long-lived keys already handed over, such as a Home Assistant long-lived token.
- **Proposed fix:** define a secret as a value stored in or issued by the vault. Deliver it outside the A2A message, by a per-task fetch or a hub-side proxy. Reword the revocation check to "no new task receives the secret, and the hub rotates it at the target where the target supports that". Add a canary test: plant a known value, run the suite, scan every prompt, log, trace and audit row for it.
- **Owner question:** are secrets a user types into chat inside HR-09's guarantee or outside it?

### MJ-5 Context resolution runs before the fast path and may call a model

- **Involves:** lifecycle step 3, HR-10, HR-15, C-02, C-07, C-08, Q-07, M-04.
- **Problem:** step 3 runs for every message, ahead of routines and the similarity match. If Q-07 is answered with a model, every "good night" costs a model call and fails offline, breaking the zero-model done checks. The spec also never says how memory facts get written, or how "only the facts a task needs" are chosen.
- **Proposed fix:** check routines on the raw message first, then a rules-only resolution, then the similarity match, with model-based resolution only on escalation. Write that constraint into Q-07, and add fact capture and fact selection to it.

### MJ-6 The routing-example learning loop is unscheduled and unsafe as written

- **Involves:** lifecycle step 12, HR-11, table `routing_examples`, Q-08, M-03.
- **Problem:** step 12 saves "any escalated or user-corrected message" as a new example. No milestone schedules it, no correction action exists anywhere, and a planner mistake becomes a permanent route that later dispatches with no model check. Examples are global with no user column, so one person's message text becomes shared data shown to the owner in conflict reports.
- **Proposed fix:** learned examples start as pending. Save only single-target escalations whose task completed without a correction. Never learn from guest or shared devices. Define the correction action in the client API.
- **Owner question:** are learned examples per user or shared, and how much review are you willing to do?

### MJ-7 The similarity match has gaps its checks do not cover

- **Involves:** C-02, C-04, Q-08, M-02, M-03.
- **Problem:** (a) a message with two jobs often scores high against one harness with a clear gap, so it goes out as one task and the second job is dropped with no escalation; (b) "the gap to the second match" does not say second example or second harness, and at M-02 there is only one harness; (c) thresholds depend on the embedding model, so swapping the model by config silently invalidates them.
- **Proposed fix:** fold into Q-08: define the gap as best match for harness A minus best match for any other target, add a model-free multi-job guard, and store the embedding model name with each example.

### MJ-8 Promote and fencing have no mechanism, and the web app is tied to one hostname

- **Involves:** C-15, D-15, table `hub_nodes`, lines 294 to 298, M-01, M-09.
- **Problem, fencing:** line 297 requires the old primary to rejoin as standby but gives no way for it to learn it was replaced. In a network split where the old primary is still alive, promoting creates two primaries at once, the outcome the spec calls unacceptable. `hub_nodes` cannot be the authority because each machine holds its own copy. Replication is asynchronous by default, so the newest writes are lost on promote and no loss window is stated.
- **Problem, hostname:** an installed web app, its stored session and its push subscription belong to the hostname it was installed from. An "ordered list of hub addresses" (line 295) does not by itself keep the phone working after a promote. Tailscale certificates are issued per machine name.
- **Proposed fix:** a hub generation number raised at promote and checked by clients and hubs; a primary that sees a higher number stops serving; the old primary rejoins by re-cloning; a stated loss window. For the hostname, use one stable name that moves between machines.
- **Owner questions:** (1) before M-01: is a stable hub name worth depending on a Tailscale feature or a domain you own? (2) before M-09: if a rebooted primary cannot reach its peer at all, should it stay down until you confirm?
- **Not verified:** whether Tailscale's stable service names are generally available and how they handle certificates.

### MJ-9 Key custody for backups and the standby is undefined

- **Involves:** Q-11, C-12, C-15, lines 281, 287, 289, M-06, M-09.
- **Problem:** Q-11 covers only the built-in vault key. Backups are encrypted on the hub with a key whose home is never stated. If it lives only on the hub, a dead disk makes every backup unreadable, and the mandated clean-machine restore test cannot pass.
- **Proposed fix:** widen Q-11 to cover the backup key and getting keys onto a standby, and make it block M-09 as well as M-06.
- **Owner question:** a recovery phrase shown once at setup, a key file you store, or a key held in an external manager?

### MJ-10 The offline queue has no message ID, expiry or ordering rule

- **Involves:** HR-05, line 279, table `runs`, M-01, M-09, M-11.
- **Problem:** a queued "unlock the front door" replays hours later with no time limit. A request whose reply was lost is sent again and runs twice, because nothing lets the hub recognise a repeat.
- **Proposed fix:** from M-01, every client message carries a client-made ID and a created-at time, and a resend returns the existing run. The hub, not the client, decides what to do with stale messages.
- **Owner question:** how old may a queued command be before Nova asks "still want it?" instead of running it?

### MJ-11 Several milestones depend on things scheduled later

- **Involves:** M-02, M-05, M-06, M-07, Q-06, Q-08, Q-10.
- **M-02 needs a cutoff:** with no threshold until M-03, M-02 would send every chat message to the only harness. It needs a stated provisional cutoff.
- **M-02 needs a token before the vault exists:** the Home Assistant token is needed four milestones before C-12. The spec should state an interim rule, for example the first harness holds its own token until M-06.
- **M-05 depends on Q-10:** it needs risk levels on skills, whose carrier is Q-10, but M-05 lists only Q-04.
- **M-05 and M-06 need notifications before push exists:** approval prompts and spend alerts are delivered by C-09, which arrives in M-07 behind the parked Q-06. The spec should say they are shown in the app until M-07.

## Minor items

Each is worth one sentence in the spec. None needs to be settled before M-00.

**Doc sync between the overview and the spec**

- The overview's hub table has 12 parts and says everything else is a harness; the spec has 15 components (C-01, C-11 and C-15 are missing from the overview).
- The overview's "Still open" list has 7 items; the spec has 10 questions. Q-07, Q-08 and Q-12 are missing, as are the model half of Q-09 and the metadata half of Q-10.
- The overview says a new harness is routable straight away and conflicts are flagged afterwards (overview lines 59 to 60); the spec says conflicts are shown before it goes live (line 81).
- The overview states part of the Q-04 answer as fact ("a guest can flip lights and nothing else").

**Spec wording and cross-references**

- Line 10 says build in milestone order; line 330 says the order is Proposed. Needs your confirmation and a decision entry.
- Q-04 says "per harness"; line 260 says "per harness or per skill".
- Lifecycle step 11 delivers each result as it lands, Reply handling combines answers, and Q-05 says the timing is open. Routine task lists are "ordered" but fire "in parallel".
- The planner has no "nothing fits" output, so behaviour is undefined from M-03 until the no-match path arrives in M-10.
- HR-05 allows one client-logic exception; the offline queue and address failover are two more.
- The M-10 heading has no "blocked by Q-10" although the questions table says it is. The coding harness has no question like Q-09.
- SpeechToText and TextToSpeech first implementations are "Open" with no question ID, so M-08 looks unblocked.
- The C-04 done check uses a reminder example that cannot pass at M-03, because reminders arrive in M-07.

**Gaps an implementer can fill, worth stating**

- "Nova answers itself" has no named model job, and no milestone creates the `conversations` and `messages` tables that M-01 chat needs.
- The client API has no transport choice, event format or reconnect rule, although HR-18 says the API is the product.
- A2A 1.0 has eight task states plus cancel; the spec tracks four. Canceled, rejected and auth-required need a mapping.
- "Open tasks survive a restart because they live in the database" needs a recovery step: on start, look up every unfinished task at its harness.
- One timeout rule does not fit long jobs and tasks waiting on a person. It needs a per-call limit, an inactivity limit and an overall deadline.
- The first local embedding model is not named. Its vector size and its thresholds depend on the choice.
- The data model has no home for the role-to-risk mapping or for hub-wide settings such as the daily cap.
- The audit entry is written at step 12, after dispatch, so a crash in between leaves an action with no entry. Denied requests and failed sign-ins are not audited.
- Hub confirmations should be built only from hub data so a harness reply cannot imitate one.
- The spend check is check-then-act under parallel dispatch, so parallel tasks can overshoot a cap.
- No rule limits which memory facts may go to a third-party harness or a cloud model.
- A progressive web app needs HTTPS on its Tailscale name, with certificates that expire after 90 days and need the internet to renew.
- Web push on an iPhone works only for an app added to the Home Screen and needs the internet, so reminders and approval prompts do not arrive when the internet is down. This is inside Q-06.

## Refuted

Three findings did not survive checking and need no action: missing "Done when" lines on C-09 and C-15 (the checks exist under Reliability and M-07), a set of small overview wording differences that change nothing built, and push content rules (already inside Q-06).

## Proposed changes to the open-questions list

All Proposed. None is in the spec yet.

| Proposed ID | Question | Would block | From |
| --- | --- | --- | --- |
| Q-13 | How users and devices authenticate and enrol, including the first device and a lost phone. | M-01 | B-3 |
| Q-14 | Whether routing resolves to a skill, and how the chosen skill and risk level reach the harness. | M-02 | B-1 |
| Q-15 | How a harness's own model spend is measured for the per-harness cap. | M-02, M-06 | B-2 |
| Q-16 | One stable hub hostname or an address list; the promote and fencing mechanism; the accepted data-loss window. | M-01 (hostname), M-09 (rest) | MJ-8 |
| Q-17 | Which user a shared device speaks as, and what counts as a sensitive action. | M-05 | MJ-1 |
| Q-18 | Harness contract details: who starts connections, how a secret is delivered, what "enforce" means in HR-13. | M-02, M-06 | MJ-2, MJ-3, MJ-4 |
| Q-19 | Rules for learning new routing examples, and whether they are per user. | M-03 | MJ-6 |
| Q-20 | First SpeechToText and TextToSpeech providers, and whether voice must work offline. | M-08 | Minor |

Existing questions to widen:

- **Q-07:** add that the fast path must stay model-free and offline, and add how facts are captured and selected (MJ-5).
- **Q-08:** add the definition of the gap, a multi-job guard and a provisional cutoff for M-02 (MJ-7, MJ-11).
- **Q-10:** split into the metadata carrier (blocks M-05) and the catalog (blocks M-10).
- **Q-11:** add the backup key and keys on the standby, and block M-09 too (MJ-9).

## What was not checked

- No code exists, so nothing was tested. All findings come from reading the two docs and external documentation.
- The exact A2A 1.0 release date was not confirmed from a primary source.
- Tailscale stable service names (MJ-8) were found in documentation but their release stage was not confirmed.
- Web push on iOS after a promote was reasoned from the Push API design, not tested on a phone.
