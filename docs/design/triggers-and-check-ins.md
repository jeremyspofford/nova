# Triggers and check-ins: design note

Status: Approved by the owner on 19 Dec 2026 (D-63 to D-74). The approval record at the end says which answer settled which choice. Q-23 is closed, and the design is in the spec as C-16. A short list of builder's details was never put to the owner and is still Proposed. See Details still Proposed.

Written 19 Dec 2026 against `docs/implementation-spec.md` at commit `03d5e1c`. Outside facts were checked against the sources at the end on that date. The A2A specification and the vendor's own docs for Jev were read later the same day, and the note was corrected where they differed.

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

Thirty-seven choices. Seven questions were asked one at a time (see Questions for the owner). Six things a person would notice were then approved as a set (D-73). The plumbing behind them was put to the owner as nine parts, which he chose to go through one at a time (D-74).

### Rules in general

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 1 | One page | **Decided (D-73):** The app has one Rules page listing phrases, schedules, event rules and the watch list. The Schedules page from D-62 becomes part of it | The person thinks "things Nova does", not four mechanisms. |
| 2 | One store | **Decided (D-74):** Routines, schedules and the new kinds share one task-list shape and one table with a kind of trigger | A builder's detail. The `schedules` table already has a kind of trigger. |
| 3 | One way of firing | **Decided (D-74):** Every kind joins the message lifecycle at the policy check (step 7), as a run for the rule's owner, with a built-in device ID (HR-04). A phrase, a time or an event fires with no model call. The one exception is a condition that needs a judgement (choice 13) | HR-10, HR-15. Same as schedules (D-62). |
| 4 | Who may do what | **Decided (D-74):** The same as schedules. A rule belongs to its maker and runs as them. Their role is checked again at each firing. Owners see every rule and can cancel it. **Still Proposed, not read out:** a shared device can make a rule for anything it may already do | D-56, D-62. No second set of rules. |
| 5 | Risky actions | **Decided (D-69):** for a rule made up front, the yes is given when the rule is made and covers every firing. Nova tells the person each time a risky action has run | D-53, D-62. |
| 6 | Events and check-ins are not commands | **Decided (D-74):** Whatever text arrives with an event, or is read during a check-in, is content. The task list was fixed by the person when the rule was made | D-58. |

### Sun times

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 7 | Who works it out | The hub, from the date and the home's location. "At sunset" and "30 minutes before sunrise" are kinds of time in the scheduler. **Decided (D-72):** built in M-07 | It is arithmetic, needs no hardware and works offline (HR-15). |
| 8 | Home location | **Decided (D-74):** One hub-wide setting, set by an owner as a town or a point on a map. Nova asks for it the first time someone uses a sun time. It stays on the hub | Without it there is no sunset. It is a deployment fact, like the time zone. |
| 9 | A day with no sunset | **Decided (D-74):** Far north or south, some days have none. That day's firing is skipped and the person is told once | Rare, but it must not fail silently. |

