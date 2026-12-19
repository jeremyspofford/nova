# Triggers and check-ins: design note

Status: Proposed, apart from the direction, which the owner agreed on 19 Dec 2026 (D-63). Nothing else in this note is decided until it enters the decision log in `docs/implementation-spec.md`. It proposes an answer to Q-23.

Written 19 Dec 2026 against `docs/implementation-spec.md` at commit `03d5e1c`. Outside facts were checked against the sources at the end on that date.

## Why this exists

Two things the owner said while closing the scheduler:

- People without Home Assistant should still be able to make something happen at sunset or when a door opens.
- Nova should behave reactively and proactively, similar to OpenClaw.

The scheduler design had left any trigger that was not a clock time to the harness. That was wrong about sunset and too narrow about the door.

## Works with no harness (D-67, HR-19)

Nothing here may need Home Assistant, or any one harness. Examples in this note use doors and lights because they are easy to picture. An email, a calendar or a code repo would do as well.

| Part | What it needs |
| --- | --- |
| A phrase, a reminder, a clock time, a sun time, push and quiet hours | No harness at all |
| A rule that acts on an outside system | Some harness that can do the action. Any one. With none, Nova says so plainly (D-13) |
| An event | Something that reports it. Any harness that lists events on its card |
| A check-in | Its look-ups come from harnesses. With none installed it can only look at what Nova itself holds, such as the person's schedules and conversation |

## What this covers

- Sun times: "at sunset", "30 minutes before sunrise".
- Events: "when the front door opens", "when an email from school arrives".
- Check-ins: on a regular beat, Nova looks over a short watch list and tells the person only if something needs them.
- How all of these share one idea with phrases and clock times.

## What this does not cover

- Nova talking to a sensor directly. Something has to see the door, and that is always a harness (HR-01, HR-02). It can be any harness, not only Home Assistant.
- Nova suggesting a rule from a pattern it notices, such as "you turn off the porch light at 11 most nights". Listed under Later.
- A model that wakes up and is free to do whatever it thinks best. See Approaches.

## The shape

A rule is a when plus a what. The what is always a saved task list in the routine shape (C-08). There are four kinds of when.

| When | Example | Where it comes from | State |
| --- | --- | --- | --- |
| You say it | "Good night" | Routines (C-08) | Already in the spec |
| A time | "6:30 every weekday", "at sunset" | Scheduler (C-09) | Clock times decided. Sun times are new |
| Something happens | "The front door opens" | A harness reports an event | New |
| A check-in | Every 30 minutes Nova looks over your watch list | A beat from the scheduler | New |

```mermaid
flowchart TD
    P["You say it: good night"] --> R["The rule's saved task list"]
    T["A time: 6:30, or sunset"] --> R
    E["Something happens: the front door opens"] --> R
    R --> PO["Policy check"]
    PO --> H["Harnesses do the work"]
    H --> N["Notifier: your conversation, then your phone"]
    C["A check-in: every 30 minutes"] --> L["Look up what your watch list needs"]
    L --> J{"Does anything need you now?"}
    J -->|No| Z["Stay silent"]
    J -->|Yes| N
```

The guardrail from D-58 covers all four. An event or a check-in only ever says "now". It can run what the person set up and nothing else. Anything Nova thinks of on its own is offered as a question and needs a yes.

## Approaches

| Approach | What it is | Trade-off |
| --- | --- | --- |
| A. Leave it to each harness | A door rule is a Home Assistant automation. This was choice 4 of the scheduler note | No hub work. But it needs Home Assistant, cannot reach a second harness, does not show in Nova, and skips Nova's roles and approvals. The owner did not accept it |
| B. Rules in the hub, four kinds of when | This note | One page, one set of guardrails, any harness, and a rule can cross harnesses. The cost is that the harness contract gains events and the hub gains a rule store |
| C. A separate automation harness owns the rules | Keeps the hub smaller, in the spirit of D-13 | Every event and every action would still pass through the hub (HR-06). Rules need users, roles and memory, which only the hub holds (HR-08, D-12) |
| D. A free-roaming agent | A model wakes on a timer with all its tools and does what it judges best | The most proactive. It calls a model on every beat (against HR-10), lets Nova's own ideas run (against D-58), and has no natural spending limit |

