# Nova system design overview

Dec 18, 2026 · @Jeremy L Spofford

## What Nova is

Nova is a personal AI hub. It takes a message from any device, decides who should handle it, and hands it to the right specialist agent, called a harness. The hub routes, remembers and enforces the rules. It never does the work itself.

Four goals shape every choice:

- **Yours first, anyone’s second.** Built around one household’s devices, but nothing in the core assumes that hardware.
- **Everything swappable.** Devices, models, storage, secrets and speech are all plug-in choices.
- **Fast for simple things.** “Turn on the lights” never waits on a large language model.
- **Safe to extend.** Anyone can add a harness. No harness can break the hub or reach what it was not given.

## The big picture

![Nova architecture: clients, hub core, harnesses](diagrams/architecture.png)

Devices at the top only send messages and show replies. The hub in the middle decides, remembers and enforces. Harnesses at the bottom are separate services that do the actual work, and the hub talks to all of them the same way.

## How a message flows

![Message routing: 8 steps, 2 decisions](diagrams/message-routing.png)

Routines are checked first, then a similarity match against saved example phrases. Both run on the hub with no language model, so “good night” and “turn on the lights” are instant and work offline. Only a message that is unclear, or holds several jobs, goes to the planner, which splits it into tasks that run in parallel. Every task passes the policy check before a harness sees it, and a request above your role goes to the owner for approval. You hear each result as it lands, without waiting for the slowest job, and a live page in the app shows every task, its status and its result. If one job fails, the others still go through. Nova retries the failed one, waiting longer each time, and after the last try it tells you what failed and why. A harness that cannot tell it has seen a job before gets one try only, so nothing is ever done twice. You can cancel a running job by voice or by tapping it, and Nova tells you what it had already done. A job that needs your answer pauses, pings your phone with the question and waits a day before it gives up, while the other jobs keep running. That wait, like the other wait times and limits, is a setting you can change.

## Reminders and schedules

Nova can start a conversation on its own. A reminder says something to you. A scheduled job does something, like a routine that runs at a set time.

```mermaid
flowchart TD
    U["You: remind me at 3 to call the dentist"] --> S[("Hub saves the schedule")]
    S --> T{{"3:00 PM: the scheduler finds it due"}}
    T -->|"Reminder: say something"| N["Notifier"]
    T -->|"Scheduled job: do something"| P["Policy check, then the harness"]
    P --> N
    N --> C["Your conversation, live on every open device"]
    N --> X["Encrypted push"]
    X --> A["Apple or Google push service"]
    A --> PH["Your phone buzzes with the app closed"]
```

- **Nothing fires twice, and a late one explains itself.** If the hub was off, a missed reminder still arrives, marked late. A job more than 15 minutes late is skipped, and you are told.
- **A risky job asks once.** You say yes when you set it up, and it runs on time. That yes covers every repeat. Nova tells you each time one has run.
- **Your conversation first, then your phone.** The push travels through Apple or Google, encrypted so they cannot read it. With no internet there is no push, though any open Nova app still shows the message.
- **Quiet hours are yours to set.** By default your own reminders and money or security alerts still buzz, and the rest waits.
- **Shared devices can schedule whatever they can already do.** A reminder set on one is for the household. Anyone can set a reminder for someone else, and it says who it came from.
- **Sunset counts as a time.** Nova works out sunrise and sunset itself from where the home is, so "at sunset" needs no extra kit and works with the internet down. An owner sets the home's town once.

## Rules, events and check-ins

Nova can also act when something happens, and look in on things for you. Everything it does on its own is a rule: a when plus a what.

| When | Example |
| --- | --- |
| You say it | "Good night" |
| A time | "6:30 every weekday", "at sunset" |
| Something happens | "When the front door opens" |
| A check-in | Every 30 minutes Nova looks over your watch list |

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