### Events

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 10 | Who reports | **Decided (D-74):** A harness. The card listing that follows was in the first wording of the question only, and it follows from HR-02. Its card lists the events it can report, each with a name and a plain description. This joins the Nova metadata on a harness, and its carrier is Q-10 | HR-02: the hub learns what exists by registration. |
| 11 | How an event travels | **Decided (D-74) in outline:** For each event that some rule uses, the hub keeps one standing watch open with the harness, and the harness reports each occurrence on it. If a watch drops, the hub reopens it by itself, and tells an owner if it cannot, so a rule never stops working silently. A harness can also raise something on its own with no rule behind it, see choice 36. The owner asked for this to be put again in plainer words, and his yes was to that wording. **Still Proposed:** the watch is a long-running A2A task, carried by push or by a held stream. See Details still Proposed | A2A delivers updates only on a task, by stream or by push to the caller. A standing task fits that with no new protocol. Checked against the A2A specification on 19 Dec 2026, see Not verified. |
| 12 | Making an event rule | **Decided (D-73), for saying the rule back before it goes live:** The person says it in plain words. One model call, when the rule is made, splits it into the when and the what. The harness that owns the event confirms what it will watch, or asks which one. Nova says the whole rule back before it goes live | HR-07, HR-11. A wrong sensor is caught at once. Example: "When the Front Door sensor opens, between 10 PM and 6 AM: turn on the hall light and tell you." |
| 13 | Conditions | **Decided (D-74):** Revised on 19 Dec 2026 for D-70. A condition is said in plain words. The hub checks a simple one by itself, such as a time of day or a day of the week. Anything else, such as "only if nobody is home", becomes a look-up plus the judging ladder (choice 28), the same as a check-in | The first proposal allowed only time conditions in the first build. That was the kind of limit the owner asked to avoid. |
| 14 | Flood guard | **Decided (D-73), with the 100 a day as a builder's default:** A rule fires at most once a minute by default, a setting per rule. A rule that fires more than 100 times in a day is paused and its owner told | A flapping sensor must not run a job a thousand times. |
| 15 | Loop guard | **Decided (D-73), with three deep as a builder's default:** Work started by a rule carries the rule's ID. An event caused by a rule's own action does not fire that rule again, and a chain of rules stops three deep | Two rules must not set each other off forever. |
| 16 | Late events | **Decided (D-68):** when an event reaches the hub more than 15 minutes after it happened, the parts of the rule that tell a person still run, marked late. The parts that act are skipped, and the person is told they were skipped. Same setting as late scheduled jobs | Matches D-52. A late message is still useful. A late action can be wrong. The first proposal dropped the whole event, which would have lost a "tell me" rule for an email that arrived while the hub was down. |
| 17 | What comes with an event | **Decided (D-74):** Its details, such as who an email is from, go to that rule's tasks as content and nowhere else | D-58, C-07. |

### Check-ins

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 18 | The watch list | **Decided (D-74):** Each person keeps a short list in plain words: "tell me if anything from the school needs a reply". **Still Proposed, not read out:** when an item is added, it is turned once into the look-ups it needs | The look-ups are read-level skills on harnesses, so no model is needed to fetch. |
| 19 | The beat | **Decided (D-64):** on each beat the hub runs the look-ups, and a model is called only if something changed since the last beat. **Still Proposed:** what does the judging, see choices 28 to 32. If nothing needs the person, Nova stays silent | HR-10. Silence is the default. Most beats cost nothing. |
| 20 | What a check-in may do | **Decided (D-73):** Look and tell. An action the person wrote into the item runs, for example "if the garage is open after 10 PM, close it". An action Nova thinks of is offered as a question and needs a yes, even with auto-run on | D-58. |
| 21 | How often | **Decided (D-64):** every 30 minutes, and not during quiet hours. A setting per person | A starting point to adjust after use. |
| 22 | Cost | **Decided (D-64):** check-ins have their own small daily cap inside the hub's cap (D-17). At the cap they pause and the person is told. Which model does the judging is choices 28 to 32. **Widened (D-74):** the same cap covers everything Nova judges with nobody asking, which adds conditions that need a judgement (choice 13) and what a harness raises (choice 36) | It is the one feature that spends money with nobody asking. |
| 23 | Off until used | **Decided (D-64):** no watch items, no check-ins | Nothing runs or costs until a person adds an item. |
| 24 | No model, no check-in | **Decided (D-74), revised:** With no internet and no local model, only the items that need a model are skipped on that beat, and they are not made up later. An item that is a plain condition is still checked | Revised on 19 Dec 2026. The first proposal skipped the whole beat, which went against step 2 of the ladder (choice 28) and against HR-15. Example: the internet is out at 10:30 PM and the garage is open. The person is still told, on any device with Nova open at home. |
| 25 | How it tells you | **Decided (D-74):** As a For-your-information notice, unless the item says it is urgent, in which case it pushes at once. Quiet hours and the kinds of notice apply | D-55, D-59, D-62. |
| 26 | Privacy | **Decided (D-74):** A watch list is private to its person, and its look-ups run with that person's role | Same as reminders and memory. |

### People

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 27 | Rules about a person | **Decided (D-66):** "tell me when Sam gets home" is allowed for owners and members. The person being watched can always see every rule that watches them | Useful in a home. No hidden tracking. |