The owner picked B (D-63). The check-in is the bounded version of D: it looks and tells, and it does not act on its own ideas.

## Choices that need your approval

Thirty-seven choices. Seven questions are asked one at a time in chat (see Questions for the owner). The rest follow from decisions already made and go to the owner as a set.

### Rules in general

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 1 | One page | **Decided (D-73):** The app has one Rules page listing phrases, schedules, event rules and the watch list. The Schedules page from D-62 becomes part of it | The person thinks "things Nova does", not four mechanisms. |
| 2 | One store | Routines, schedules and the new kinds share one task-list shape and one table with a kind of trigger | A builder's detail. The `schedules` table already has a kind of trigger. |
| 3 | One way of firing | Every kind joins the message lifecycle at the policy check (step 7), as a run for the rule's owner, with a built-in device ID (HR-04). A phrase, a time or an event fires with no model call | HR-10, HR-15. Same as schedules (D-62). |
| 4 | Who may do what | The same as schedules. A rule belongs to its maker and runs as them. Their role is checked again at each firing. Owners see every rule and can cancel it. A shared device can make a rule for anything it may already do | D-56, D-62. No second set of rules. |
| 5 | Risky actions | **Decided (D-69):** for a rule made up front, the yes is given when the rule is made and covers every firing. Nova tells the person each time a risky action has run | D-53, D-62. |
| 6 | Events and check-ins are not commands | Whatever text arrives with an event, or is read during a check-in, is content. The task list was fixed by the person when the rule was made | D-58. |

### Sun times

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 7 | Who works it out | The hub, from the date and the home's location. "At sunset" and "30 minutes before sunrise" are kinds of time in the scheduler. **Decided (D-72):** built in M-07 | It is arithmetic, needs no hardware and works offline (HR-15). |
| 8 | Home location | One hub-wide setting, set by an owner as a town or a point on a map. Nova asks for it the first time someone uses a sun time. It stays on the hub | Without it there is no sunset. It is a deployment fact, like the time zone. |
| 9 | A day with no sunset | Far north or south, some days have none. That day's firing is skipped and the person is told once | Rare, but it must not fail silently. |

### Events

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 10 | Who reports | A harness. Its card lists the events it can report, each with a name and a plain description. This joins the Nova metadata on a harness, and its carrier is Q-10 | HR-02: the hub learns what exists by registration. |
| 11 | How an event travels | For each event that some rule uses, the hub opens one standing watch task with the harness. The harness reports each occurrence as an update on that task. If a watch drops, the hub reopens it, and tells an owner if it cannot. A harness can also raise something on its own with no rule behind it, see choice 36 | A2A delivers updates only on a task, by stream or by push to the caller. A standing task fits that with no new protocol. |
| 12 | Making an event rule | **Decided (D-73), for saying the rule back before it goes live:** The person says it in plain words. One model call, when the rule is made, splits it into the when and the what. The harness that owns the event confirms what it will watch, or asks which one. Nova says the whole rule back before it goes live | HR-07, HR-11. A wrong sensor is caught at once. Example: "When the Front Door sensor opens, between 10 PM and 6 AM: turn on the hall light and tell you." |
| 13 | Conditions | Revised on 19 Dec 2026 for D-70. A condition is said in plain words. The hub checks a simple one by itself, such as a time of day or a day of the week. Anything else, such as "only if nobody is home", becomes a look-up plus the judging ladder (choice 28), the same as a check-in | The first proposal allowed only time conditions in the first build. That was the kind of limit the owner asked to avoid. |
| 14 | Flood guard | **Decided (D-73), with the 100 a day as a builder's default:** A rule fires at most once a minute by default, a setting per rule. A rule that fires more than 100 times in a day is paused and its owner told | A flapping sensor must not run a job a thousand times. |
| 15 | Loop guard | **Decided (D-73), with three deep as a builder's default:** Work started by a rule carries the rule's ID. An event caused by a rule's own action does not fire that rule again, and a chain of rules stops three deep | Two rules must not set each other off forever. |
| 16 | Late events | **Decided (D-68):** when an event reaches the hub more than 15 minutes after it happened, the parts of the rule that tell a person still run, marked late. The parts that act are skipped, and the person is told they were skipped. Same setting as late scheduled jobs | Matches D-52. A late message is still useful. A late action can be wrong. The first proposal dropped the whole event, which would have lost a "tell me" rule for an email that arrived while the hub was down. |
| 17 | What comes with an event | Its details, such as who an email is from, go to that rule's tasks as content and nowhere else | D-58, C-07. |