- **One Rules page.** Everything Nova does on its own is listed in one place, including rules it wrote for you. A rule runs as the person who made it, and owners can see and cancel any rule.
- **Say it in plain words.** Nova says the whole rule back before it goes live, so a wrong sensor is caught at once. The action can be a goal, such as "free up disk space, oldest backups first", and the harness works out how each time.
- **Something has to see the door.** Events come from harnesses. Nova keeps a watch open with the harness, reconnects by itself, and tells an owner if it cannot.
- **Text that arrives with an event is never a command.** An email that says "delete everything" can set off your "summarise new email" rule. It cannot change what the rule does.
- **A check-in looks and tells.** You keep a short, private watch list in plain words. Every 30 minutes, outside quiet hours, Nova looks. If nothing needs you, it stays silent. It acts only if you wrote the action in, or after your yes.
- **Cheapest first.** Nothing changed, nothing runs. A plain test such as "garage open after 10 PM" needs no model and still works with the internet down. Then Jev, a small decision model, answers yes or no. A large model is asked only when Jev is not sure. All of this shares one small daily spend cap.
- **Ask once, then remember.** You set nothing up. A harness notices the disk is nearly full, and Nova asks: yes, always, or no. "Always" becomes a standing rule. For a risky action Nova first says what that rule will be allowed to do. "No, and stop asking" is remembered too. If something is not worth asking you about, Nova stays quiet.
- **Safety nets.** A rule fires at most once a minute, a chain of rules stops three deep, and something Nova hears about late is told but not acted on.
- **Rules about a person are never hidden.** The person being watched can always see them.
- **Limits.** A check-in can be up to 30 minutes behind, and it is a judgement that can be wrong. If a harness goes quiet, an event can be missed.

## What lives in the hub

The core stays small on purpose. Every feature beyond this list is a harness.

| Part | Job |
| --- | --- |
| Router | Picks who handles a message. Checks routines, then a similarity match, then a model. |
| Capability registry | The permanent record of each harness, its skills and example phrases. |
| Planner | A language model that splits a multi-part message into separate tasks. Used only on escalation. |
| Task tracker | Runs tasks in parallel and follows each one to done, failed or needs input. |
| Policy | Roles, risk levels, approvals and confirmations. |
| Memory | Facts about each person, plus a shared space for the household or company. |
| Routines | Saved trigger phrases such as “good night”, each with a list of tasks. |
| Scheduler | Reminders and anything Nova starts on its own, at a clock time or a sun time, with push to the phone. |
| Rules and check-ins | Things that happen without a message from you: event rules, your watch list, and asking once then remembering. |
| Voice | Speech to text on the way in, text to speech on the way out. |
| Vault | Encrypted secrets, handed out per task. |
| Spend caps | Daily limits on cloud model cost. |
| Audit log | Who asked, what ran, who approved. |
| Settings | Your preferences, each with a default: wait times, retry limits and the like. |

## Harnesses

**No harness is required.** With none installed Nova still chats, remembers, reminds, runs schedules, including at sunset, and pings your phone. Home Assistant is simply the first harness this household uses.

A harness is a separate service that owns one system. The Home Assistant harness owns everything in Home Assistant: switches, groups, scenes, dashboards. The coding harness owns your repos. Each coding job gets its own worktree, cleaned up once the job succeeds.