### Who judges a check-in

The owner's aim, stated on 19 Dec 2026: use a decision model such as Jev for this if possible, or else find another way that keeps cost low and stays consistent, reliable and fast.

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 28 | A ladder, cheapest first | **Decided (D-73). Step 2, the plain condition, was not read out then and was approved in D-74:** Step 1: nothing changed, so nothing runs. Step 2: the watch item is a plain condition, such as "the garage is open after 10 PM", so the hub compares and no model runs. Step 3: a decision model answers one yes or no question, "does this need the person now". Step 4: only when the decision model is not confident does a language model get asked | The same shape as the router (HR-10). A plain condition gives the same answer every time, which is the most consistent and the cheapest. |
| 29 | Plain conditions | **Decided (D-74):** When an item is added, one model call turns it into a condition the hub can check by itself, wherever the item allows it. Nova says the condition back | Worked out once, like a scheduled job (D-62). |
| 30 | Which decision model first | **Decided (D-65):** hosted Jev first. A local model in the same style is added with the local models milestone (M-11), behind the same interface | Jev is what the owner asked for, costs very little, and matches starting on cloud models (D-09). The trade, which the owner accepts: it needs the internet, and what is being judged leaves the home. |
| 31 | A provider interface for decisions | **Decided (D-74):** A new interface next to ModelProvider, named DecisionProvider: ask a typed question (pick one, a score, or yes or no) and get back a probability for each answer. Each job names its provider in config (C-11), so a check-in, and later the router, can each use a different one. Corrected on 19 Dec 2026 from the vendor's docs: Jev returns a confidence value for pick-one and score questions only. A yes or no question returns one number, the probability of yes | Swappable, like every other back end (D-09). The owner added that every model must be swappable this way, local or cloud, whenever he wants (D-75). |
| 32 | When it is not sure | **Decided (D-73) in outline. The value is open:** A setting for how confident the decision model must be before its answer is used. Below that, the question goes up to a language model. The value is tuned the same way as the router's cutoff (Q-08). Corrected on 19 Dec 2026: for a yes or no question the cutoff is set on the probability itself. The answer is used at or above the cutoff for yes, or at or below the cutoff for no, and anything in between goes up. The vendor suggests starting at 0.7 and 0.3 | A decision model can be wrong. HR-11 says never guess on a close call. |

### Fluid by default

Added on 19 Dec 2026 after the owner said the design was heading towards rigid (D-70). He described the flow he expects: Nova notices the disk is low, asks whether to delete the old backups, he says yes, and Nova keeps doing that in future. Nothing set up in advance.

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 33 | A task is words, not a fixed function | **Decided (D-74):** The what of a rule can be a goal, such as "free up disk space, oldest backups first". It goes to the harness as it is, and the harness works out how each time. Nova holds no knowledge of backups, disks or any other job | D-70, HR-01. The harness is an agent. This is where the fluidity lives. The trade, which the owner heard before his yes: it is less predictable. A yes covers the words, so what counts as oldest is decided on the day, by the harness. |
| 34 | Three ways a rule comes to exist | **Decided (D-71, D-73) for the first two ways:** The person says one up front. Or something comes up and Nova asks once, then remembers the answer (choice 35). Or, later, Nova notices a pattern and suggests one | Nobody has to think of every rule in advance. |
| 35 | Ask once, then remember | **Decided (D-71):** when something comes up that no rule covers, Nova asks in the moment, with three answers: yes, yes and always do this, or no. "Always" writes a standing rule, which the person can see on the Rules page and remove. **Decided (D-74):** for a risky action Nova first says what the standing rule will be allowed to do, and the person confirms. Example: "From now on, when the disk is low, I will delete the oldest backups without asking. OK?" | This is the flow the owner described. It keeps D-58: the first time needs a yes. After "always" it is the person's own rule. |
| 36 | A harness can speak up on its own | **Decided (D-71):** with no rule behind it, a harness can raise something that needs attention, such as "the disk is nearly full", along with what it could do about it, and Nova asks the person. **Decided (D-74):** the hub first passes it through the same judging ladder as a check-in (choice 28) to decide whether it is worth asking about. If it is not, Nova stays quiet. The trade, which the owner heard before his yes: the judging can be wrong and hold back something he would have wanted | Reactive without a rule. The harness knows its own system, so the idea for what to do comes from it, not from the hub (HR-01). |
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

