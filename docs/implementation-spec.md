# Nova implementation spec

Dec 18, 2026 · @Jeremy L Spofford

## Purpose and how to use this doc

This spec is the source of truth for building Nova. An implementing agent reads it to create tasks, track them, and check finished work against it. The shorter companion doc, Nova system design overview, is for human review.

- **IDs.** Hard rules are HR-nn, components C-nn, decisions D-nn, open questions Q-nn, milestones M-nn. Reference these IDs in tasks, commits and pull requests.
- **Order.** Build in the milestone order under Build order. Do not start a milestone while a question that blocks it is open.
- **Decided vs proposed.** Anything in the decision log was agreed with the owner. Anything marked Proposed is a recommendation only. Ask before relying on it.
- **Changes.** When the owner changes a decision, update this doc first, then the code.
- **Legacy.** The existing code in github.com/jeremyspofford/nova and earlier Nova notes are not a reference. This is a fresh design.
- **Scope.** Design for one household first (the reference deployment below), with no assumption in the core that other users have the same devices, models, hosting or harnesses. Nova must work with no harness at all (HR-19).

## Hard rules

No implementation may break these. A task that conflicts with one is wrong, even if it passes tests.

| ID | Rule |
| --- | --- |
| HR-01 | The hub routes, tracks, remembers and enforces. It never performs domain work itself. |
| HR-02 | The hub core knows nothing about specific hardware, models or harnesses. All are discovered by registration or set in config. |
| HR-03 | The hub process is stateless. All state lives in one database. |
| HR-04 | Every message carries a user ID and a device ID from day one, even with a single user. |
| HR-05 | Clients hold no logic. They send messages and stream replies. The one exception is the optional offline chat mode, which never makes routing or memory decisions. |
| HR-06 | Harnesses never call each other. A harness that needs another asks through the hub. |
| HR-07 | Every message the hub sends to a harness is self-contained: follow-ups and personal references are resolved before it leaves. |
| HR-08 | A harness owns facts about its own system. The hub owns facts about users and anything that spans harnesses. No harness keeps private memory about a user that the hub cannot see. |
| HR-09 | No secret passes through a language model’s context, logs or traces. |
| HR-10 | Cheap path first: routines, then similarity match, then a language model only on escalation. |
| HR-11 | The router never guesses on a close call. It escalates to a model or asks the user. |
| HR-12 | Destructive actions and permanent setup changes need confirmation from a user whose role allows them. The only way to run one without that confirmation is the auto-run setting (D-54). |
| HR-13 | A harness can touch only what its declared and approved permissions cover. The hub enforces this, not the harness. |
| HR-14 | The hub is never exposed to the open internet. Remote access goes through a private network layer. |
| HR-15 | The fast path (routines, similarity match, embeddings) works with no internet connection. |
| HR-16 | Harnesses are text only. Speech in and speech out are a hub layer. |
| HR-17 | A failing or hanging harness fails its own task only. Every harness call has a timeout. |
| HR-18 | The hub’s API is the product. Every client, web or native, uses the same endpoints. |
| HR-19 | Nova works on its own. No harness is required, and no feature may depend on one particular harness. Home Assistant is the reference deployment's first harness and nothing more. |

## Topology

Nova is hub and spoke. One hub, many spokes, and harnesses behind the hub.

| Node | Role | Reference deployment | Notes |
| --- | --- | --- | --- |
| Hub | Routes, tracks, remembers, enforces | Beelink mini PC, always on. No microphone or speaker; reached only through other devices | Stateless process over one database (HR-03). Nobody signs in on the hub itself (D-24) |
| Standby hub | Takes over when promoted | Dell XPS desktop | Optional. Needs a second machine |
| Client spoke, personal | Where a person talks to Nova | The owner's iPhone 14 Pro (progressive web app) and his Dell | Signed in as one user. Every message from it is that user (D-24) |
| Client spoke, shared | Wall dashboard or home speaker system anyone can use | None yet | Not signed in as a person. Acts as the general household user (D-26) |
| Worker spoke | A device that does jobs for Nova | None yet | Registers capabilities such as “has a GPU” or “can run a browser” |
| Harness | Owns one external system and does the work | Home Assistant harness first, coding harness second | Separate service, speaks A2A, local or remote |
| Providers | Swappable back ends | Cloud frontier model first | Models, embeddings, speech, storage, vault back end, private network |

- Clients and workers use the same registration handshake with different roles.
- The hub routes work to workers by capability, never by device name (HR-02).
- Reference private network is Tailscale. It is a swappable piece (HR-14).
- Client order: progressive web app first, then native iOS and Android (D-03).

## Hub components

Sixteen components make up the hub core. Each lists its job and the checks that prove it works.

### C-01 API gateway and sessions

- Job: one API for every client. Accepts messages, streams replies over one connection per client, authenticates the device and user.
- The hub holds each person's conversation, and every device signed in as that person shows the same conversation, live. Ask on one device and carry on from another. The hub's copy is the only one that counts, so a device that was offline catches up from the hub and nothing drifts (D-49).
- Done when: a message without a valid user ID and device ID is rejected; a reply streams token by token; the same endpoints serve the web app and any future native app.

### C-02 Router

- Job: decide where a message goes. Three exits: proxy to a harness, let Nova answer itself, or ask the user what they meant.
- Order: routines (C-08) first, then similarity match against saved examples, then escalation to the planner (C-04).
- Similarity match returns the top harness, a confidence score and the gap to the second match.
- Done when: a routine hit dispatches with zero model calls; a high-confidence match dispatches with zero language model calls; a low score or a small gap escalates and never guesses (HR-11); the first pass works with the internet unplugged (HR-15).
- A decision model such as Jev may sit behind the similarity match later (D-05), through the DecisionProvider interface (C-11). Jev is a hosted model that answers a typed question with a probability for each option. Nova does not train it, and it needs the internet, so it can never be the only first pass (HR-15). It is not required and is not part of any wire format. Corrected on 19 Dec 2026: this line used to describe Jev as a classifier that Nova rebuilds from examples.

### C-03 Capability registry

- Job: the durable record of every harness: its A2A card, skills, risk level per skill, declared permissions, credential mode, reply mode, status.
- On registration: store the card, then make one model call to generate about twenty positive example phrases and a few near misses, embed them, store them.
- On registration: replay every stored example through the router and report any that now route to a different harness. Show conflicts to the owner before the harness goes live.
- Done when: a newly registered harness is routable without a restart or retraining; a deliberately overlapping harness produces a conflict report.

### C-04 Planner

- Job: on escalation, a language model splits a message into separate tasks, each tagged with a target harness, or with the hub itself for conversation, or returns a clarifying question.
- Done when: “turn off the lights and remind me about the dentist” yields two tasks with two targets.

### C-05 Task tracker

- Job: one run per user message, one or more tasks per run. Dispatch tasks in parallel without waiting on each other, follow each to a final state, relay needs-input questions to the user and answers back.
- Done when: a slow task does not delay a fast one; open tasks survive a hub restart because they live in the database.
- Results are delivered as they land, quick ones first. Nova never waits for the slowest task before answering (D-38).
- The hub publishes every task and every state change as a live event, and a page in the app draws them as a visual log (D-39). Proposed layout: one card per request, tasks as boxes with lines for what waits on what, colour for status, and a tap on a box for its input, result, time and cost. Proposed: events are also recorded in the OpenTelemetry format, so an existing trace viewer can be pointed at them for deep debugging.
- A failed task never stops the other tasks of the same message. They carry on and report as they land (D-40).
- Every task goes on a queue with its own ID. Whatever picks it up must acknowledge it when it is done. With no acknowledgment in time, the task goes back on the queue (D-41).
- Retries wait longer each time, up to a maximum number of attempts. The owner's example: 5 seconds, then 10, then 20. After the last attempt the task is marked failed, the user is told and given the reason, and it shows as failed in the live task view (D-41). Automatic retries apply only where the harness can recognise a repeat (D-43). Proposed default: three retries, so four attempts in all.
- The queue lives in the hub's PostgreSQL database. There is no separate queue server, so the one start command holds and the queue moves with the database when the standby is promoted (D-41).
- The task ID goes out with every attempt, so a harness that already did the job can recognise the repeat and not do it twice. A harness states per skill on its card whether it can do that (D-42).
- A task may wait on another task, for example "find the file, then email it". Everything else runs in parallel. A task that was waiting on a failed task is cancelled, and the person is told why (D-47).
- A harness that cannot track task IDs or recognise a repeat gets one attempt per task, with no automatic retry. If the attempt fails, Nova reports it as failed. If it times out, Nova reports it as timed out, because the job may or may not have gone through (D-43).
- Proposed: before reporting a timeout, the hub asks the harness for that task's status through A2A, in case the job did finish.
- A user can cancel a running task, by voice or by tapping it in the live task view. The hub sends a cancel to the harness, marks the task cancelled and cancels anything that was waiting on it. Whatever the task already changed stays changed, and Nova tells the user what was done before it stopped (D-44).
- A task can be cancelled by the person who started it or by an owner (D-48).
- A task that needs the person's answer pauses while the other tasks keep running. Nova pings the person's phone with the question, and they can answer from any of their devices. If no answer comes within a day, the task is cancelled and the person is told. The day is a default the person can change, including to no limit (D-45, D-46).
- A finished result lands in the person's conversation, which every one of their devices shows at once (D-49). It does not belong to the device that asked.
- Proposed default, as a setting: if the result has not been seen on any of the person's devices within a minute, the hub pushes a notification to their phone. Seeing it on one device marks it seen on all.
- Proposed: a task started on a shared device reports back only on that device, because there is no person to notify.
- The hub sets no fixed limit on how many tasks run at once (D-50). Work that runs on remote servers does not need one. A limit exists only where a harness or a model provider declares one, or where an owner sets one in Settings. Tasks over a declared limit wait in the queue and show as waiting in the live task view. Cloud cost is guarded by the spend caps (D-17), not by a limit on tasks.
- Open: how tasks are limited when a local model does the work (Q-22).

### C-06 Policy engine

- Job: check every task against the sender’s role and the skill’s risk level before dispatch. Route over-level requests to an owner for approval. Require confirmation for destructive actions and setup changes, unless auto-run is on for that person (HR-12, D-54). Enforce harness permissions (HR-13).
- Done when: a guest device can run an act-level lights skill and is blocked from a setup change; a blocked request produces an approval prompt on the owner’s device.
- A request that did not come from the person, such as one a harness makes after reading an email, is flagged and needs the person's yes, even with auto-run on (D-58).
- A rule's firing is checked like any other task, against the role of the rule's owner, each time it fires (C-16). Something a harness raises on its own is never run on the harness's say. It becomes a question to a person (D-71).