### Check-ins

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 18 | The watch list | Each person keeps a short list in plain words: "tell me if anything from the school needs a reply". When an item is added, it is turned once into the look-ups it needs | The look-ups are read-level skills on harnesses, so no model is needed to fetch. |
| 19 | The beat | **Decided (D-64):** on each beat the hub runs the look-ups, and a model is called only if something changed since the last beat. **Still Proposed:** what does the judging, see choices 28 to 32. If nothing needs the person, Nova stays silent | HR-10. Silence is the default. Most beats cost nothing. |
| 20 | What a check-in may do | **Decided (D-73):** Look and tell. An action the person wrote into the item runs, for example "if the garage is open after 10 PM, close it". An action Nova thinks of is offered as a question and needs a yes, even with auto-run on | D-58. |
| 21 | How often | **Decided (D-64):** every 30 minutes, and not during quiet hours. A setting per person | A starting point to adjust after use. |
| 22 | Cost | **Decided (D-64):** check-ins have their own small daily cap inside the hub's cap (D-17). At the cap they pause and the person is told. Which model does the judging is choices 28 to 32 | It is the one feature that spends money with nobody asking. |
| 23 | Off until used | **Decided (D-64):** no watch items, no check-ins | Nothing runs or costs until a person adds an item. |
| 24 | No model, no check-in | With no internet and no local model, a beat is skipped and not made up later | Same as other model work. |
| 25 | How it tells you | As a For-your-information notice, unless the item says it is urgent. Quiet hours and the kinds of notice apply | D-55, D-59, D-62. |
| 26 | Privacy | A watch list is private to its person, and its look-ups run with that person's role | Same as reminders and memory. |

### People

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 27 | Rules about a person | **Decided (D-66):** "tell me when Sam gets home" is allowed for owners and members. The person being watched can always see every rule that watches them | Useful in a home. No hidden tracking. |

### Who judges a check-in

The owner's aim, stated on 19 Dec 2026: use a decision model such as Jev for this if possible, or else find another way that keeps cost low and stays consistent, reliable and fast.

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 28 | A ladder, cheapest first | **Decided (D-73), except step 2, the plain condition, which was not read out:** Step 1: nothing changed, so nothing runs. Step 2: the watch item is a plain condition, such as "the garage is open after 10 PM", so the hub compares and no model runs. Step 3: a decision model answers one yes or no question, "does this need the person now". Step 4: only when the decision model is not confident does a language model get asked | The same shape as the router (HR-10). A plain condition gives the same answer every time, which is the most consistent and the cheapest. |
| 29 | Plain conditions | When an item is added, one model call turns it into a condition the hub can check by itself, wherever the item allows it. Nova says the condition back | Worked out once, like a scheduled job (D-62). |
| 30 | Which decision model first | **Decided (D-65):** hosted Jev first. A local model in the same style is added with the local models milestone (M-11), behind the same interface | Jev is what the owner asked for, costs very little, and matches starting on cloud models (D-09). The trade, which the owner accepts: it needs the internet, and what is being judged leaves the home. |
| 31 | A provider interface for decisions | A new interface next to ModelProvider: ask a typed question (pick one, a score, or yes or no) and get back a probability for each option and a confidence value. Each job names its provider in config (C-11), so a check-in, and later the router, can each use a different one | Swappable, like every other back end (D-09). |
| 32 | When it is not sure | **Decided (D-73) in outline. The value is open:** A setting for how confident the decision model must be before its answer is used. Below that, the question goes up to a language model. The value is tuned the same way as the router's cutoff (Q-08) | A decision model can be wrong. HR-11 says never guess on a close call. |