The choices these six do not cover are plumbing behind them: choices 2 to 4, 6, 8 to 11, 13, 17, 18, 24 to 26, 29, 31, 33, and the open parts of 35 and 36. They were put to the owner on 19 Dec 2026 as nine parts. He chose to go through them one at a time, by voice, and said yes to each (D-74):

1. One store and one way of firing. Every kind of rule is saved and fired the same way, runs as the person who made it with their permissions checked every time, and owners can see and cancel any rule (choices 2 to 4).
2. Text that comes with an event is content, never a command (choices 6 and 17).
3. Sunset needs the home's location, set once by an owner. On a day with no sunset the rule is skipped and the person is told (choices 8 and 9).
4. Events come from harnesses. Nova keeps a watch open, reconnects by itself, and says so when it cannot (choices 10 and 11).
5. Conditions in plain words. A simple one Nova checks itself. Anything else becomes a look-up plus the judging ladder (choice 13).
6. The watch list is private. A plain test needs no model and is said back. A hit is a low-priority notice unless the item is marked urgent (choices 18, 25, 26 and 29, and step 2 of choice 28).
7. The decision model is swappable (choice 31).
8. An action can be a goal in words that the harness works out each time (choice 33).
9. Before an "always" on a risky action, Nova says what the standing rule may do. What a harness raises is judged first, and Nova stays quiet if it is not worth asking about (the open parts of choices 35 and 36).

Two parts changed this note, and each was asked on its own. With no model reachable, only the watch items that need one are skipped (choice 24). And everything Nova judges with nobody asking shares the one small daily cap (choice 22).

## Details still Proposed

Builder's details under the approved choices that were never put to the owner. The full list is in the spec under C-16, numbered 1 to 12, and that list is the one to keep current. Three of them a person would notice:

- A rule's own "tell me" pushes at once, in quiet hours too. Otherwise "when the front door opens between 10 PM and 6 AM, tell me" would wait until morning under the quiet-hours default (D-59).
- Who is asked when a harness raises something: the person it belongs to if the harness names one, and otherwise the owners.
- A shared device cannot add to a watch list, and can make an event rule for anything it may already do (D-56).

The rest are how a watch is carried, how a repeat of the same event is recognised, how an "always" and a "stop asking" are matched and stored, keeping a record of what the judging held back, setting the home's location when the first person to ask is not an owner, turning a watch item into look-ups, the flood guard on what a harness raises, and the starting cutoffs for Jev.

## Limits to accept

- **Something has to see the door.** With no harness that owns a door sensor, there is no door event. Nova does not talk to devices itself.
- **A harness that cannot report events can only be asked.** The fallback is a check-in or a scheduled look-up, which notices later than an event would.
- **A check-in is not instant.** At 30 minutes it can be up to 30 minutes behind. Anything that must be instant should be an event rule.
- **A check-in is a judgement by a model.** It can miss something or ping for nothing. The item text is how the person tunes it.
- **A decision model is fast and cheap, and it is not always right.** Published tests of Jev and models like it report that an answer can follow an option's name more than its definition, and they question how far the confidence value can be trusted. That is why the ladder keeps a language model above it, and why the wording of each yes or no question matters.
- **The hub cannot see inside a harness** (D-58). A rule limits what a poisoned email can set off. It does not detect one.
- **The loop guard needs the harness to say what caused an event.** Added on 19 Dec 2026. Where a harness cannot, the hub cannot tell that a rule set off its own event, and the flood guard (choice 14) is the backstop.
- **A look-up is free for the hub, and maybe not for the harness.** Added on 19 Dec 2026. The hub calls no model to run a look-up. A harness may use its own model to answer one, every beat, and the hub cannot measure that spend yet (audit B-2). So "most beats cost nothing" holds for the hub only, until B-2 is settled.
- **An event that happens while its watch is down can be lost.** Added on 19 Dec 2026. A2A replays nothing after a dropped stream, and a harness does not have to retry a push. The late path (choice 16) only helps when the harness keeps the event and sends it later.