### C-07 Memory

- Job: store facts per user plus a shared space. Resolve follow-ups and personal references so outgoing messages are self-contained (HR-07). Attach only the facts a task needs.
- Done when: “turn them off” after a lights command leaves the hub as a complete command; one user’s private fact is never attached to another user’s task.

### C-08 Routines

- Job: per-user saved triggers, each with an ordered list of tasks. Checked before any matching. The harness owns the scene; the hub owns the phrase.
- A routine is one kind of rule: the kind whose when is a phrase. The other kinds are a time (C-09), an event and a check-in (C-16). All of them share one store and one task-list shape (D-63, D-74).
- A task in the list is words, not a fixed function (D-70, D-74). It can be an exact step, such as "turn on the hall light", or a goal, such as "free up disk space, oldest backups first". It goes to the harness as it is, and the harness works out how each time. The hub holds no knowledge of backups, disks or any other job (HR-01).
- Consequence, as with D-53: a yes covers the words, not what they will match on the day. What counts as oldest is decided by the harness when the rule fires.
- Done when: “good night” fires its task list in parallel with no model call; adding a step for a second harness needs no code change.

### C-09 Scheduler and notifications

- Job: let the hub start a conversation: reminders, scheduled jobs, approval prompts, spend alerts, questions from paused jobs and late results. It has two halves. The scheduler decides when something starts. The notifier decides how it reaches a person.
- Design: [Scheduler and notifications design note](design/scheduler-and-notifications.md), approved by the owner (D-52 to D-62). The note holds the full detail and the done checks. Sun times are in the [triggers and check-ins design note](design/triggers-and-check-ins.md) (D-72, D-74).

Scheduler:

- Nova keeps its own reminders and schedules in the hub database. Calendar and to-do apps are harnesses, added later.
- Two kinds of schedule. A reminder: Nova says something to a person. A scheduled job: Nova does something. A scheduled job stores a task list in the same shape as a routine (C-08), worked out once when the schedule is made, so firing needs no model call (HR-10) and local harnesses still run with the internet down (HR-15).
- A time is one-off or repeating. A repeat keeps its local clock time through daylight saving changes. Each person has a home time zone.
- A time can also be a sun time: sunrise or sunset, with an offset, such as "at sunset" or "30 minutes before sunrise". The hub works it out from the date and the home's location. It needs no harness and no internet (D-63, D-72, HR-15, HR-19). Use a maintained library for the arithmetic. Do not write it by hand.
- The home's location is one hub-wide setting that an owner sets, as a town or a point on a map. Nova asks for it the first time anyone uses a sun time. It stays on the hub (D-74).
- On a day with no sunrise or no sunset at that location, which happens far north or south, that day's firing is skipped and the person is told once (D-74).
- Nova always says back the time it understood, and asks when a time could mean two things (HR-11). A bare "at 3" means the next 3 o'clock outside the person's quiet hours.
- The timer is the `rules` table, which was the `schedules` table before D-74. The hub claims each due row and puts the work on the task queue (D-41). Each firing is recorded once under its schedule and due time, so a restart, a retry or a promote cannot fire it twice. Only the serving hub fires. A due schedule starts within 5 seconds.
- A firing joins the message lifecycle at the policy check (step 7), as a run for the person who owns the schedule. It carries that person's user ID and the ID of a built-in device named scheduler (HR-04).
- A schedule belongs to the person who made it and runs as that person. Their role is checked when it is made and again each time it fires (C-06). If the role no longer allows the job, or the person is removed, the schedule pauses and an owner is told.
- A reminder that came due while the hub was down is still delivered when the hub is back, marked with the time it was due. A scheduled job that is more than 15 minutes late is skipped, and the person is told it was skipped. The 15 minutes is a setting, and a single schedule can have its own value (D-52, D-46). After an outage a repeating schedule fires once at most, and several late reminders arrive as one message.
- A change-setup or destructive scheduled job gets its yes when it is scheduled, from the person who schedules it. It then runs at its time without asking again (D-53, HR-12). That one yes covers every repeat of a repeating job. Changing what the job does needs a new yes. Nova tells the person each time a risky scheduled job has run.
- A shared device can schedule anything it is already allowed to do right now, and nothing else. Owners can see every scheduled job in the app and cancel it (D-56).
- A reminder made on a shared device is a household reminder. Who it reaches is a setting an owner changes: the shared devices only, the shared devices plus chosen people, or the shared devices plus every owner and member, which is the default (D-57, D-26).
- Anyone in the home can set a reminder for another person, from their own device or a shared one. It lands in that person's conversation, pushes to their devices, and says who or which device it came from (D-60).
- People manage schedules by chat or voice and on the Rules page in the app, which replaces the Schedules page from D-62 (D-73). To the router the scheduler is a built-in target with its own skills and example phrases. A reminder's text is private to its person.
- A reminder fires once and is finished. Snooze moves it to a new time.
- A scheduled job that looks something up delivers its answer. One that acts stays silent when it works and speaks when it fails.
- The scheduler also gives check-ins their beat. The triggers that are not a time, which are events and check-ins, are C-16 (D-63).

Notifier:

- Everything Nova starts on its own takes one path. It is written to the person's conversation first (D-49), then pushed to each of that person's devices that has notifications on. Seeing it on one device marks it seen on all.
- Four kinds of notice: Set for a time, Needs you, Alert, and For your information. They differ in when they push. The table is in the design note.
- A check-in that finds something tells the person as a For-your-information notice. If the person marked the watch item urgent, it pushes at once (D-74). A question Nova asks under ask-once is a Needs-you notice (C-16).
- Quiet hours are a setting each person controls, off until someone sets them. They set the hours, can turn quiet hours off, and can turn them off for specific things (D-55, D-46). The starting default: during quiet hours a reminder set for that time and a money or security alert still push, and everything else waits until quiet hours end. The owner agreed to this as a starting point and expects to adjust it after real use (D-59). The phone's own notification settings and Focus apply on top.
- A push shows the due time and the text. A per-person setting hides the text on the lock screen. A push never carries a secret (HR-09).
- Push is standard Web Push from the hub to the installed web app, through the phone maker's push service. The hub only makes outgoing connections, so HR-14 holds. The content is encrypted on the hub. Every push shows a notification, and push is never used to sync data silently. Use a maintained Web Push library.
- One push subscription per device, stored in the database and tied to the hub's permanent name (D-36). The push signing key lives in the secrets manager, and both hub machines hold the same key (D-37).
- No internet means no push. The message still shows in any open app, and the push follows from the task queue when the connection returns.
- Done when: the done checks in the design note pass.

### C-10 Voice layer

- Job: speech to text on the way in, text to speech on the way out, both through provider interfaces. Harnesses never see audio (HR-16).
- Done when: a spoken command takes the same path as a typed one after transcription, and every harness reply can be spoken in one voice.

### C-11 Provider layer

- Job: one interface per kind of back end (see Contracts). Each job in the system, such as planning or wording a reply, points at a provider in config.
- Every model Nova uses can be swapped per job: local or cloud, any provider, at any time, with no rebuild (D-09, D-75). That covers the decision model too, which has its own interface, DecisionProvider (D-74).
- Proposed, not asked: whether a swap is made in the app as a setting or in the config file, where it is today (M-00 design note).
- Done when: swapping the planner from one cloud provider to another is a config change only.

### C-12 Vault

- Job: store secrets encrypted, release them per task to the harness whose permissions cover them, prefer short-lived scoped tokens. Pluggable back end with a built-in default (D-18).
- Done when: no secret value appears in any model prompt, log line or trace (HR-09); revoking a secret in one place cuts off every harness that used it.
- Use a proven encryption library. Do not write cryptography by hand.

### C-13 Spend control

- Job: meter cloud model cost per call. Enforce a daily hub-wide cap and a smaller per-harness cap. On a cap, pause that harness and notify the owner (D-17).
- One more small daily cap sits inside the hub's cap. It covers everything Nova judges with nobody asking: check-ins, conditions that need a judgement, and whether something a harness raised is worth asking about (D-64, D-74). At that cap those three pause and the person is told. Rules that need no judgement keep firing.
- Done when: a simulated runaway loop is paused at the cap and the owner gets a notification.

### C-14 Audit log

- Job: append-only record of who asked, what ran, on which harness, and who approved.
- Done when: every dispatched task and every approval has an entry that names a user and a device.

### C-15 Replication and backup

- Job: encrypted backups to a user-chosen target; continuous database copy to a standby; manual promote. See Reliability.

### C-16 Rules, events and check-ins

- Job: let things happen without a message from the person. A rule is a when plus a what (D-63). There are four kinds of when: a phrase (C-08), a time (C-09), an event that a harness reports, and a check-in. This component owns what the four share, plus events, check-ins, the judging behind them, and asking once then remembering.
- Design: [Triggers and check-ins design note](design/triggers-and-check-ins.md), approved by the owner (D-63 to D-74). The note holds the full detail, the limits and the done checks.
- Nothing here needs a harness, or any one harness (HR-19, D-67). With none installed, phrases, reminders, clock times, sun times, push and quiet hours all work, and a check-in can look at what Nova itself holds, such as the person's schedules and conversation. An event needs some harness that reports it. An action on an outside system needs some harness that can do it, and with none Nova says so plainly (D-13).
- No code in the hub names a job, such as backups. Nova has no feature per job (D-70).

Rules in general:

- One store and one shape (D-74). A phrase, a reminder, a scheduled job and an event rule are rows in one `rules` table, each with a kind of trigger and a task list in the routine shape (C-08).
- One way of firing (D-74). Every kind joins the message lifecycle at the policy check (step 7), as a run for the rule's owner. It carries that person's user ID and the ID of a built-in device (HR-04). A phrase, a time or an event fires with no model call (HR-10, HR-15). The one exception is a condition that needs a judgement, below.
- Who may do what is the same as for schedules (D-74, D-56, D-62). A rule belongs to the person who made it and runs as them. Their role is checked when the rule is made and again each time it fires (C-06). If the role no longer allows it, or the person is removed, the rule pauses and an owner is told. Owners see every rule and can cancel it. The person who made a rule can change or cancel it.
- One Rules page in the app lists everything Nova does on its own: phrases, schedules, event rules, the person's watch list, and the rules Nova wrote from an "always" (D-73).
- A rule comes to exist in one of two ways (D-71, D-73). The person says one up front. Or something comes up, Nova asks once and remembers the answer. A third way, Nova suggesting a rule from a pattern it notices, is later work.
- A rule made up front is the person's own command, given when the rule is made. A change-setup or destructive action in it gets its yes at that moment, and the yes covers every firing. Nova tells the person each time a risky action has run (D-69, D-53).
- What arrives with an event, or is read during a check-in, is content and never a command (D-58, D-74). It can set a rule off. It cannot change what the rule does. An event's details, such as who an email is from, go to that rule's tasks as content and nowhere else.
- A rule that watches a person, such as "tell me when Sam gets home", can be made by owners and members. The person being watched can always see every rule that watches them (D-66).

Events:

- A harness reports events (D-74). Its card lists the events it can report, each with a name and a plain description, because the hub learns what exists by registration (HR-02). How the list is carried on the card is part of Q-10.
- Making an event rule: the person says it in plain words. One model call, when the rule is made, splits it into the when and the what. The harness that owns the event confirms what it will watch, or asks which one. Nova says the whole rule back before it goes live (D-73, HR-07, HR-11). Example: "When the Front Door sensor opens, between 10 PM and 6 AM: turn on the hall light and tell you."
- For each event that some rule uses, the hub keeps one standing watch open with the harness, and the harness reports each occurrence on it. If a watch drops, the hub reopens it by itself. If it cannot, it tells an owner, so a rule never stops working silently (D-74). How the watch is carried is a builder's detail, under Proposed below.
- A condition is said in plain words (D-74). The hub checks a simple one by itself, such as a time of day or a day of the week. Anything else, such as "only if nobody is home", becomes a look-up plus the judging ladder below.
- Flood guard (D-73). A rule fires at most once a minute by default, a setting per rule. A rule that fires more than 100 times in a day is paused and its owner is told.
- Loop guard (D-73). Work started by a rule carries the rule's ID. An event caused by a rule's own action does not fire that rule again, and a chain of rules stops three deep. The owner of the rules is told.
- Late events (D-68). When an event reaches the hub more than 15 minutes after it happened, the parts of the rule that tell a person still run, marked late. The parts that act are skipped, and the person is told they were skipped. It is the same setting as for late scheduled jobs (D-52).

Check-ins:

- Each person can keep a watch list: a short list in plain words, such as "tell me if anything from the school needs a reply". It is private to its person, and its look-ups run with that person's role (D-64, D-74).
- Off until used. No watch items, no check-ins. Nothing runs or costs until a person adds a first item (D-64).
- The beat is every 30 minutes and not during quiet hours, a setting per person (D-64). The scheduler provides it (C-09).
- On each beat the hub runs the look-ups the watch list needs. If nothing changed since the last beat, nothing else runs. If nothing needs the person, Nova stays silent. Silence is the default (D-64, HR-10).
- A check-in looks and tells (D-73). An action the person wrote into the item runs, for example "if the garage is open after 10 PM, close it". An action Nova thinks of is offered as a question and needs a yes, even with auto-run on (D-58).
- It tells the person as a For-your-information notice, or at once if the item is marked urgent (D-74, C-09).
- With no internet and no local model, only the items that need a model are skipped on that beat, and they are not made up later. An item that is a plain condition is still checked (D-74, HR-15). This changes the first proposal, which skipped the whole beat.

Judging:

- One ladder, cheapest first (D-73, D-74). It is the same shape as the router (HR-10).
  1. Nothing changed since the last look, so nothing runs.
  2. The thing to judge is a plain condition, such as "the garage is open after 10 PM". The hub compares and no model runs. It gives the same answer every time.
  3. A decision model answers one yes or no question: does this need the person now.
  4. Only when the decision model is not sure does a language model get asked (HR-11).