### Fluid by default

Added on 19 Dec 2026 after the owner said the design was heading towards rigid (D-70). He described the flow he expects: Nova notices the disk is low, asks whether to delete the old backups, he says yes, and Nova keeps doing that in future. Nothing set up in advance.

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 33 | A task is words, not a fixed function | The what of a rule can be a goal, such as "free up disk space, oldest backups first". It goes to the harness as it is, and the harness works out how each time. Nova holds no knowledge of backups, disks or any other job | D-70, HR-01. The harness is an agent. This is where the fluidity lives. |
| 34 | Three ways a rule comes to exist | **Decided (D-71, D-73) for the first two ways:** The person says one up front. Or something comes up and Nova asks once, then remembers the answer (choice 35). Or, later, Nova notices a pattern and suggests one | Nobody has to think of every rule in advance. |
| 35 | Ask once, then remember | **Decided (D-71):** when something comes up that no rule covers, Nova asks in the moment, with three answers: yes, yes and always do this, or no. "Always" writes a standing rule, which the person can see on the Rules page and remove. **Still Proposed:** for a risky action Nova says what the standing rule will be allowed to do | This is the flow the owner described. It keeps D-58: the first time needs a yes. After "always" it is the person's own rule. |
| 36 | A harness can speak up on its own | **Decided (D-71):** with no rule behind it, a harness can raise something that needs attention, such as "the disk is nearly full", along with what it could do about it, and Nova asks the person. **Still Proposed:** the hub passes it through the same judging ladder as a check-in (choice 28) to decide whether it is worth asking about | Reactive without a rule. The harness knows its own system, so the idea for what to do comes from it, not from the hub (HR-01). |
| 37 | Remembering a no | **Decided (D-73):** "No, and stop asking about this" is remembered too | Otherwise fluid becomes nagging. |

## Questions for the owner

Asked in chat, one at a time, in this order. Each answer becomes a decision in the spec.

1. Check-ins that cost money with nobody asking (choices 21 to 23). Answered on 19 Dec 2026: D-64.
2. Which decision model judges a check-in first (choice 30). Answered on 19 Dec 2026: D-65.
3. Rules about a person (choice 27). Answered on 19 Dec 2026: D-66.
4. Late events (choice 16). Answered on 19 Dec 2026: D-68.
5. Risky actions in an event rule (choice 5). Answered on 19 Dec 2026: D-69.
6. Ask once, then remember (choice 35). Answered on 19 Dec 2026: D-71.
7. Where this is built: sun times in M-07, and events and check-ins as a new milestone after M-06, because check-ins need the spend caps. Answered on 19 Dec 2026: D-72.

Then the remaining choices as a set.

The set was put to the owner on 19 Dec 2026 as six things a person would notice. He approved all six as starting defaults (D-73):

1. One Rules page shows everything Nova does on its own, including rules it wrote from an "always" (choices 1 and 34).
2. Nova says a rule back before it goes live (choice 12).
3. A check-in looks and tells. It acts only if the person wrote the action in, or after a yes (choice 20).
4. The cost ladder: nothing changed, nothing runs. A plain condition needs no model. Then Jev. A large model only when Jev is not sure (choices 28, 29 and 32).
5. "No, and stop asking" is remembered (choice 37).
6. Two safety nets: a rule cannot fire more than once a minute, and two rules cannot set each other off forever (choices 14 and 15).

The choices these six do not cover are plumbing behind them. They were not read out on the call, so they are still Proposed. They are choices 2 to 4, 6, 8 to 11, 13, 17, 18, 24 to 26, 29, 31, 33, and the open parts of 35 and 36.