## Data model changes

Approved with the design (D-74) and now in the spec. Names are a starting point, as in the spec.

| Table | Change | Key fields |
| --- | --- | --- |
| schedules | Becomes `rules`, also holding routines | adds how it came to exist, kind of trigger (phrase, time, event, check-in), sun time with offset, event subscription, conditions, the person it watches, shortest gap, fired today |
| schedule\_firings | Becomes `rule_firings` | adds the event that set it off |
| event\_subscriptions | New | harness, event name, what is watched, A2A task ID, status, last heard |
| watch\_items | New | person, text, urgent, look-ups, its plain condition if it has one, the rule that holds an action written into it, last result, last told, status |
| harnesses | One field added | events it can report |

## Settings added

Approved with the design (D-64, D-73, D-74) and now in the Settings table in the spec (D-46). The values marked Open are still open.

| Setting | Default | Scope |
| --- | --- | --- |
| Home location | None. Asked for on first use | Hub-wide, owner only |
| Shortest gap between firings of a rule | 1 minute | Per rule |
| Most firings of a rule in a day | 100 | Hub-wide, and per rule |
| How deep a chain of rules may go | 3 | Hub-wide |
| How often check-ins run | Every 30 minutes, not in quiet hours | Per person |
| Daily spend cap for what Nova judges with nobody asking | Open, with D-17 | Hub-wide and per person, owner only |
| How sure a decision model must be before its answer is used | Open, tuned with Q-08. Proposed start for Jev: yes at 0.7 or above, no at 0.3 or below | Hub-wide, and per job |

## Later, not in this design

- Nova suggesting a rule from a pattern it notices. It would arrive as a question that needs a yes (D-58).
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
- With the internet unplugged, a watch item that is a plain condition is still checked, and an item that needs a model is skipped and not made up later.
- A check-in, a condition that needs a judgement and something a harness raised all count against the one daily cap. At the cap all three pause, the person is told, and a rule that needs no judgement still fires.
- Before an "always" for a destructive action is saved, Nova says what the standing rule will be allowed to do and waits for a yes.
- Something a harness raises that the judging finds not worth asking about produces no notice.
- A watch that drops is reopened with no person involved. One that cannot be reopened produces a notice to an owner.
- A sun-time rule on a day with no sunset at the home's location is skipped, and the person is told once.
- Every check above that needs a harness passes with a stand-in harness that is not Home Assistant.

## Not verified

- That a harness can hold one A2A task open for weeks. Checked in part on 19 Dec 2026 against the A2A 1.0 specification, read up to about two thirds of the page. It says the protocol is designed for tasks that may run very long, and it states no time limit. It also says a task may be expired or purged, with no period given, so the hub must expect to reopen a watch. After a dropped stream a client can open a new one, and nothing replays what was missed. A push is attempted at least once for each update, retries are optional, and the same update may arrive twice. No way was found for an agent to speak outside a task. The section on push security (13.2) was not read. None of this was tested with a real harness.
- Which way a watch is carried. The audit proposed that all traffic between the hub and a harness is started by the hub (MJ-3). That is not adopted. A2A push needs the harness to call the hub. If MJ-3 is adopted later, a watch can only be a stream that the hub holds.
- How the events a harness can report are carried on its card. Part of Q-10. The A2A specification lets a card declare extensions, each with its own parameters (section 4.4.4), which is one place the list could go.
- That the first harness in the reference deployment can report events. For the owner that is Home Assistant (Q-09). The design does not depend on it (HR-19).
- The cost of a check-in in practice. It depends on the model and on how often things change.
- What Jev costs. What it returns was checked on 19 Dec 2026 against two pages of the vendor's own docs and one reseller's API reference: a yes or no question returns one number, the probability of yes, and pick-one and score questions return a probability for each option plus a confidence value. The vendor's full API reference page was not read, and no price was found in the vendor's docs. One example call on the reseller's page cost about two thousandths of a cent. Whether Jev can only be used as a hosted service is not stated in what was read.
- That a local model in the Jev style runs fast enough, and judges well enough, on the hub machine.