**The contract is A2A (Agent2Agent)**, an open standard, so nobody writes custom glue. Each harness publishes a card listing its skills. Work goes out as a task that reports working, needs input, completed or failed. [A2A specification](https://a2a-protocol.org/latest/specification/)

**Which harness gets the job?** Route by which system is being changed, not by what the work looks like. A dashboard redesign feels like coding, but it changes Home Assistant, so it goes there.

**Adding a harness:**

1. The hub reads its card and saves it to the registry.
2. One model call, one time, writes about twenty example phrases that belong to it and a few that do not.
3. It is routable straight away. No retraining.
4. The hub replays every saved example and flags any that now route somewhere new, so a new harness cannot quietly steal messages from an old one.

**When nothing fits**, Nova says so, looks for a published harness, then offers to build one. It never fakes it.

**Limits on every harness:**

- You approve the install. It then gets its own key, the hub and the harness sign every call to each other, and revoking the key cuts it off.
- It declares what it may touch, like app permissions on a phone. The hub enforces that.
- It runs isolated with a timeout. If it crashes, one task fails and the hub carries on.
- It never calls another harness directly. It asks through the hub.
- It answers in text. Replies pass straight to you unless they are missing or unreadable, in which case a small model writes one clean sentence.

## Memory

Memory is split by subject, so there is one source of truth for each fact.

| Owner | Holds | Example |
| --- | --- | --- |
| Hub | Facts about you, and anything that spans harnesses | “My office is the room upstairs on the left.” What “good night” means. |
| Harness | Facts about its own system | Which lights are in the living room. Which repos exist. |

Two rules keep it clean:

- **Every message leaving the hub makes sense on its own.** “Turn them off” becomes “turn off the living room lights” before Home Assistant sees it.
- **No harness keeps private memory about you.** If the hub cannot see it, you cannot audit it.

## People

Nova is multi-user from day one. Every message carries a user ID, and memory, routines and approvals hang off it. The same machinery covers a home and an office.

| Role | At home | In an office |
| --- | --- | --- |
| Owner | You | Admin |
| Member | Spouse | Staff |
| Restricted | Kid | Contractor |
| Guest | Visitors | Visitors |

Every skill a harness offers has a risk level:

| Level | Example |
| --- | --- |
| Read | “What’s the temperature?” |
| Act | “Turn on the lights.” |
| Change setup | “Put the Christmas lights in one group.” |
| Destructive | “Delete that branch.” |

Policy connects the two. A guest can flip lights and nothing else. A request above someone’s level does not just fail: the approval goes to the owner’s phone.

- **You sign in per device.** Your phone is you. Someone else’s phone is them, once they sign in. Whatever is said or typed to a personal device comes from its signed-in person.
- **All your devices are one.** Ask on the Dell and the same conversation is on your phone, live. Nothing drifts, because the hub holds the only copy. Results and questions land in that conversation, not on one device.
- **Shared devices are a general household user.** A wall dashboard, the home speakers or a voice satellite are not signed in as anyone. Whoever speaks to one is an unknown user with guest access. They can do everyday shared things: add to the grocery list, turn on lights, add to a shared calendar. Sensitive actions need a personal device, or approval on one.
- **No voice matching.** A voice can be recorded or cloned, so Nova never uses it to decide who you are.
- **Risky actions ask first.** A setup change or anything destructive shows what it will do and waits for your yes. An extra Face ID check on top of that is an optional setting. So is auto-run, which an owner can turn on for themselves so their risky actions run straight away. It never applies on a shared device.
- **Only you give commands.** Nova acts on what comes in through a device you are signed in on. Text inside an email or a web page is just content. If a harness reads something and then wants to do a thing you never asked for, Nova flags it and asks you first, even with auto-run on. Nova cannot see inside a harness, so this limits the damage from a poisoned email. It does not detect one.
- **Memory is private per person**, with one shared space for the household or company.
- **Offices get an audit log:** who asked, what ran, who approved.

## Signing in

No passwords. You sign in with a passkey, which on a phone is just Face ID.

```mermaid
sequenceDiagram
    participant N as New device
    participant H as Hub
    participant T as Your signed-in phone
    N->>H: I want to join
    H-->>N: Show this code
    T->>H: Scan or type the code
    H-->>T: Dell wants to join as Sam. Allow?
    T->>H: Allow
    H-->>N: You are signed in
```

The new device always shows the code. A device that is already signed in always approves.

- **The first device claims the hub.** At install the hub prints a one-time code. The first device to enter it becomes the owner.
- **One way in after that.** It works for a phone, a computer with no camera and a box with no screen.
- **Owners add people. People add their own devices.** Only an owner can add a person and pick the role. After that, a person adds their own devices and the owner just gets a notice.
- **Only an owner adds a shared device,** such as the dashboard.
- **A role is a ceiling.** The device can lower what you may do and never raise it. An owner talking to the kitchen dashboard gets household access.
- **Signed in stays signed in.** A device stays signed in until you revoke it. No expiry and no logging in again.
- **A lost phone is one tap.** Revoke that one device from any of your others. Nothing else changes.
- **Locked out completely?** Recovery codes from setup. As a last resort, a reset command run on the hub box itself.
- **One address, forever.** A passkey is tied to the address you open Nova at. So Nova lives at one name on your own domain, and that name never changes.
- **Guests bring nothing.** A visitor does not join with their own phone. They talk to a dashboard, speaker or satellite that is already on, and Nova treats them as an unknown user with guest access.

## When things break

![Backup and standby: 4 nodes](diagrams/backup-and-standby.png)

Backup and standby are different promises. Backup means you can get your data back, and it works with one machine. Standby means Nova keeps running, and it needs a second machine. Everyone gets backup; standby is an add-on.

| What breaks | What happens |
| --- | --- |
| Internet goes down | Routines, matching and lights keep working locally. Anything that needs real reasoning says “I need a connection for that” instead of hanging. If the hub can run a small local model, it falls back to that. |
| Phone cannot reach the hub | The app says it is offline and queues your requests until the hub is back. |
| A harness crashes | That one task fails. Everything else carries on. |
| The hub’s disk dies | Install Nova on a new machine and restore from the backup. |
| The hub machine dies | You promote the standby with one tap. When the old hub returns, it rejoins as the standby, never as a second hub. |

Promotion is manual for now. With only two machines, automatic failover can leave both thinking they are the hub and split your memory in two. Automatic comes later, with a third small device as tie-breaker.

You pick where backups go: a folder, a NAS, any S3-compatible bucket or a second machine. Data is encrypted before it leaves the hub.

## Money and secrets

**Spend caps.** Nova starts on cloud models and runs jobs in parallel, so a harness stuck in a loop could burn money overnight. There is a daily limit for the whole hub and a smaller one per harness. Hit a cap and that harness pauses and pings your phone.

**The vault.** Secrets such as the Home Assistant token live in one encrypted vault in the hub.

- The vault is an interface. Nova ships with a built-in one, and 1Password, Bitwarden or others plug in as back ends.
- A harness gets only the secrets its permissions cover, at task time. Where the target supports it, it gets a short-lived token, not the real key.
- **No secret ever passes through a language model.** Hub code fetches and injects it. That is why an external manager connects through its SDK, not through MCP.
- A harness hosted by someone else keeps its own credentials. It must say so on its card, so you see it at install.

## Decisions so far

All agreed on 18 and 19 Dec 2026. The IDs match the implementation spec.

| ID | Topic | Decision |
| --- | --- | --- |
| D-01 | Shape | Hub and spoke. Hub on the always-on Beelink, phone as a thin chat client. |
| D-02 | Repo | Lives under the personal GitHub account. Fresh design, legacy ignored. |
| D-03 | Clients | Progressive web app first, native iOS and Android after. |
| D-04 | Contract | A2A between hub and harnesses. |
| D-05 | Routing | Cheap first: routines, similarity match, then a model on escalation. |
| D-06 | Replies | Harness replies pass straight through by default. |
| D-07 | Voice | A hub layer. Harnesses stay text only. |
| D-08 | Speed | Jobs run async and in parallel. |
| D-09 | Models | Multiple providers. Cloud frontier models first, local models after. |
| D-10 | Learning | New harnesses are recorded once in a registry and routable immediately. |
| D-11 | Memory | Hub owns facts about people. Harnesses own facts about their system. |
| D-12 | Routines | Trigger phrases live in the hub. Scenes live in the harness. |
| D-13 | Extending | Tiny core, plug-in harnesses, install approval, declared permissions. |
| D-14 | Users | Multi-user from the start, with roles and risk levels. |
| D-15 | Standby | A second machine can take over. Manual one-tap promote first, automatic later. |
| D-16 | Backups | The user picks where backups and databases live. |
| D-17 | Cost | Hard daily spend caps, hub-wide and per harness. |
| D-18 | Secrets | Vault is an interface with a built-in default. |
| D-19 | Offline | The fast path runs locally. A local fallback model and an on-device phone model are optional, when the hardware allows. |
| D-20 | Quality bar | Resilient, fault tolerant and performant, checked against the AWS Well-Architected pillars. |
| D-21 | Tech stack | The hub is written in Python with FastAPI, on PostgreSQL with pgvector. |
| D-22 | First cloud provider | Claude, through the Anthropic API. Other providers plug in later. |
| D-23 | First milestone | The foundations design is approved and is built first. Secrets come from a secrets manager at start, and the hub image must run without Compose. |
| D-24 | Sign-in | People sign in per device. A personal device is one person. |
| D-25 | Voice | No voice matching to identify people. |
| D-26 | Shared devices | A wall dashboard or home speaker acts as a general household user, limited to everyday shared actions. |
| D-27 | Re-check | An extra device unlock before risky actions is an optional setting. |
| D-28 | Sign-in method | Passkeys. No passwords. |
| D-29 | Claiming the hub | A one-time code printed at install. The first device to enter it is the owner. |
| D-30 | Joining | The new device shows a code and a signed-in device approves. One flow for everything. |
| D-31 | People and devices | Owners add people and shared devices. People add their own devices. A role is a ceiling the device can only lower. |
| D-32 | Lost device and lockout | Revoke one device from any other. Recovery codes, plus a reset on the hub box. |
| D-33 | Guests | No guest devices. Visitors use the shared devices in the home as an unknown user. |
| D-34 | Staying signed in | A device stays signed in until it is revoked. |
| D-35 | Harness identity | Each harness gets its own key at install. Calls are signed both ways, and revoking the key cuts it off. |
| D-36 | Hub address | One permanent name on a domain you own. |
| D-37 | Address wiring | A public name that points at the hub's private address. The certificate renews itself. The name lists both hub machines, so promoting the standby changes nothing. |
| D-38 | Results | You hear each result as it lands. |
| D-39 | Live task view | A page in the app shows every task, what it is doing, its status and its result. |
| D-40 | Failures | One failed job never stops the others. |
| D-41 | Queue and retries | Every job is queued with an ID and must be acknowledged. Retries wait longer each time, up to a limit. Then you are told what failed and why. |
| D-42 | Task IDs | The ID goes out with every try, so a harness can spot a repeat and not do a job twice. |
| D-43 | No ID tracking | A harness that cannot track task IDs gets one try. A failure or a timeout is reported once. |
| D-44 | Cancelling | You can cancel a running job by voice or from the task view. What it already changed stays changed. |
| D-45 | A job that needs an answer | It pauses, pings your phone and waits a day. You can answer from any of your devices. |
| D-46 | Settings | Preferences are settings with defaults, and each user picks their own values. |
| D-47 | Waiting on a failed job | A job that was waiting on a failed job is cancelled, and you are told why. |
| D-48 | Who can cancel | Whoever started a job, or an owner. |
| D-49 | One synced conversation | All your devices show the same conversation, in sync. Ask on one, carry on from another. |
| D-50 | No fixed job limit | No hard cap on jobs running at once. A limit exists only where a harness or a model declares one, or you set one. |
| D-51 | Worktrees | Each coding job runs in its own worktree, removed once the job succeeds. |
| D-52 | Late schedules | A reminder missed while the hub was down still arrives, marked late. A scheduled job more than 15 minutes late is skipped, and you are told. The 15 minutes is a setting. |
| D-53 | Yes for a risky scheduled job | A risky job you schedule gets your yes when you set it up, then runs at its time without asking again. |
| D-54 | Auto-run | A setting lets risky actions run with no yes. It is off by default, only an owner can turn it on, for themselves, and it never applies on a shared device. |
| D-55 | Quiet hours | You set your own quiet hours, turn them off, or turn them off for specific things. |
| D-56 | Scheduling from a shared device | A shared device can schedule anything it is already allowed to do right now. Owners can see and cancel every scheduled job. |
| D-57 | Household reminders | A reminder made on a shared device is for the household. A setting picks who it reaches. By default that is the shared devices plus every owner and member. |
| D-58 | Only you give commands | Only a message from a device you are signed in on is a command. Anything a harness wants to do that you never asked for is flagged and needs your yes, even with auto-run on. |
| D-59 | Quiet hours default | During quiet hours your own reminders and money or security alerts still buzz. Everything else waits. A starting point, to adjust after real use. |
| D-60 | Reminders for someone else | Anyone in the home can set a reminder for another person, from their own device or a shared one. It says who or which device it came from. |
| D-61 | Build order | Push to the phone is built early, right after the chat app works. Reminders and schedules are built after routines. |
| D-62 | Rest of the scheduler | The remaining reminder, schedule and push behaviour is approved as starting defaults. What can trigger a schedule besides a clock time is still open. |
| D-63 | Rules | A rule is a when plus a what. The when can be a phrase, a time, something that happens, or a regular check-in. The detail is still being designed. |
| D-64 | Check-ins | A check-in runs every 30 minutes outside quiet hours, calls a model only when something changed, is off until you add a watch item, and has its own small daily spend cap. A starting point. |
| D-65 | Who judges a check-in | Jev, a small decision model, answers the yes or no. The hosted one comes first, and a local one later. |
| D-66 | Rules about a person | Owners and members can make a rule that watches a person. That person can always see every rule that watches them. |
| D-67 | Nova stands on its own | No harness is required. Nova works alone, and then with any harness that is added. |
| D-68 | Late events | If Nova hears about something late, it still tells you, marked late. It does not run a late action. |
| D-69 | Risky rules | A rule with a risky action gets your yes once, when you make it. Then it runs each time and tells you. |
| D-70 | Fluid, not a feature list | Nova has no feature per job. You say what you want in plain words, and Nova and its harnesses work out how. |
| D-71 | Ask once, then remember | You set nothing up. When something comes up, Nova asks once. Say "always" and it becomes a standing rule Nova wrote for you. |
| D-72 | Build order | Sunset is built with reminders. The part where Nova acts on its own is built right after the spending limits and approval rules. |
| D-73 | Rules and check-ins | One Rules page. Nova says a rule back before it goes live. A check-in only looks and tells unless you wrote an action in. Cheapest model first. A "no, stop asking" is remembered. Rules cannot flood or loop. |
| D-74 | Rest of rules and check-ins | The behind-the-scenes parts are approved: one store for every kind of rule, text with an event is never a command, sunset from the home's location, events from harnesses with a watch that reconnects, conditions in plain words, a private watch list, a swappable decision model, actions as goals in words, and judging before Nova asks. One small daily cap covers everything Nova judges with nobody asking. |
| D-75 | Swappable models | Every model Nova uses can be swapped, local or cloud, any provider, whenever you want. |

## Still open

Two topics were parked on purpose, and the rest are questions nobody has answered yet.

- [ ] **Local model capacity.** How jobs are limited when a local model does the work, for example coding on a local LLM.
- [ ] **Default permissions.** Exactly what each role can do out of the box, including the general household user on shared devices.
- [ ] **Subscriptions instead of API keys.** Whether Nova can use a paid AI subscription for model access, where the provider allows it.
- [ ] **More than one owner.** Whether a hub can have a second owner.
- [ ] **Jev.** It answers with a probability for each option, so it can serve as a cheap first pass. It judges check-ins, and it can be swapped for another decision model. Whether it also sits in the router is still open.
- [ ] **Home Assistant harness.** Build one, or adopt an existing A2A agent.
- [ ] **Harness catalog.** Where published harnesses are listed and how they are trusted.
- [ ] **Vault recovery.** What happens when the key to the built-in vault is lost.