- When a watch item or a condition is added, one model call turns it into a plain condition wherever its wording allows. Nova says the condition back, so a mistake is caught at once (D-74).
- The ladder judges three things: a watch item on a beat, a condition on a rule that the hub cannot check by itself, and whether something a harness raised is worth asking the person about.
- The decision model is reached through the DecisionProvider interface (C-11, D-74). Hosted Jev is the first one (D-65). A local model in the same style is added with M-11, behind the same interface.
- For a yes or no question, a decision model returns one number: the probability that the answer is yes. Jev returns no separate confidence value for that kind of question, so the cutoff is set on the probability (checked against the vendor's own docs on 19 Dec 2026, see the design note). The answer is used only when the probability is at or above the cutoff for yes, or at or below the cutoff for no. Anything in between goes up to a language model. The cutoffs are a setting, and their values are open (D-73). They are tuned the same way as the router's cutoff (Q-08), and they belong to one provider: swapping the decision model means tuning them again.
- All of this judging spends money with nobody asking, so it shares one small daily cap (C-13, D-64, D-74).

Ask once, then remember:

- Nobody has to set anything up (D-70, D-71). With no rule behind it, a harness can raise something that needs attention, such as "the disk is nearly full", along with what it could do about it. The idea for what to do comes from the harness, which knows its own system, and not from the hub (HR-01).
- The hub first passes it through the judging ladder to decide whether it is worth asking the person about now. If it is not, Nova stays quiet (D-74). The trade, which the owner accepted: the judging can be wrong and hold back something the person would have wanted.
- Otherwise Nova asks the person once, with three answers: yes, yes and always do this, or no (D-71). The first time always needs a yes, even with auto-run on (D-58).
- "Always" writes a standing rule that Nova made for the person. It shows on the Rules page and can be removed. From then on Nova handles it without asking and says what it did (D-71).
- Before an "always" is saved for a change-setup or destructive action, Nova says what the standing rule will be allowed to do, and the person confirms (D-74). Example: "From now on, when the disk is low, I will delete the oldest backups without asking. OK?"
- "No, and stop asking about this" is remembered too, so the same thing is not raised again (D-73).

Limits:

- Something has to see the door. With no harness that reports an event, there is no event. Nova does not talk to devices itself (HR-01).
- A check-in is not instant, and it is a judgement by a model. It can miss something or ping for nothing.
- The loop guard needs the harness to say what caused an event. Where a harness cannot, the hub cannot tell that a rule set off its own event, and the flood guard is the backstop.
- A look-up costs the hub no model call. A harness may still use its own model to answer one, and the hub cannot measure that spend yet (audit B-2).
- An event that happens while its watch is down can be lost. The late path (D-68) only helps when the harness keeps the event and sends it later.
- The hub cannot see inside a harness (D-58). A rule limits what a poisoned email can set off. It does not detect one.

Proposed, not yet agreed. These are builder's details under the approved choices. They were not put to the owner:

1. How a watch is carried. A watch is a long-running A2A task. Updates arrive by A2A push to a signed hub endpoint where the harness can reach the hub (D-35), and otherwise over a stream that the hub holds and reopens. Opening a watch has a timeout like any other call (HR-17). An open watch is not a call in flight, so it has no timeout, and the hub checks that it is alive by asking for the task's status. A2A has no way for an agent to speak outside a task, so each harness that can raise things on its own gets one standing watch for that, opened when the harness is approved.
2. Never twice. Each firing is recorded once under the rule plus the event's ID, as a schedule's firing is recorded under its due time. A2A push may deliver the same update more than once.
3. What a harness raises carries a short name that the harness reuses for the same kind of thing. An "always" and a "stop asking" then match the next one by harness and name, with no model.
4. "No, and stop asking" is saved as a rule whose what is to stay quiet, so it shows on the Rules page and can be removed.
5. Who is asked when a harness raises something: the person it belongs to, if the harness names one, such as the owner of a mailbox. Otherwise the owners.
6. What the judging holds back is kept on record, where the person can look it up.
7. A rule's own "tell me" pushes at once, in quiet hours too, like a Set-for-a-time notice, because the person asked for it. Otherwise "when the front door opens between 10 PM and 6 AM, tell me" would wait until morning under the quiet-hours default (D-59).
8. A watch list belongs to a person, so a shared device cannot add to one. A shared device can make an event rule for anything it may already do, as it can a schedule (D-56).
9. If the first person to use a sun time is not an owner, Nova says an owner has to set the home's location, and asks an owner. The hub carries its own list of towns, so setting it needs no internet.
10. When a watch item is added, it is turned once into the look-ups it needs. A look-up is a read-level skill on a harness, called with inputs fixed at that moment, so fetching needs no model on the hub.
11. What a harness raises is under the same flood guard as a rule, per harness and name.
12. The starting cutoffs for a yes or no question are the vendor's own suggestion for Jev: yes at 0.7 or above, no at 0.3 or below.

- Done when: the done checks in the design note pass. Every check that needs a harness passes with a stand-in harness that is not Home Assistant (HR-19).

## Contracts

The hub speaks A2A to every harness and reaches every back end through a provider interface.

### Hub to harness: A2A

- Standard: Agent2Agent, stable 1.0 released March 2026. [A2A specification](https://a2a-protocol.org/latest/specification/). Use an official SDK. Do not hand-roll the protocol.
- The hub is an A2A client. Each harness is an A2A agent that publishes an agent card listing its skills.
- Work is sent as a task. The hub tracks the A2A task states working, input-required, completed, failed and canceled. The hub adds its own state for a task that timed out (D-43).
- An input-required task carries a question. The hub relays it to the user and returns the answer on the same task.
- An event reaches the hub as an update on a standing watch that the hub opened with the harness (C-16, D-74). A2A 1.0 has no way for an agent to speak outside a task, so anything a harness reports or raises rides on one. The carrying detail is Proposed under C-16.
- The wire format is A2A, not the format of any classifier. Jev is one possible router implementation inside the hub and never appears on the wire.
- MCP is a different layer. A harness may use MCP internally to reach its tools. The hub does not speak MCP to harnesses.
- Each harness gets its own key when the owner approves its install. Calls between the hub and the harness are signed in both directions. The key is tied to the harness's declared permissions, and revoking it cuts the harness off (D-35).

### Nova metadata on a harness (Proposed)

A2A does not define these. Nova needs them per harness, carried as card extensions or collected at install. The exact carrier is open (Q-10).

| Field | Values | Used by |
| --- | --- | --- |
| Risk level per skill | read, act, change-setup, destructive | Policy (C-06) |
| Declared permissions | Systems and addresses the harness may touch | Policy, install approval |
| Credential mode | hub-vault or self-held | Vault (C-12), install screen |
| Reply mode | pass-through or always-polish | Reply handling |
| Spend cap | Daily limit | Spend control (C-13) |
| Recognises a repeated task, per skill | yes or no | Task queue retries (D-42) |
| Events it can report | A name and a plain description for each | Event rules (C-16, D-74) |

### Reply handling

- A harness reply has a status, an optional short message for the human, and optional raw data.
- Default is pass-through: the hub sends the harness message to the client unchanged (D-06).
- If the message is missing or unreadable, a small model writes one sentence from the status and data.
- Reply mode is set per harness, so a trusted harness passes through and an unproven one is always polished.
- The hub rewrites in its own words only when it combines answers from more than one harness.

### Provider interfaces

| Interface | Purpose | First implementation | Later |
| --- | --- | --- | --- |
| ModelProvider | Planning, reply polish, example generation | Claude through the Anthropic API (D-22) | Other clouds, Ollama, local fallback |
| DecisionProvider | A typed question with a fixed set of answers: yes or no, pick one, or a score. Returns a probability for each answer. Used for the judging in C-16, and perhaps the router later (Q-03) | Hosted Jev (D-65) | A local model in the same style, with M-11 |
| EmbeddingProvider | Similarity match | A local model on the hub (HR-15) | Cloud options |
| SpeechToText | Voice in | Open | Local Whisper, cloud |
| TextToSpeech | Voice out | Open | Local, cloud |
| StorageTarget | Backups | Local folder and S3-compatible bucket | NAS, second machine |
| VaultBackend | Secret storage | Built-in encrypted vault | 1Password through service account and SDK, Bitwarden |
| NetworkLayer | Private reachability | Tailscale | Others |

Each job in the hub names its provider in config, so different jobs can use different models. Any of them can be swapped at any time, local or cloud (D-75).

DecisionProvider was added on 19 Dec 2026 (D-74), after the M-00 design was approved with seven interfaces. It is defined and first implemented in M-13, not in M-00.

## Message lifecycle

Every message, typed or spoken, takes these twelve steps in order.

1. **Receive.** The client sends text or audio with a user ID and device ID over its streaming connection (C-01).
2. **Transcribe.** Audio goes through SpeechToText. From here on, spoken and typed messages are identical.
3. **Resolve context.** The hub rewrites follow-ups and personal references into a self-contained message using the conversation and memory (C-07, HR-07). Method is open (Q-07).
4. **Routine check.** If the message matches one of this user’s routine triggers, load its task list and go to step 7 (C-08).
5. **Similarity match.** Compare the message with stored examples. A high score with a clear gap to the second match becomes a single task for that harness (C-02).
6. **Escalate.** Otherwise the planner model splits the message into tasks, each with a target, or returns a clarifying question (C-04).
7. **Policy check.** Each task is checked against the sender’s role and the skill’s risk level. Over-level tasks wait for owner approval. Destructive actions and setup changes wait for confirmation, unless auto-run is on (C-06, D-54).
8. **Spend check.** Tasks that need cloud model calls are checked against the caps (C-13).
9. **Dispatch.** Tasks go out in parallel over A2A. Each carries only the memory facts and secrets it needs (C-05, C-12).
10. **Track.** The task tracker follows each task. A needs-input question is relayed to the user and the answer returned.
11. **Deliver.** Each result reaches the client as it lands (D-38), passed through or polished. If the request was spoken, the reply goes through TextToSpeech.
12. **Record.** Write the audit entry. Save any escalated or user-corrected message as a new routing example for the correct harness, so the router improves.

A run can also start with no message. A schedule that comes due, an event that a rule uses, and an action written into a watch item all join at step 7, as a run for the rule's owner, with that person's user ID and the ID of a built-in device (HR-04). Nothing after step 7 is special, and the run shows in the live task view like any other (C-09, C-16).

No match at step 5 or 6 takes the no-match path: say so plainly, look for a published harness, then offer to build one (D-13). Never send the message to the nearest harness as a guess.

## Data model

One database holds all hub state (HR-03). These are the logical tables. Names and columns are a starting point. The engine is PostgreSQL with the pgvector extension (D-21).

| Table | Holds | Key fields |
| --- | --- | --- |
| users | People who can talk to Nova | id, name, role |
| devices | Registered clients and workers | id, kind (personal, shared, worker), user (required; a shared device points at the general household user), capabilities, device credential, revoked at |
| conversations, messages | Chat history per user, shared by all of that user's devices (D-49) | user, device it came from, text, timestamps, seen at, kind of notice, pushed at |
| memory\_items | Facts | owner (a user or the shared space), text, source |
| harnesses | Registered harnesses | A2A card, status, declared permissions, credential mode, reply mode, spend cap, key, revoked at, events it can report |
| skills | Skills per harness | harness, name, description, risk level, recognises a repeat |
| routing\_examples | Phrases for similarity match | text, embedding, harness, positive or negative, origin (generated, escalated, corrected) |
| rules | Everything Nova does on a trigger: routine phrases, reminders, scheduled jobs and event rules (C-08, C-09, C-16). Replaces the `routines` and `schedules` tables (D-74) | owner (a person or the household user), made by (user and device), how it came to exist (said up front, or written from an "always" or a "stop asking"), kind of trigger (phrase, time, event, check-in), kind (reminder or job), text, task list, the phrase, due time or repeat rule with local time and zone, or a sun time with its offset, next due, event subscription, conditions, the person it watches, shortest gap, fired today, late limit, what it reports, status |
| rule\_firings | One row per firing, so nothing fires twice. Replaces `schedule_firings` | rule, due at, the event that set it off (its ID, when it happened, when it arrived), fired at, outcome, run. Unique on rule plus due at, or on rule plus event |
| event\_subscriptions | One standing watch per event that some rule uses (C-16) | harness, event name, what is watched, A2A task ID, status, last heard |
| watch\_items | Each person's watch list (C-16) | person, text, urgent, look-ups, its plain condition if it has one, the rule that holds an action written into it, last result, last told, status |
| runs | One per user message | user, device, message, status |
| tasks | One per job in a run. This table is also the task queue (D-41) | run, target, A2A task ID, state, attempts, next attempt at, acknowledged at, last error, stored result, timestamps |
| approvals | Pending and past approvals | task, requester, approver, outcome |
| push\_subscriptions | Where to push for each device | device, address at the push service, keys, created, last success, ended at |
| secrets | Encrypted secrets | name, scope (which harnesses), ciphertext |
| spend\_ledger | Model cost per call | harness or hub job, provider, cost, timestamp |
| audit\_log | Append-only record | user, device, action, harness, approver, timestamp |
| hub\_nodes | Hub instances | address, role (primary or standby), last seen |
| passkeys | Sign-in credentials per user | user, public key, created, last used |
| join\_requests | Pending requests to join | code, expiry, device name, kind asked for, approved by |
| recovery\_codes | One-time codes for a locked-out owner | user, hashed code, used at |
| settings | Preferences, each with a default (D-46) | scope (hub, person or harness), key, value |

PostgreSQL with pgvector was chosen because one engine then covers relational data, vector search for routing examples, and streaming replication to the standby (D-21).

## Identity, roles and approvals

Nova is multi-user from the first build (D-14). Memory, routines, approvals and audit entries all key off the user ID.

### Roles

| Role | Home example | Office label |
| --- | --- | --- |
| owner | The account owner | admin |
| member | Spouse | staff |
| restricted | Child | contractor |
| guest | Visitor | visitor |

### Risk levels on skills

| Level | Meaning | Example |
| --- | --- | --- |
| read | Looks something up | “What’s the temperature?” |
| act | Changes current state | “Turn on the lights.” |
| change-setup | Changes configuration permanently | “Put the Christmas lights in one group.” |
| destructive | Cannot be undone | “Delete that branch.” |

### Rules

- Policy maps each role to the highest risk level it may use, per harness or per skill. The default mapping is open (Q-04).
- A request above the sender’s level creates an approval request on an owner’s personal device. It does not silently fail.
- change-setup and destructive tasks show what they are about to do and wait for a yes, even for the owner (HR-12). The one way around that yes is auto-run (D-54).
- Auto-run is a setting that lets change-setup and destructive tasks run with no yes (D-54). It is off by default. Only an owner can turn it on, and only for themselves. It never applies on a shared device. Proposed, not yet agreed: it can be limited to chosen harnesses, and every task it lets through is marked in the audit log as run without a yes.
- Only a message that comes in through a device a person is signed in on counts as a command (D-58). Text that a harness reads or returns, such as an email or a web page, is content and never a command. A yes, and auto-run, cover only what the person asked for themselves. When a harness wants to do something the person never asked for, that request did not come from the person: the hub flags it and it needs the person's yes, even with auto-run on. Proposed, not yet agreed: a harness gets only the access the task's risk level needs, for example a read-only token for a read task (C-12), and this rule is also listed as a hard rule. Limit: the hub cannot see inside a harness. It can flag what a harness asks the hub for, and it can narrow what the harness is able to reach. It cannot detect a harness that misuses access it already holds for the task.
- A rule made up front is the person's own command, given when the rule is made (D-63, D-69). What arrives with an event, or is read during a check-in, is content. It can set the rule off and can never change what the rule does (D-74). Something a harness raises on its own needs one yes before the first time, and an "always" makes it the person's own standing rule (D-71).
- Asking for a fresh device unlock, such as Face ID, on top of that yes is an optional setting, not a requirement (D-27). Proposed: off by default, and an owner can turn it on for every user.
- A personal device is signed in as one user. Every message from it is that user, typed or spoken (D-24). Sign-in and enrolment are described below.
- A device counts as shared when it is always on and anyone nearby can use it, whoever owns it. A shared device, such as a wall dashboard, a home speaker system or a voice satellite, is not signed in as a person. It acts as a general household user limited to everyday shared actions (D-26). The owner's examples: add an item to a grocery list, turn on lights in the home, add a reminder or an event to a shared calendar. It holds the guest role, because whoever speaks to a shared device is an unknown user (D-33). Its exact allowed list is part of Q-04.
- Sensitive actions must come from a personal device or be approved on one.
- Nova does not identify or authenticate people by voice (D-25). A voice can be recorded or cloned, so who is speaking is decided only by which device is signed in.
- Each user has private memory. One shared space holds household or company facts. Private facts never attach to another user’s task.
- The audit log records who asked, what ran and who approved. It is required for business use.

### Sign-in and enrolment

Decided on 19 Dec 2026 (D-28 to D-34). Nova has no passwords.

**Claiming the hub (D-29)**

1. At install the hub prints a one-time code on the hub machine.
2. The first device to enter that code becomes the owner's first personal device. The code then stops working.

**Signing in (D-28)**

- A person signs in with a passkey. On a phone that is the device's own unlock, such as Face ID.
- A signed-in device stays signed in until it is revoked. There is no expiry and no periodic re-login (D-34).
- The hub works out the user and the device from the signed-in session. It never trusts a user ID or a device ID sent in a request.

**Adding a device (D-30)**

1. The new device opens Nova and shows a short code, with a QR code of the same value.
2. On a device that is already signed in, the person scans the QR code or types the code.
3. That device shows what is joining and as whom, for example "Dell wants to join as Sam. Allow?", and the person allows or refuses.
4. The new device is signed in.

This is the only join flow. The new device always shows the code and a signed-in device always approves. It covers a phone, a computer with no camera, and a headless machine that prints the code in a terminal.

**Who can add what (D-31)**

| Adding | Who approves | Result |
| --- | --- | --- |
| A new person | An owner, who names the person and picks the role | A new user. The joining device is that person's first personal device |
| Another device for yourself | You, on any of your signed-in devices. No owner approval is needed, and the owner gets a notice | A personal device signed in as you |
| A shared device | An owner | A shared device that acts as the general household user (D-26) |

- Roles belong to people. A device only has a kind: personal or shared.
- The person's role sets the most a request may do. The device kind can lower that and never raise it. An owner speaking to a shared dashboard gets the household user's access.

**Losing a device and getting locked out (D-32)**

- Every device is its own record. Any of that user's other devices, or an owner, can revoke it. Nothing else has to change.
- An owner who loses every device uses a recovery code issued at setup.
- As a last resort, a reset command run on the hub machine itself restores owner access. Whoever controls the box controls Nova.

**Guests (D-33)**

- Visitors do not join the hub with their own devices. There is no guest pass.
- A visitor uses the shared devices already in the home, such as a dashboard, a speaker or a voice satellite. Whoever speaks to a shared device is an unknown user and gets guest-level access.
- Someone who needs Nova on their own device is added by an owner as a person, with a role the owner picks.

**How it is built (Proposed)**

- A passkey proves the person. On Apple devices a passkey syncs to the person's other Apple devices through iCloud Keychain, so it cannot stand for one device. Source: [Apple, About the security of passkeys](https://support.apple.com/en-ge/102195).
- Approving a join therefore also issues a credential that lives only on that device. Revoking a device cancels that credential, which is what makes D-32 true.
- A shared device holds only a device credential. Nobody signs in on it.
- Join codes are short lived. Proposed: eight characters, valid for ten minutes, single use.
- A passkey is tied to the address Nova is opened at. If that address changes, every passkey stops working, which is why the hub has one permanent name (D-36).
- An installed web app on an iPhone keeps its own storage, apart from Safari, so sign-in has to happen inside the installed app.

**Not verified**

- Passkey sign-in inside an installed web app on the owner's iPhone. Problems with passkeys on pages opened from a Home Screen icon have been reported ([Apple developer forum thread](https://developer.apple.com/forums/thread/815784)). M-01 starts by proving it on the real phone. Proposed fallback if it fails: a key held by the web app itself, behind the phone's own lock.

### Hub address

Decided (D-36): the hub is reached at one permanent name, a subdomain of a domain the owner controls. The name is configuration and is not written in this repo.

How it is wired, approved by the owner (D-37):

- The name is in public DNS and points at the hub's address on the private network. Anyone can look the name up. Only devices on the private network can reach it, so HR-14 holds. The owner accepts that the name itself is publicly visible.
- The certificate is issued and renewed by proving control of the domain through DNS, so the hub never has to be reachable from the internet. That needs an API token for the DNS host, kept in the secrets manager, and an internet connection at renewal.
- With a standby, the name lists the addresses of both machines and only the active hub answers. Promoting the standby then changes nothing in DNS and works with the internet down. Both machines need the certificate and its key.
- Reference deployment: the private address is the hub's Tailscale address, the DNS host is Cloudflare, its API token is kept in 1Password, and the two machines are the Beelink and the Dell.

Proposed:

- A user with no domain falls back to the private network's own name for the hub. That name belongs to one machine, so it supports a single hub and no standby.

Not verified:

- That the installed web app on an iPhone moves to the second address quickly when the first refuses the connection. M-09 tests it before the standby is relied on.

## Reliability

Backup works with one machine and is for everyone. Standby needs a second machine and is optional. The bar is the AWS Well-Architected pillars: reliability, security, performance, cost, operations, sustainability (D-20).

### Failure behavior

| Failure | Required behavior |
| --- | --- |
| Internet down | Routines, similarity match and local harnesses keep working (HR-15). Requests that need a cloud model fail cleanly with a plain message. Nothing hangs. |
| Internet down, hub can run a local model | The hub uses a local fallback model for planning and replies. Offered at setup only if a hardware check passes (D-19). |
| Client cannot reach hub | The client shows offline, queues requests that need the hub, and sends the queue on reconnect. |
| Harness crash or hang | That task fails at its timeout. Other tasks and the hub continue (HR-17). |
| Hub disk lost, single machine | Install Nova on a new machine and restore from backup. |
| Hub machine lost, standby present | An owner promotes the standby from a personal device. |

### Backup

- The user picks a StorageTarget at setup: a local folder, a NAS, an S3-compatible bucket or a second machine (D-16).
- Data is encrypted on the hub before it leaves, so a remote target never holds readable data.
- A target on the same disk as the hub is allowed, with a warning at setup that a dead disk takes both.
- Restore must be tested: a backup is only done when a restore onto a clean machine has passed.
- Reference deployment: S3 for backup.

### Standby and promote

- The database copies continuously to the standby. The standby runs a hub process that is ready but not serving.
- Clients and harnesses hold an ordered list of hub addresses and try the next one when the first does not answer.
- Promotion is manual: one action by an owner from a personal device (D-15).
- Fencing: when the old primary comes back, it must rejoin as the standby and never as a second primary. Two primaries writing at once would split memory.
- Automatic failover is out of scope until a third node exists as a tie-breaker. A two-node automatic design is not acceptable.
- Reference deployment: the Dell XPS desktop as standby.

### On-device model on the phone (later, optional)

- Native apps may offer a small on-device model when the device can run it and the user opts in.
- It is an offline chat mode only. It cannot reach harnesses or memory and is labeled as offline in the client.
- It never makes routing or memory decisions (HR-05).

## Cost controls and secrets

Both are enforced in the hub, never left to a harness.

### Spend caps (D-17)

- Meter every cloud model call with its cost, provider and the harness or hub job that caused it.
- Two limits: a daily cap for the whole hub and a smaller daily cap per harness. Both are configurable.
- At a per-harness cap, pause that harness and notify the owner. At the hub cap, pause all cloud model use. The local fast path keeps working.
- An owner can raise a cap or resume a harness from a personal device.

### Secrets (D-18)

- All secrets the hub hands out live in the vault (C-12). The vault is an interface with a built-in encrypted default.
- External managers are back ends behind the same interface. Connect them through their SDK or service account in hub code. Never fetch a secret through an MCP tool call, because the value would land in model context (HR-09).
- A harness receives only secrets within its approved permissions, at task time.
- Prefer short-lived, scoped tokens over the real key wherever the target system supports them.
- A remote harness hosted by a third party holds its own credentials. It must declare credential mode self-held, and the install screen must show that.
- Scrub secrets from logs, traces, error messages and audit entries.
- Key recovery for the built-in vault is open (Q-11).

## Settings

Behaviour that is a matter of preference is a setting, not a constant in code (D-46). Every setting has a default that works without anyone touching it.

- Settings are hub state. They live in the database and are changed in the app, not in a file (HR-03). The config file from M-00 holds deployment wiring only, such as the database address and which provider serves each job.
- A setting never switches off a hard rule. HR-12 names its own exception: the auto-run setting removes the yes it requires (D-54). No other setting can.
- Proposed: a person changes the settings that only affect them. An owner changes hub-wide settings and can limit what others may choose.

| Setting | Default | Scope (Proposed) | From |
| --- | --- | --- | --- |
| Wait before an unseen result is pushed to the phone | Proposed: 1 minute | Per person | D-49 |
| How long a task waits for the person's answer | 1 day. Can be set to no limit | Per person | D-45, D-46 |
| Retry waits | 5, 10, then 20 seconds | Hub-wide | D-41 |
| Retry limit | Proposed: 3 retries | Hub-wide and per harness | D-41 |
| Time limit for a task | Open | Hub-wide and per harness | HR-17 |
| Limit on tasks running at once | None. A harness or a model provider may declare one, and an owner may set one | Hub-wide, and per harness | D-50 |
| Fresh device unlock before risky actions | Proposed: off | Per person, and an owner can require it | D-27 |
| Reply mode | Pass-through | Per harness | D-06 |
| Daily spend caps | Open | Hub-wide and per harness, owner only | D-17 |
| How late a scheduled job may still run, or an event may still act | 15 minutes | Per person, and per schedule or rule | D-52, D-68 |
| Auto-run: risky actions run with no yes | Off | An owner, for themselves. Proposed: also per harness | D-54 |
| Who a household reminder reaches | The shared devices plus every owner and member | Hub-wide, changed by an owner | D-57, D-62 |
| Quiet hours: the hours, on or off, and which things they hold back | Off until set. When on, a reminder and a money or security alert still push and the rest waits, as a starting point | Per person | D-55, D-59, D-62 |
| Home time zone | The hub's time zone | Per person | D-62 |
| Hide the text of a push on the lock screen | Off | Per person | D-62 |
| How long the push service keeps an undelivered push | 24 hours | Hub-wide | D-62 |
| Home location, for sun times | None. Asked for on first use | Hub-wide, owner only | D-74 |
| Shortest gap between firings of a rule | 1 minute | Per rule | D-73 |
| Most firings of a rule in a day | 100, a builder's default | Hub-wide, and per rule | D-73 |
| How deep a chain of rules may go | 3, a builder's default | Hub-wide | D-73 |
| How often check-ins run | Every 30 minutes, not in quiet hours | Per person | D-64 |
| Daily spend cap for what Nova judges with nobody asking | Open, with the daily spend caps | Hub-wide and per person, owner only | D-64, D-74 |
| How sure a decision model must be before its answer is used | Open, tuned with Q-08. Proposed start for Jev: yes at 0.7 or above, no at 0.3 or below | Hub-wide, and per job | D-73 |

New numbers that appear in later design work join this table instead of being fixed in code.

## Build order

Fourteen milestones, each ending in something the owner can try. They are listed in build order. A milestone's number is its name, not its position: M-12 and M-13 were added on 19 Dec 2026. M-00 is approved and is built first (D-23). Three positions are decided: M-12 comes straight after M-01 and M-07 comes after M-04 (D-61), and M-13 comes straight after M-06 (D-72). The rest of the order is Proposed. Confirm it with the owner before creating tasks for those milestones.

### M-00 Foundations

Design: [M-00 design note](design/m-00-foundations.md), approved by the owner (D-23).

- [ ] Repo layout, config system, database with migrations
- [ ] Provider interfaces from Contracts, with one ModelProvider implemented
- [ ] Users and devices tables; every request carries both IDs (HR-04)

Done when: the hub starts with one command and passes a health check.

### M-01 Chat path

- [ ] First, prove passkey sign-in inside the installed web app on the owner's iPhone
- [ ] Sign-in and enrolment: claim the hub, passkeys, join by code, revoke a device, recovery codes and the reset command (D-28 to D-32)
- [ ] C-01 API with a streaming connection
- [ ] One conversation per person, shown the same on all of their devices, live (D-49)
- [ ] Progressive web app client, installable to the home screen (D-03)
- [ ] Private network access through Tailscale (HR-14)
- [ ] Permanent hub name and its certificate (D-36, D-37)

Done when: a message typed on the phone gets a streamed answer from the hub, a second device joins by code, the same conversation shows on both devices without a refresh, and a revoked device is refused.

### M-12 Notifications and push

Split out of M-07 and built straight after M-01 (D-61). Design: [Scheduler and notifications design note](design/scheduler-and-notifications.md).

- [ ] C-09 notifier: deliver what Nova starts on its own to the person, with push to the phone
- [ ] Web push to the installed web app, tested on the owner's iPhone
- [ ] Quiet hours as a per-person setting, with the starting default (D-55, D-59)

Done when: a message the hub starts on its own reaches the phone as a push with the app closed, and a held notice waits until quiet hours end.

### M-02 First harness (blocked by Q-09)

- [ ] A2A client in the hub
- [ ] C-03 registry: store the card, generate and embed examples
- [ ] C-02 similarity match with a local EmbeddingProvider
- [ ] Home Assistant harness registered; pass-through replies. It is the first harness in the reference deployment only, and nothing in the hub may depend on that choice (HR-19)

Done when: “turn on the living room lights” works with zero language model calls.

### M-03 Escalation and parallel tasks (blocked by Q-08)

- [ ] Confidence score and gap check; escalate or ask (HR-11)
- [ ] C-04 planner
- [ ] C-05 task tracker with parallel dispatch and needs-input relay
- [ ] Results delivered as they land (D-38)
- [ ] Live task view page in the app (D-39)
- [ ] Task queue in PostgreSQL: IDs, acknowledgments, retries with growing waits, maximum attempts, failed list (D-40 to D-43)
- [ ] Cancel a running task by voice or from the task view (D-44)
- [ ] A task that needs an answer: pause it, ping the person's phone, cancel after the wait (D-45)
- [ ] Settings store and a settings page, starting with the task tracker settings (D-46)

Done when: a two-job message produces two tasks that finish independently.

### M-04 Memory and routines (blocked by Q-07)

- [ ] C-07 memory store, private and shared
- [ ] Context resolution for follow-ups and personal words (HR-07)
- [ ] C-08 routines store and matcher. A routine is stored as the phrase kind of rule in the `rules` table, so the later kinds need no rename (D-74)

Done when: “good night” runs its routine, and “turn them off” resolves correctly.

### M-07 Scheduler

Built after M-04, because a scheduled job reuses the routine task list (D-61). Delivery comes from M-12. It covers clock times and sun times (D-72). Events and check-ins arrive in M-13, and the build must leave room for them.

- [ ] C-09 scheduler: reminders and scheduled jobs
- [ ] Sun times: sunrise and sunset worked out on the hub from the home's location, with the home location setting and the day with no sunset (D-63, D-72, D-74)
- [ ] Late schedules, the yes for risky jobs, schedules from a shared device, household reminders and reminders for someone else (D-52, D-53, D-56, D-57, D-60)

Done when: “remind me at 3” produces a push notification at 3, and a schedule set for sunset fires within a minute of the computed sunset with the internet unplugged.

### M-05 Policy (blocked by Q-04, Q-13)

- [ ] Roles, risk levels on skills, C-06 checks
- [ ] Approval requests to an owner device; confirmations for setup changes and destructive actions; the auto-run setting (D-54); flagging requests that did not come from the person (D-58)
- [ ] Shared devices acting as the general household user at guest level (D-26, D-33)
- [ ] C-14 audit log

Done when: a shared device can flip a light and cannot create a group.

### M-06 Safety rails (blocked by Q-10, Q-11)

- [ ] C-12 vault, built-in back end
- [ ] Declared permissions enforced by the hub; install approval screen; a key per harness with calls signed both ways (D-35)
- [ ] C-13 spend caps with pause and notify
- [ ] Registration replay that reports routing conflicts

Done when: a looping harness is paused at its cap, and no secret appears in any log.

### M-13 Events, check-ins and ask-once (blocked by Q-10)

Built straight after M-06. This part acts on its own and spends money, so the approval rules (M-05) and the spend caps (M-06) come first (D-72). Design: [Triggers and check-ins design note](design/triggers-and-check-ins.md), approved (D-63 to D-74). The component is C-16. Q-10 blocks it because the events a harness can report are carried on its card. Do not rely on a detail listed as Proposed under C-16 before the owner has approved it.

- [ ] First, read the vendor's own API reference for Jev and confirm what it costs (D-65)
- [ ] DecisionProvider interface, with hosted Jev as its first implementation (D-65, D-74)
- [ ] Event rules: a harness reports an event and a rule runs its task list, with conditions, the flood guard, the loop guard and late events (D-63, D-68, D-69, D-73, D-74)
- [ ] Standing watches with a harness, reopened when they drop, and an owner told when one cannot be reopened (D-74)
- [ ] Check-ins over a person's watch list, with the judging ladder and its own daily cap (D-64, D-65, D-73, D-74)
- [ ] Ask once, then remember, including "no, and stop asking" (D-71, D-73, D-74)
- [ ] The Rules page (D-73)
- [ ] A person can see every rule that watches them (D-66)

Done when: with no rule set up, a stand-in harness reports something that needs attention, Nova asks once, and "always" makes it a standing rule that runs the next time without asking.

### M-08 Voice

- [ ] SpeechToText and TextToSpeech providers; C-10 layer

Done when: a spoken command and its spoken reply work through any harness.

### M-09 Backup and standby

- [ ] StorageTarget implementations; encrypted backup; tested restore
- [ ] Database replication to a standby; hub address list in clients and harnesses
- [ ] Manual promote with fencing of the old primary
- [ ] Check on the owner's iPhone that the app reaches the standby's address after a promote (D-37)

Done when: the primary is unplugged, an owner promotes the standby, and the phone keeps working.

### M-10 Second harness and no-match path

- [ ] Coding harness registered
- [ ] Each coding job runs in its own git worktree, removed after the job completes successfully (D-51)
- [ ] No-match path: say so, search a catalog, offer to build

Done when: a request no harness handles gets an honest answer and an offer.

### M-11 Local models and offline (blocked by Q-22)

- [ ] Ollama ModelProvider; hardware check and optional local fallback model
- [ ] Clean failure messages when the cloud is unreachable; client offline queue

Done when: with the internet unplugged, routines and lights work and a reasoning request fails cleanly or uses the fallback.

### Later, not scheduled

- Native iOS and Android apps, with the optional on-device model
- Automatic failover with a third tie-breaker node
- A decision model such as Jev behind the similarity match (D-05, Q-03)
- Worker spokes routed by capability
- Nova suggesting a rule from a pattern it notices. It would arrive as a question that needs a yes (D-58)
- A person's own location as a trigger. It needs the native apps
- A simple signed doorway for events from things that are not full harnesses, such as a script on the home network

## Decision log

Seventy-five decisions, all agreed with the owner. D-01 to D-22 date from 18 Dec 2026, D-23 to D-75 from 19 Dec 2026.

| ID | Decision | Detail |
| --- | --- | --- |
| D-01 | Hub and spoke | Hub on the always-on Beelink mini PC. iPhone 14 Pro is a spoke, a simple chat client for now. |
| D-02 | Repo and legacy | Nova lives under the owner’s personal GitHub, not Aria Labs. Fresh design; existing repo content and old notes are ignored. |
| D-03 | Client order | Progressive web app first, then native iOS and Android. |
| D-04 | Harness contract | A2A between the hub and every harness. |
| D-05 | Routing | Cheap decision first, language model only on escalation. A decision model such as Jev is an option for the first pass. |
| D-06 | Reply style | Harness replies pass through unchanged by default. |
| D-07 | Voice | Voice is a hub layer. Harnesses are text only. |
| D-08 | Concurrency | Work runs async and in parallel. |
| D-09 | Model providers | Multiple providers selectable by the user. Start with cloud frontier models, then build and test local models. |
| D-10 | Capability learning | Adding a harness records what it does and when to use it once, so the router knows immediately. |
| D-11 | Memory split | Harness owns its domain facts. Hub owns user facts and anything cross-harness. No private user memory in a harness. |
| D-12 | Routines | The trigger phrase and task list live in the hub. Scenes and groups live in the harness. |
| D-13 | Extensibility | Tiny hub core, every feature a plug-in harness, a defined no-match path, install approval and declared permissions enforced by the hub. |
| D-14 | Multi-user | User ID on every message from the start. Roles mapped to risk levels, approvals to the owner, shared devices low trust, audit log for business. |
| D-15 | Standby hub | A second machine can take over. Manual one-tap promote first. Automatic failover later with a tie-breaker. |
| D-16 | Backup location | Users choose where backups and databases live. A second machine is not assumed. |
| D-17 | Spend caps | Hard caps: daily hub-wide and smaller per-harness. A hit pauses that harness and notifies the owner. |
| D-18 | Vault | Secrets vault is an interface. Built-in vault is the default; external managers such as 1Password are back ends. |
| D-19 | Offline | Local fast path. Hub local fallback model when the machine is capable. Optional on-device model in the client when the device is capable and the user wants it. |
| D-20 | Quality bar | Resilient, fault tolerant, performant; designed against the AWS Well-Architected pillars. |
| D-21 | Tech stack | The hub is written in Python with the FastAPI framework. The database is PostgreSQL with the pgvector extension. Resolves Q-01. |
| D-22 | First cloud provider | Claude, through the Anthropic API, is the first ModelProvider. Other providers follow behind the same interface (D-09). Resolves Q-02. |
| D-23 | M-00 design approved | The sixteen choices in the [M-00 design note](design/m-00-foundations.md) are approved, with two changes: secrets reach the hub from a secrets manager at start, and the hub image must run without Compose. M-00 is built first. |
| D-24 | Sign-in model | People sign in per device. A personal device is signed in as one user, and everything said or typed to it is that user. Reference deployment: the owner's iPhone and his Dell are his; his spouse's phone is hers once she signs in. The hub is a box with no microphone or speaker, so nobody signs in on it. The mechanism is D-28 to D-33. |
| D-25 | No voice identification | Nova does not identify or authenticate people by voice, because a voice can be fooled. |
| D-26 | Shared devices | A shared device such as a wall dashboard or a home speaker system acts as a general household user, not as a person. It is limited to everyday shared actions, for example adding to a grocery list, turning on lights or adding to a shared calendar. |
| D-27 | Re-check on risky actions | A fresh device unlock, such as Face ID, before a change-setup or destructive action is an optional setting. The owner keeps his devices locked when not in use, so it is not required. The yes required by HR-12 stays, unless auto-run is on (D-54). The default and who can force it are Proposed: off by default, and an owner can require it for every user. |
| D-28 | Sign-in method | Passkeys. No passwords. Signing in is the device's own unlock, such as Face ID. |
| D-29 | Claiming the hub | At install the hub prints a one-time code. The first device to enter it becomes the owner. |
| D-30 | Joining | One flow for every device: the new device shows a short code and a QR code, and a device that is already signed in approves it after seeing what is joining and as whom. Works for a computer with no camera and for a headless machine. |
| D-31 | People and devices | Roles belong to people. Devices are personal or shared. Only an owner adds a person and picks the role. A member adds their own devices without owner approval, and the owner gets a notice. Only an owner adds a shared device. The role is a ceiling that the device kind can lower and never raise. |
| D-32 | Lost device and lockout | Any of a user's other devices, or an owner, can revoke one device without changing anything else. Owner lockout is covered by recovery codes from setup, plus a reset command run on the hub machine itself. |
| D-33 | Guests | No guest devices and no guest pass. Visitors use the shared devices already in the home, which treat whoever is speaking as an unknown user at guest level. |
| D-34 | Staying signed in | A signed-in device stays signed in until it is revoked. No expiry and no periodic re-login. |
| D-35 | Harness identity | Each harness gets its own key at install approval. Calls between the hub and the harness are signed both ways. The key is tied to the harness's declared permissions, and revoking it cuts the harness off. |
| D-36 | Hub address | The hub is reached at one permanent name, a subdomain of a domain the owner controls. It never changes, because passkeys (D-28) are tied to it. How it is wired is D-37. |
| D-37 | Hub address wiring | The name is in public DNS and points at the hub's private-network address. The certificate renews by DNS proof of domain control, with the DNS host's API token kept in the secrets manager. The name lists both hub machines and only the active one answers, so a promote changes nothing in DNS. The owner accepts that the name is publicly visible. Resolves Q-16. |
| D-38 | Results as they land | For a message with several jobs, Nova reports each result as soon as it is ready and does not wait for the slowest job. |
| D-39 | Live task view | The app has a page that shows task flows as they happen: tasks as they are created, what each is doing, its status and its result. It is a visual log. The layout and the event format are Proposed under C-05. |
| D-40 | One failure stays one failure | When one job in a message fails, the other jobs still go through and report as they land. |
| D-41 | Task queue and retries | Every task is queued with its own ID and must be acknowledged when done. A task that is not acknowledged goes back on the queue. Retries wait longer each time, for example 5, 10, then 20 seconds, up to a maximum number of attempts. After that the user is told it failed and why. The queue lives in the hub's PostgreSQL database, with no separate queue server. |
| D-42 | Task ID on every attempt | The task ID is sent with every attempt so a harness can recognise a repeat and not do the job twice. A harness states per skill whether it can. |
| D-43 | Harnesses that cannot track task IDs | A harness that cannot manage task IDs or tell that a job was already tried gets one attempt and no automatic retry. A failure is reported once as failed, and a timeout as timed out. |
| D-44 | Cancelling a job | A running job can be cancelled by voice or from the live task view. The hub tells the harness to stop, marks the job cancelled and cancels anything that was waiting on it. What the job already changed stays changed, and Nova reports what was done before it stopped. |
| D-45 | A job that needs an answer | A job that needs the person's answer pauses while the other jobs keep running. Nova pings the person's phone with the question, and they can answer from any of their devices. With no answer in a day, the job is cancelled and the person is told. |
| D-46 | Settings | Anything that is a matter of preference is a setting with a default, and users choose their own values. Examples from the owner: how long a job waits before it is cancelled, and whether it waits indefinitely for a response. |
| D-47 | Waiting on a failed job | A job may wait on another job. If the job it waits on fails, it is cancelled and the person is told why. |
| D-48 | Who can cancel | A job can be cancelled by the person who started it or by an owner. |
| D-49 | One synced conversation | All the devices paired to the hub under one user work as one. They show the same conversation, in sync, with no drift. Ask on one device and the thread is on the others. Results and questions land in that conversation, not on one device. |
| D-50 | No fixed limit on jobs | The hub sets no hard limit on how many jobs run at once. A coding agent that runs on remote servers raises no resource concern. A limit exists only where a harness or a model provider declares one, or an owner sets one. |
| D-51 | Coding jobs use worktrees | The coding harness runs each job in its own git worktree and removes the worktree after the job has completed successfully. The owner expects to use Claude Code as the coding agent. Proposed: the worktree of a failed or cancelled job is kept until someone has looked at it. |
| D-52 | Late schedules | When the hub was down at the time something was due: a reminder is still delivered once the hub is back, marked with the time it was due. A scheduled job that is more than 15 minutes late is skipped, and the person is told it was skipped. The 15 minutes is a setting that can also be set per schedule. First answer to Q-06. |
| D-53 | Yes for a risky scheduled job | A scheduled job that changes setup or is destructive gets its yes when it is scheduled, from the person who schedules it. It then runs at its time without asking again. The owner's reason: asking for something at a set time is the request, so the approval belongs at that moment. The owner chose this over the proposal to ask when the job comes due. Second answer to Q-06. |
| D-54 | Auto-run | A setting lets destructive actions and setup changes run with no yes. The owner asked for a way to bypass that approval, such as an auto-run or no-approvals mode. HR-12 now names auto-run as its one exception, which changes the part of D-27 that said the yes always stays. Agreed limits: it is off by default, only an owner can turn it on and only for themselves, and it never applies on a shared device. Proposed, not yet agreed: it can be limited to chosen harnesses, and each task it lets through is marked in the audit log. |
| D-55 | Quiet hours are each person's setting | Each person can set their quiet hours, turn quiet hours off, and turn them off for specific things. Follows D-46. Part of the answer to Q-06. The starting default is D-59. Approved later in D-62: quiet hours are off until someone sets them, and a specific thing means a kind of notice or a single schedule. |
| D-56 | Scheduling from a shared device | A shared device can schedule anything it is already allowed to do right now, and nothing it is not. It can turn lights on now, so it can schedule lights. It cannot delete things or change setup now, so it cannot schedule those. Owners can see every scheduled job in the app and cancel it. The owner's reason: blocking schedules from a shared device takes away what a smart home should be able to do. This replaces the proposal that a shared device could not schedule jobs. Part of the answer to Q-06. |
| D-57 | Who a household reminder reaches | A reminder made on a shared device is a household reminder. Who it reaches is a setting with three choices: the shared devices only, the shared devices plus chosen people, or the shared devices plus every owner and member. The default is the shared devices plus every owner and member. Approved later in D-62: an owner changes the setting, and the person asking can name who a reminder is for. Part of the answer to Q-06. |
| D-58 | Only the person gives commands | Only a message that comes in through a device a person is signed in on counts as a command. Text inside an email or anything else a harness reads is content, never a command. Auto-run covers only what the person asked for themselves. If a harness reads something and then wants to do a thing the person never asked for, that did not come from the person: it is flagged and needs the person's yes, even with auto-run on. The owner raised this as a guardrail against instructions hidden in content. Proposed, not yet agreed: listing it as a hard rule, and giving a harness only the access the task's risk level needs. Limit: the hub cannot see inside a harness. |
| D-59 | Quiet hours starting default | During quiet hours, a reminder the person set for that time and a money or security alert still push to the phone. Everything else waits until quiet hours end. Each person can change this (D-55). The owner agreed to it as a starting point, noted that phones already have their own notification switches and Focus, and expects to adjust it after some real use. Part of the answer to Q-06. |
| D-60 | Reminders for someone else | Anyone in the home can set a reminder for another person, such as "remind Sam at 5 to grab the parcel", from their own device or a shared one. It lands in that person's conversation, pushes to their devices, and says who or which device it came from. This replaces the first proposal, which blocked restricted users and shared devices. Part of the answer to Q-06. Approved later in D-62: a person can switch off reminders that come from shared devices. |
| D-61 | Split M-07 | Push is split out of M-07 into a new milestone, M-12 Notifications and push, built straight after M-01. M-07 keeps reminders and schedules and is built after M-04, because a scheduled job reuses the routine task list. The owner's reason for agreeing: a job that pings the person with a question (M-03), approval requests (M-05) and spend alerts (M-06) all need push before the old M-07. The last of the six questions under Q-06. |
| D-62 | Rest of the scheduler and notifications design | The owner approved every remaining choice in the [design note](design/scheduler-and-notifications.md) as a set of starting defaults, after reading a ten-line summary of the ones a person would notice. The one exception is choice 4, which limited triggers to clock times. The owner asked what happens for people without Home Assistant who want something to happen at sunset or when a door opens, so that part is open as Q-23. C-09 is rewritten from the note. Resolves Q-06. Q-23 was answered later by D-63 to D-74. |
| D-63 | Direction for triggers and proactive behaviour | A rule is a when plus a what. There are four kinds of when: a phrase, a time including sun times, an event that a harness reports, and a regular check-in. Sunset is worked out by Nova itself. An event rule lives in Nova, so it works with any harness and can cross harnesses. D-58 covers all four: an event or a check-in can only run what the person set up, and anything Nova thinks of on its own is a suggestion that needs a yes. The owner agreed to design in this direction. The detail is Proposed in the [triggers and check-ins design note](design/triggers-and-check-ins.md), and Q-23 stays open until it is settled. Settled later in D-64 to D-74, which close Q-23. |
| D-64 | Check-in starting defaults | A check-in runs every 30 minutes and not during quiet hours. It calls a model only when something on the person's watch list has changed since the last look. It is off until the person adds a first watch item. It has its own small daily spend cap inside D-17. The owner agreed to this as a starting point. He also asked that the judging be done by a decision model such as Jev where possible, or else by some other means that keeps cost low and stays consistent, reliable and fast. How that is done is Proposed in the [triggers and check-ins design note](design/triggers-and-check-ins.md). Part of the answer to Q-23. |
| D-65 | Jev judges check-ins, hosted first | The yes or no at the heart of a check-in is answered by a decision model. Hosted Jev is the first one. A local model in the same style is added later with the local models milestone (M-11), behind the same interface. The owner accepts that hosted Jev needs the internet and that what it judges leaves the home. Its cost is metered like any other cloud model (D-17). What Jev returns was taken from research papers and a guide, not from the vendor's own API reference, so check that reference before building. Part of the answer to Q-23, and the first use of Jev under Q-03. Checked later on 19 Dec 2026 against the vendor's own docs: a yes or no question returns one number, the probability of yes, with no separate confidence value (C-16). The price was not found there. |
| D-66 | Rules about a person | A rule that watches a person, such as "tell me when Sam gets home", can be made by owners and members. The person being watched can always see every rule that watches them. The owner agreed to this as a starting point. Part of the answer to Q-23. |
| D-67 | Nova stands on its own | No harness is required, Home Assistant included. The owner's words: people cannot be expected to have a harness to connect, Nova has to work on its own and then with any harness that gets added, and it has to be generalized, fluid and dynamic, but solid. With no harness installed Nova still chats, remembers, reminds, runs schedules including sun times, and notifies. A harness that is added brings its skills and events by registration (HR-02, D-10). A request that no harness can handle gets a plain answer (D-13). Written in as HR-19. Proposed, not yet agreed: every milestone passes its checks with no harness registered, and the checks that need a harness pass with a stand-in that is not Home Assistant. |
| D-68 | Late events | When an event reaches the hub more than 15 minutes after it happened, for example because the hub was off, the parts of the rule that tell a person still run, marked late. The parts that act are skipped, and the person is told. The 15 minutes is the same setting as for late scheduled jobs (D-52). Part of the answer to Q-23. |
| D-69 | Risky actions in a rule made up front | When a person makes a rule whose action changes setup or is destructive, the yes is given once, when the rule is made. After that it runs each time its event happens without asking, and Nova tells the person each time it ran. Same as scheduled jobs (D-53, D-62). Part of the answer to Q-23. |
| D-70 | Fluid, not a feature list | Nova has no built-in feature for any particular job, such as backups. The owner's words: he does not want to manage every little feature and behaviour that people might use, Nova should do that dynamically and figure it out on its own, and it should be fluid like OpenClaw. A person says what they want in plain words, and Nova and its harnesses work out how. A person must not have to define a behaviour in advance for Nova to help with it. How that is done is Proposed in the [triggers and check-ins design note](design/triggers-and-check-ins.md). D-58 still holds: something Nova thinks of on its own needs one yes before the first time. |
| D-71 | Ask once, then remember | A person does not have to set anything up. When a harness notices something that needs attention, such as a nearly full disk, Nova asks the person once whether to act, with three answers: yes, yes and always do this, or no. "Always" becomes a standing rule that Nova wrote for the person, and from then on Nova handles it and says what it did. The first time Nova has its own idea, it asks (D-58). The owner agreed to this as the behaviour he wants. Part of the answer to Q-23. Proposed, not yet agreed: remembering "no, and stop asking", and using the judging ladder to decide whether something is worth asking about at all. Approved later: the first in D-73, the second in D-74. |
| D-72 | Where triggers are built | Sun times are built with the scheduler in M-07. Events, check-ins and ask-once become a new milestone, M-13, built straight after M-06. That part acts on its own and spends money, so the approval rules (M-05) and the spend caps (M-06) come first. The owner answered "Sure" after asking what sunset meant, which is read as a yes to this order. The last of the questions under Q-23. |
| D-73 | Six starting defaults for rules and check-ins | The owner approved these as a set. One: a single Rules page shows everything Nova does on its own. Two: Nova says a rule back before it goes live. Three: a check-in only looks and tells, unless the person wrote an action into it. Four: cheapest first, so when nothing changed nothing runs, then Jev decides, and a large model is asked only when Jev is not sure. Five: "no, and stop asking" is remembered. Six: a rule cannot fire more than once a minute, and two rules cannot set each other off forever. The other choices in the [triggers and check-ins design note](design/triggers-and-check-ins.md) are plumbing behind these. They were not read out to him and stay Proposed until he approves them. Approved later in D-74. |
| D-74 | Rest of the triggers and check-ins design | The owner approved the nine behind-the-scenes parts one at a time, by voice. One: every kind of rule is saved and fired the same way, runs as the person who made it with their role checked at each firing, and owners can see and cancel any rule. Two: text that arrives with an event is content and never a command. Three: an owner sets the home's location once for sun times, and on a day with no sunset the rule is skipped and the person is told. Four: events come from harnesses, Nova keeps a watch open and reconnects by itself, and says so when it cannot, so a rule never stops working silently. Five: a condition is said in plain words. Nova checks a simple one itself, and anything else becomes a look-up plus the judging ladder. Six: a watch list is private, a plain test needs no model and is said back, and a hit is a For-your-information notice unless the item is marked urgent. Seven: the decision model sits behind a swappable interface. Eight: the action of a rule can be a goal in words that the harness works out each time. Nine: before an "always" on a risky action Nova says what the standing rule may do, and what a harness raises goes through the judging ladder first and stays quiet if it is not worth asking about. Two parts changed the design note, and each was asked on its own: with no model reachable only the watch items that need one are skipped, and everything Nova judges with nobody asking shares the one small daily cap from D-64. The owner asked for part four to be put again in plainer words, and his yes was to that wording. How a watch is carried is a builder's detail and is not verified. Written into C-08, C-09, C-11, C-13 and the new C-16. Builder's details under these parts that were not put to him are listed as Proposed under C-16. Resolves Q-23. |
| D-75 | Every model is swappable | The owner's words, while approving the swappable decision model: all the models should be able to be run like that, and he should be able to swap out models however he wants, whenever he wants, local, cloud or different providers. This restates D-09 for every kind of model Nova uses, the decision model included. Each job names its provider and model, and changing one needs no rebuild (C-11). Proposed, not asked: whether a swap is made in the app as a setting or in the config file, where it is today. |

## Open questions

Eleven questions are unanswered. Q-01 was resolved by D-21, Q-02 by D-22, Q-05 by D-38 to D-50, Q-06 by D-52 to D-62, Q-16 by D-37 and Q-23 by D-63 to D-74. Q-13 was mostly resolved by D-28 to D-34 and is narrowed to what is left. Q-14, Q-15 and Q-17 to Q-20 are IDs proposed in the 18 Dec audit and are not adopted. Each names what it blocks. Do not resolve these by assumption; ask the owner.

| ID | Question | Blocks |
| --- | --- | --- |
| Q-03 | Whether and where Nova uses Jev. The first half of this question, what Jev outputs, was answered by research on 19 Dec 2026 and is for the owner to confirm: Jev is TypeSafe AI's hosted decision model. It answers a typed question (pick one, a score, or yes or no) with a probability for each option and a confidence value, so it can serve as a first pass. It is reached through the vendor's API, so it needs the internet. Open models in the same style can run locally. Sources are in the [triggers and check-ins design note](design/triggers-and-check-ins.md). Decided since: Jev judges check-ins, hosted first (D-65), behind a swappable interface (D-74). Checked against the vendor's own docs on 19 Dec 2026: a yes or no question returns only the probability of yes, and pick-one and score questions return a probability for each option plus a confidence value. What is left: whether it also sits behind the similarity match in the router. | Later work |
| Q-04 | Default mapping of roles to risk levels, per harness. Includes the exact allowed list of the general household user that shared devices act as (D-26), which holds the guest role (D-33), and whether all shared devices use one such user or each has its own. | M-05 |
| Q-07 | How follow-ups and personal references are resolved: rules, a small model, or both, and whether that step may call a cloud model. | M-04 |
| Q-08 | Confidence and gap thresholds for the similarity match, and how they are tuned. The cutoffs for the decision model are tuned the same way (C-16, D-73). | M-03 |
| Q-09 | Home Assistant harness: build one or adopt an existing A2A agent, and which model it uses for long jobs such as a dashboard redesign. | M-02 |
| Q-10 | How Nova metadata (risk levels, permissions, credential mode, and the events a harness can report) is carried on an A2A card, and where a catalog of published harnesses lives and how it is trusted. | M-06, M-10, M-13 |
| Q-11 | Key management and recovery for the built-in vault. | M-06 |
| Q-12 | Which of the owner’s devices act as worker spokes, and what jobs they take. | Later work |
| Q-13 | What is left of sign-in after D-28 to D-34: whether a hub can have more than one owner. | M-05 |
| Q-21 | Whether a ModelProvider can use the owner's paid subscription sign-in instead of an API key, as an option per provider. The owner wants both to be possible. Each provider's own terms decide whether it is allowed, and they must be checked before anything is built. | Later work |
| Q-22 | How jobs are limited when a local model does the work, for example coding on a local LLM where one GPU serves one job at a time. Proposed: the local model provider declares how many jobs it can serve at once and the hub queues the rest. | M-11 |