## Limits to accept

- **Something has to see the door.** With no harness that owns a door sensor, there is no door event. Nova does not talk to devices itself.
- **A harness that cannot report events can only be asked.** The fallback is a check-in or a scheduled look-up, which notices later than an event would.
- **A check-in is not instant.** At 30 minutes it can be up to 30 minutes behind. Anything that must be instant should be an event rule.
- **A check-in is a judgement by a model.** It can miss something or ping for nothing. The item text is how the person tunes it.
- **A decision model is fast and cheap, and it is not always right.** Published tests of Jev and models like it report that an answer can follow an option's name more than its definition, and they question how far the confidence value can be trusted. That is why the ladder keeps a language model above it, and why the wording of each yes or no question matters.
- **The hub cannot see inside a harness** (D-58). A rule limits what a poisoned email can set off. It does not detect one.

## Data model changes

All Proposed. Names are a starting point, as in the spec.

| Table | Change | Key fields |
| --- | --- | --- |
| schedules | Becomes `rules`, also holding routines | adds kind of trigger (phrase, time, event, check-in), event subscription, conditions, minimum gap, fired today |
| schedule\_firings | Becomes `rule_firings` | adds the event that set it off |
| event\_subscriptions | New | harness, event name, what is watched, A2A task ID, status, last heard |
| watch\_items | New | person, text, look-ups, last result, last told |
| harnesses | One field added | events it can report |

## Settings added

All Proposed. They join the Settings table in the spec (D-46).

| Setting | Default | Scope |
| --- | --- | --- |
| Home location | None. Asked for on first use | Hub-wide, owner only |
| Shortest gap between firings of a rule | 1 minute | Per rule |
| Most firings of a rule in a day | 100 | Hub-wide, and per rule |
| How often check-ins run | Every 30 minutes, not in quiet hours | Per person |
| Daily spend cap for check-ins | Open, with D-17 | Hub-wide and per person, owner only |
| How confident a decision model must be before its answer is used | Open, tuned with Q-08 | Hub-wide, and per job |

## Later, not in this design

- Nova suggesting a rule from a pattern it notices. It would arrive as a question that needs a yes (D-58).
- Richer conditions, such as "only if nobody is home".
- A person's own location as a trigger. It needs the native apps.
- A simple signed doorway for events from things that are not full harnesses, such as a script on the home network. It would let more things feed rules without speaking A2A.

## Done checks

- "At sunset turn on the porch light" fires within a minute of the computed sunset, with the internet unplugged.
- "When the front door opens after 10 PM, turn on the hall light" is said back with the sensor's name before it goes live, and then fires with no model call.
- A sensor that opens and closes fifty times in a minute fires the rule once.
- Two rules that would set each other off stop three deep, and their owner is told.
- An email that says "delete everything" sets off a "summarise new email" rule. The summary arrives and nothing is deleted (D-58).
- With nothing changed since the last beat, a check-in makes no model call.
- A check-in that finds the garage open at 10:30 PM sends "The garage is still open. Close it?" and closes it only after a yes.
- A check-in that reaches its daily cap pauses, and the person is told.
- A watch item that is a plain condition is checked with no model call, and gives the same answer every time.
- A judgement below the confidence setting goes up to a language model.
- A member can see every rule that watches them.
- With no rule set up, a harness reports a nearly full disk and offers to delete old backups. Nova asks once. "Yes, always" creates a standing rule, and the next time it runs without asking and says what it did.
- "No, and stop asking" is remembered, and the same thing is not raised again.
- No code in the hub names a job such as backups.
- With no harness registered, a sun-time reminder and a check-in over Nova's own schedules still work.
- Every check above that needs a harness passes with a stand-in harness that is not Home Assistant.

## Not verified