## Sources

- [A2A specification, 1.0](https://a2a-protocol.org/latest/specification/). Streaming and Subscribe to Task, push notifications that belong to a task, and the design goal of long-running tasks. Only the first third of the page was read when this note was written. Read again later on 19 Dec 2026 up to about two thirds: sections 1.2, 3.1.6, 3.1.7, 3.3.2, 3.5, 4.1.3, 4.3 and 4.4.4.
- [TypeSafe docs: the yes or no question](https://docs.typesafe.ai/primitives/noul) and [TypeSafe docs: confidence](https://docs.typesafe.ai/confidence). The vendor's own docs for Jev. A yes or no answer is one probability with no confidence value. Suggested starting cutoffs of 0.7 and 0.3.
- [AI/ML API: Jev reference](https://docs.aimlapi.com/api-references/decision-models/typesafe/jev.md). A reseller's API reference. Question types, answer fields and one priced example call.
- [Vercel: Jev probabilities and thresholds](https://vercel.com/i/jev-probabilities-and-thresholds). The confidence value says how concentrated the probabilities are, not how likely the answer is to be right.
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
| 19 Dec 2026 | The remaining plumbing, typed as nine parts in one question | "Stop. I'll answer in a minute." Then, by voice: "Go through one at a time." | None |
| 19 Dec 2026 | Part 1. One store and one way of firing, runs as its maker, owners can cancel any rule (choices 2 to 4), by voice | "Yes." What a shared device may make was not read out and stays Proposed | D-74 |
| 19 Dec 2026 | Part 2. Text that comes with an event is content, never a command (choices 6 and 17), by voice | "Yes." The owner then asked whether this is a guardrail against prompt injection. He was told it limits what an injection can do and does not detect one, and that giving a harness only the access a task needs, still Proposed under D-58, would narrow the gap. He had seen a video suggesting n8n had solved injection with a sandbox. One search on the call found a filter in front of the agent, not a sandbox. Its docs were not read. No decision came of it | D-74 |
| 19 Dec 2026 | Part 3. The home's location for sun times, and a day with no sunset (choices 8 and 9), by voice | "Sure." | D-74 |
| 19 Dec 2026 | Part 4. Events come from harnesses (choices 10 and 11), by voice | The owner asked for it to be rephrased. The second wording: Nova cannot see a door or an inbox itself, so a harness notices and tells it. If that connection breaks, Nova reconnects on its own, and tells him if it cannot. "Yes." The card listing and how a watch is carried were in the first wording only | D-74 |
| 19 Dec 2026 | Part 5. Conditions in plain words (choice 13), by voice | "Yes." | D-74 |
| 19 Dec 2026 | Part 6. The watch list: private, a plain test needs no model and is said back, a low-priority notice unless urgent (choices 18, 25, 26 and 29, and step 2 of 28), by voice | "Yep." Turning an item into look-ups was not read out and stays Proposed | D-74 |
| 19 Dec 2026 | Part 6, the change: with no internet, only the items that need a model are skipped (choice 24), by voice | "Yep." | D-74 |
| 19 Dec 2026 | Part 7. The decision model is swappable (choice 31), by voice | "Yes. All the models should be able to be run like that. So I should be able to swap out models however I want, whenever I want. Local, cloud, different providers. That's what Nova needs." | D-74, D-75 |
| 19 Dec 2026 | Part 7, the addition: everything judged with nobody asking shares the one small daily cap (choice 22), by voice | "Yes." | D-74 |
| 19 Dec 2026 | Part 8. An action can be a goal in words (choice 33), by voice | "Yes.", after hearing that it is less predictable | D-74 |
| 19 Dec 2026 | Part 9, first half. Before an "always" on a risky action, Nova says what the standing rule may do (choice 35), by voice | "Yeah." | D-74 |
| 19 Dec 2026 | Part 9, second half. What a harness raises is judged first, and Nova stays quiet if it is not worth asking about (choice 36), by voice | "Yes.", after hearing that the judging can hold back something he would have wanted | D-74 |
