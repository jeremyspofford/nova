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

```mermaid
flowchart TB
    subgraph Clients["Clients: send messages, show replies"]
        Phone["Phone (web app)"]
        Shared["Shared tablet or speaker"]
        Native["Native apps (later)"]
    end

    subgraph Hub["Hub core: decides, remembers, enforces"]
        Router["Router"]
        Registry["Capability registry"]
        Planner["Planner"]
        Tracker["Task tracker"]
        Policy["Policy"]
        Memory["Memory"]
        Routines["Routines"]
        Scheduler["Scheduler"]
        Voice["Voice"]
        Vault["Vault"]
        Spend["Spend caps"]
        Audit["Audit log"]
    end

    subgraph Harnesses["Harnesses: separate services that do the work"]
        HA["Home Assistant harness"]
        Code["Coding harness"]
        More["Any other harness"]
    end

    Phone --> Hub
    Shared --> Hub
    Native --> Hub
    Hub -->|A2A task| HA
    Hub -->|A2A task| Code
    Hub -->|A2A task| More
```

*Every message goes through the hub; harnesses do the work.*

Devices at the top only send messages and show replies. The hub in the middle decides, remembers and enforces. Harnesses at the bottom are separate services that do the actual work, and the hub talks to all of them the same way.

## How a message flows

```mermaid
flowchart TD
    A["1. Message arrives at the hub"] --> B{"2. Matches a routine?"}
    B -->|Yes| C["3. Load the routine's task list"]
    B -->|No| D{"4. Clear similarity match?"}
    D -->|Yes| E["5. One task for the matched harness"]
    D -->|"No: unclear or several jobs"| F["6. Planner model splits it into tasks"]
    C --> G["7. Policy check on every task"]
    E --> G
    F --> G
    G -->|"Above the sender's role"| H["Owner approves on their phone"]
    H --> I["8. Harnesses run the tasks in parallel and reply"]
    G -->|Allowed| I
```

*Only unclear messages reach a language model. Steps 2 to 5 run on the hub with no language model.*

Routines are checked first, then a similarity match against saved example phrases. Both run on the hub with no language model, so “good night” and “turn on the lights” are instant and work offline. Only a message that is unclear, or holds several jobs, goes to the planner, which splits it into tasks that run in parallel. Every task passes the policy check before a harness sees it, and a request above your role goes to the owner for approval.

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
| Scheduler | Reminders and anything Nova starts on its own, with push to the phone. |
| Voice | Speech to text on the way in, text to speech on the way out. |
| Vault | Encrypted secrets, handed out per task. |
| Spend caps | Daily limits on cloud model cost. |
| Audit log | Who asked, what ran, who approved. |

## Harnesses

A harness is a separate service that owns one system. The Home Assistant harness owns everything in Home Assistant: switches, groups, scenes, dashboards. The coding harness owns your repos.

**The contract is A2A (Agent2Agent)**, an open standard, so nobody writes custom glue. Each harness publishes a card listing its skills. Work goes out as a task that reports working, needs input, completed or failed. [A2A specification](https://a2a-protocol.org/latest/specification/)

**Which harness gets the job?** Route by which system is being changed, not by what the work looks like. A dashboard redesign feels like coding, but it changes Home Assistant, so it goes there.

**Adding a harness:**

1. The hub reads its card and saves it to the registry.
2. One model call, one time, writes about twenty example phrases that belong to it and a few that do not.
3. It is routable straight away. No retraining.
4. The hub replays every saved example and flags any that now route somewhere new, so a new harness cannot quietly steal messages from an old one.

**When nothing fits**, Nova says so, looks for a published harness, then offers to build one. It never fakes it.

**Limits on every harness:**

- You approve the install.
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

- **Shared devices are low trust.** A kitchen tablet cannot tell you from a guest, so it can do lights and music only. Sensitive actions need a personal device, or approval on one.
- **Memory is private per person**, with one shared space for the household or company.
- **Offices get an audit log:** who asked, what ran, who approved.

## When things break

```mermaid
flowchart LR
    Phone["Phone"] -->|talks to| Hub["Hub (primary)"]
    Hub -->|encrypted backups| Backup["Backup target: folder, NAS, S3 bucket or second machine"]
    Hub -->|continuous database copy| Standby["Standby hub (optional second machine)"]
    Phone -.->|after a one-tap promote| Standby
    Backup -.->|restore onto a new machine| Hub
```

*A backup protects the data; a standby keeps Nova running.*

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

All agreed on 18 Dec 2026. The IDs match the implementation spec.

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

## Still open

Two topics were parked on purpose, and the rest are questions nobody has answered yet.

- [ ] **Task tracker.** How one message with several jobs is tracked, and when you hear each result.
- [ ] **Scheduler and reminders.** How Nova starts a conversation hours later, including push to the phone.
- [ ] **Default permissions.** Exactly what each role can do out of the box.
- [ ] **Jev.** What it outputs today (a label, or a label with a score), which decides how it fits in the router.
- [ ] **Tech stack.** Language, framework and database for the hub.
- [ ] **First cloud provider.** Claude, Gemini, OpenAI or OpenRouter.
- [ ] **Home Assistant harness.** Build one, or adopt an existing A2A agent.
- [ ] **Harness catalog.** Where published harnesses are listed and how they are trusted.
- [ ] **Vault recovery.** What happens when the key to the built-in vault is lost.