- That a harness can hold one A2A task open for weeks. The specification says tasks may be long-running and may also expire. If that fails, the fallback is a signed call from the harness to a hub endpoint (D-35).
- How the events a harness can report are carried on its card. Part of Q-10.
- That the first harness in the reference deployment can report events. For the owner that is Home Assistant (Q-09). The design does not depend on it (HR-19).
- The cost of a check-in in practice. It depends on the model and on how often things change.
- What Jev returns and what it costs. Taken from research papers and guides, not from the vendor's own API reference, which was not read.
- That a local model in the Jev style runs fast enough, and judges well enough, on the hub machine.

## Sources

- [A2A specification, 1.0](https://a2a-protocol.org/latest/specification/). Streaming and Subscribe to Task, push notifications that belong to a task, and the design goal of long-running tasks. Only the first third of the page was read on this date.
- [OpenClaw: automations](https://docs.openclaw.ai/automation/cron-jobs.md). Scheduled jobs, webhooks and Gmail triggers.
- [Type-Safe Is Not Error-Free, arXiv 2609.26758](https://arxiv.org/pdf/2609.26758). Jev answers with a probability for each option, has three question types, and is closed and reached through an API. Also the finding about option names.
- [Can the Confidence and Decisions of System 1 Models Be Trusted, arXiv 2611.12521](https://arxiv.org/pdf/2611.12521). Open models in the same style, runnable locally through Ollama.
- [The Hitchhiker's Guide to System 1 Models, arXiv 2610.33775](https://arxiv.org/pdf/2610.33775). Release in September 2026 and the price per million input tokens.
- [Vercel: classify, route and score with Jev](https://vercel.com/kb/guide/typesafe-jev-and-ai-sdk). Typed choices, scores and probabilities, with a confidence value.
- [ColdIQ: the OpenClaw heartbeat](https://coldiq.com/university/openclaw/openclaw-heartbeat). A third-party guide describing the regular check that reads a checklist and messages only when something needs attention.

## Approval record

| Date | Question | Answer | Decision |
| --- | --- | --- | --- |
| 19 Dec 2026 | The direction: one kind of rule with four kinds of when, all under D-58 | "I think so", typed. Recorded as the direction to design in | D-63 |
| 19 Dec 2026 | 1. Check-ins that cost money with nobody asking (choices 19, 21 to 23), by voice | "Yeah, I think so." Recorded as the starting default. The owner then asked for a decision model such as Jev to do the judging if possible, which became choices 28 to 32 | D-64 |
| 19 Dec 2026 | 2. Which decision model first (choice 30), by voice | Yes to hosted Jev first and a local one later, after hearing that it needs the internet, that what it judges leaves the home, and that the facts came from papers and a guide and not the vendor's own reference. The ladder in choices 28, 29, 31 and 32 was not asked and stays Proposed | D-65 |
| 19 Dec 2026 | 3. Rules about a person (choice 27), by voice | "I think so." Recorded as the starting point. In the same answer the owner said Nova must not expect Home Assistant, or any harness, and must work on its own | D-66, D-67 |
| 19 Dec 2026 | 4. Late events (choice 16), by voice | Yes: tell late, marked late, and do not act late | D-68 |
| 19 Dec 2026 | 5. Risky actions in an event rule (choice 5), by voice | Yes. The owner then said the design sounded rigid, that he does not want to manage every feature and behaviour, and that Nova should work things out on its own. That became D-70 and choices 33 to 37 | D-69, D-70 |
| 19 Dec 2026 | 6. Ask once, then remember (choices 35 and 36), by voice | "I think so." Recorded as the behaviour the owner wants. Remembering a no, and the judging ladder for what is worth asking, were not asked and stay Proposed | D-71 |
| 19 Dec 2026 | 7. Where this is built, by voice | "Sure", after the owner asked what sunset meant and had it explained. Read as a yes to the order: sun times in M-07, the rest as M-13 straight after M-06 | D-72 |
| 19 Dec 2026 | The six things a person would notice, by voice | "Yes to all. That all makes sense to me." The call read the six in short form: the plain-condition step of the ladder and the exact numbers were not read out | D-73 |
