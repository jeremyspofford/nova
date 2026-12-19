# Scheduler and notifications: design note

Status: Approved by the owner on 19 Dec 2026 as a set of starting defaults (D-52 to D-62), except choice 4, which was opened as Q-23 and answered later in the [triggers and check-ins design note](triggers-and-check-ins.md) (D-63 to D-74). The approval record at the end says which answer settled which choice. Q-06 and Q-23 are closed.

Written 19 Dec 2026 against `docs/implementation-spec.md` at commit `1bfc0eb`. Outside facts were checked against the sources at the end on that date.

## What this covers

- Reminders: "remind me at 3 to call the dentist".
- Scheduled jobs: "every weekday at 6:30 turn on the coffee maker", or a routine at a set time.
- Everything else Nova starts on its own: a question from a paused job (D-45), a late result (D-49), an approval request (C-06), a spend alert (D-17).
- Push to the phone, and quiet hours.

## What this does not cover

- Calendar and to-do apps. Those are harnesses.
- Triggers other than a clock time, such as sunset or a door opening. Choice 4 kept them out and the owner did not accept that. See the [triggers and check-ins design note](triggers-and-check-ins.md), which answered Q-23.
- Speaking a reminder aloud. That arrives with voice in M-08 and uses the same path (choice 21).
- Native app notifications. Those arrive with the native apps.
- Email or text message delivery.

## The shape, in three ideas

1. C-09 has two halves. The **scheduler** decides when something starts. The **notifier** decides how something reaches a person. Every message Nova starts on its own goes through the notifier, scheduled or not.
2. A schedule is who, when and what. The what is one of two kinds: a **reminder**, where Nova says something, or a **scheduled job**, where Nova does something. A scheduled job is a routine (C-08) whose trigger is a time, not a phrase.
3. A schedule that comes due joins the normal message lifecycle at the policy check (step 7) as a run for the person who owns it. Nothing after that step is special, and it shows in the live task view (D-39) like any other run.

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

## Choices

Thirty-four choices. The ones that are matters of taste were asked one at a time, as six questions (see Questions for the owner). The rest were approved as a set (D-62). Choice 4 is the exception and is open.

### What a schedule is

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 1 | Where reminders live | Nova keeps its own reminders and schedules in the hub database. A calendar or to-do app is a harness, added later | The hub must be able to start a conversation with no harness installed (C-09). A web app has no way to write into the phone's own reminders app. |
| 2 | Two kinds | A reminder: Nova says something to a person. A scheduled job: Nova does something, such as a routine | One mechanism covers "remind me at 3" and "every weekday at 6:30 turn on the coffee maker". |
| 3 | What a scheduled job stores | Its task list, worked out once when the schedule is made, in the same shape as a routine (C-08) | Firing needs no model call (HR-10) and still works with the internet down for local harnesses (HR-15). |
| 4 | What can trigger a schedule | **Not approved. Opened as Q-23, and answered later by D-63 to D-74:** sun times are kinds of time in the scheduler, and events and check-ins are rules in the hub (C-16). The proposal was dates and clock times only, with any trigger that depends on a sensor, the sun or a location left to the harness that knows it, for example a Home Assistant automation. The owner asked what happens for people who have no Home Assistant and still want something to happen at sunset or when a door opens | The proposal followed D-12 and HR-02. It was wrong about sunset, which is arithmetic on the date and the home's location and needs no hardware. It was too narrow about the door: some harness has to see the door, but the rule can live in the hub, where it works with any harness and can span more than one. |
| 5 | One-off and repeating | "At 3", "in 20 minutes", "tomorrow at 9", "every weekday at 6:30". A repeat is stored as an iCalendar repeat rule (RFC 5545) | It is the format calendars use, so a calendar harness can exchange schedules later. |
| 6 | Time zones | Each person has a home time zone, a setting that defaults to the hub's. A repeat keeps its local clock time through daylight saving changes. A time the clock change skips fires at the next valid minute. A time that happens twice fires once | "6:30 every weekday" must stay 6:30. |
| 7 | Reading the time | Rules first with a date parser, a model only when the rules cannot read it (HR-10). Nova always says back the time it understood. If a time could mean two things, Nova asks (HR-11). A bare "at 3" means the next 3 o'clock outside the person's quiet hours | Cheap, works offline, and a wrong time is caught at once. |
| 8 | How people manage them | By chat or voice ("what reminders do I have", "cancel the dentist one", "snooze 10 minutes") and on a Schedules page in the app. To the router the scheduler is a built-in target with its own skills and example phrases | Same routing as a harness, with no special case in the router. Needs routing to resolve to a skill (audit B-1), which is the next scope. |

### Firing

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 9 | Where the timer lives | In the `schedules` table. The hub looks for due rows every second, claims each with a row lock and puts the work on the task queue (D-41) in the same transaction. No cron and no scheduler service | The one start command holds, the hub process stays stateless (HR-03), and schedules move with the database on a promote. |
| 10 | Never twice | Each firing is written once under a key of schedule plus due time. The database refuses a second row with that key | A restart, a retry or a promote cannot fire the same occurrence twice. |
| 11 | Which hub fires | Only the serving hub. A standby never fires | Follows the fencing rule under Standby and promote. |
| 12 | How exact | A due schedule starts within 5 seconds on the hub. How fast the push then arrives is up to the push service | States what the hub can promise. |
| 13 | Late firings | **Decided (D-52):** when the hub was down at the due time, a reminder is still delivered, marked with the time it was due. A scheduled job runs only if it is no more than 15 minutes late. Otherwise it is skipped and the person is told. The 15 minutes is a setting, also per schedule. **Approved in the set (D-62):** a repeat fires once at most for the gap, and several late reminders arrive as one message | A late reminder is still useful. A late action can be wrong, such as lights coming on at 2 AM. |
| 14 | A job that fails | The normal task rules: retries where the harness allows them, then the person is told (D-40 to D-43) | No second set of rules. |

### Who may do what

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 15 | Whose it is | A schedule belongs to the person who made it and runs as that person. Their role is checked when it is made and again each time it fires (C-06). If the role no longer allows the job, or the person is removed, the schedule pauses and an owner is told | A role can change between making and firing. |
| 16 | Device on a firing | A firing carries its owner's user ID and the ID of a built-in device named scheduler, and records the device the schedule was made on. A schedule made on a shared device keeps that device's lower ceiling (D-31) | Keeps HR-04 true with nobody at a device. |
| 17 | Risky jobs | **Decided (D-53):** read and act jobs run unattended. A change-setup or destructive job gets its yes when it is scheduled, from the person who schedules it, and then runs at its time without asking again. With auto-run on for that person (D-54), no yes is needed at all. **Approved in the set (D-62):** the yes at setup covers every repeat of a repeating job; changing what the job does needs a new yes; Nova tells the person each time a risky scheduled job has run | The owner's reason: asking for something at a set time is the request, so the approval belongs at that moment. Consequence: the yes covers the instruction, not what it will match on the day. "Delete the old backup files" approved on Monday deletes whatever counts as old on Friday. |
| 18 | Who can change or cancel | **Decided (D-56):** owners can see every scheduled job in the app and cancel it. **Approved in the set (D-62):** the person who made a schedule can change or cancel it, as in D-48. A reminder's text is private to its person, like private memory | Matches the task rules and the memory rules. Jobs act on the home, so owners see them all. |
| 19 | Shared devices | **Decided (D-56, D-57):** a shared device can schedule anything it is already allowed to do right now, and nothing else. A reminder made on a shared device is a household reminder. Who it reaches is a setting: the shared devices only, the shared devices plus chosen people, or the shared devices plus every owner and member, which is the default. **Approved in the set (D-62):** an owner changes that setting, and the person asking can name who a reminder is for | The owner's reason: blocking schedules from a shared device takes away what a smart home should do, such as "turn off the kitchen lights in 30 minutes" said to the kitchen speaker. A prank schedule is handled by owners seeing and cancelling every scheduled job. What a shared device may do at all is Q-04. |
| 20 | Reminders for someone else | **Decided (D-60):** anyone in the home can set a reminder for another person, such as "remind Sam at 5 to collect the parcel", from their own device or a shared one. It lands in that person's conversation, pushes to their devices, and says who or which device it is from. **Approved in the set (D-62):** a person can switch off reminders that come from shared devices | Revised on 19 Dec 2026. The first proposal blocked restricted users and shared devices. The owner's reasoning on D-56 applies here too: a limit like that takes away normal home use, such as a child reminding a parent. Saying who it is from is the guard. |

### Reaching the person

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 21 | One path | Everything Nova starts on its own goes the same way. First the message is written into the person's conversation (D-49), which every open device shows live. Then a push goes to that person's devices. The conversation is the record. A push is a nudge with a short text and a link | One place to reason about delivery. Covers reminders, questions (D-45), late results, approvals and alerts. |
| 22 | Four kinds of notice | Set for a time, Needs you, Alert, For your information. See the table below | Push timing and quiet hours can differ by kind, with no rule per feature. |
| 23 | Quiet hours | **Decided (D-55, D-59):** quiet hours are a setting each person controls. They set the hours, can turn quiet hours off, and can turn them off for specific things. Starting default when on: Set-for-a-time and Alert notices still push, and Needs-you and For-your-information notices wait until quiet hours end. The owner agreed to this as a starting point and expects to adjust it after real use. **Approved in the set (D-62):** off until someone sets them. For-your-information notices arrive as one summary. A specific thing means a kind of notice or a single schedule. The first build keeps quiet hours small: one window per person and one switch per kind of notice. Everything is in the conversation the whole time | Nothing a person asked for at a set time is swallowed, and money and security alerts are not delayed. The owner noted that phones already have their own notification switches and Focus, and that the right behaviour will only be clear after some use. |
| 24 | Which devices | Every device of that person with notifications switched on. Seeing a message on one device marks it seen on all | Person first (D-49). |
| 25 | After a reminder fires | It is finished. Snooze moves it to a new time, by a button in the app or by saying so. No "done" state and no repeating until answered in the first build | The smallest thing that works. Repeating until answered can be added as a setting later. |
| 26 | What a push shows | The due time and the text: "3:00 PM: call the dentist". A per-person setting hides the text on the lock screen. Never a secret (HR-09) | The due time makes a late push explain itself. |
| 27 | What a scheduled job reports | A job that looks something up delivers its answer. A job that acts stays silent when it works and speaks when it fails. Either can be changed per schedule | "Coffee maker is on" every morning is noise. A failure is not. |

| Kind of notice | Examples | Push | In quiet hours |
| --- | --- | --- | --- |
| Set for a time | A reminder. The answer from a scheduled job | At once | Still pushes |
| Needs you | A question from a paused job (D-45). An approval request (C-06) | At once | Held until quiet hours end |
| Alert | A spend cap was hit (D-17). A new device signed in as you (D-31). The standby was promoted (D-15) | At once | Still pushes |
| For your information | A late result (C-05). A scheduled job was skipped | After the unseen wait in Settings | Held, then one summary |

### Push

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 28 | How | Standard Web Push from the hub to the installed web app, through the phone maker's push service: Apple for an iPhone, Google for Android and Chrome. The hub only makes outgoing connections. Use a maintained Web Push library, never hand-written encryption | HR-14 holds, because nothing connects in. No Apple developer account is needed. |
| 29 | Privacy | The content is encrypted on the hub with keys from the device, so the push service cannot read or change it. The push service does learn that this hub sent something to that device, and when | RFC 8291. |
| 30 | Format | The declarative format, which an iPhone shows without running any app code (iOS 18.4 and later), with a service worker as the fallback for other browsers. Every push shows a notification. The hub never uses push to sync data silently | An iPhone cancels the subscription of a web app that sends silent pushes. |
| 31 | Subscriptions | One per device, stored in the database and tied to the hub's permanent name (D-36). The app asks for permission from a button, inside the installed app. When the push service reports a subscription dead, the hub deletes it and tells the person that device stopped getting notifications | iPhone rules. Subscriptions copy to the standby with everything else. |
| 32 | Push signing key | One key pair identifies the hub to the push services. It lives in the secrets manager, and both hub machines hold the same pair, like the certificate key (D-37) | Subscriptions keep working after a promote. |
| 33 | When a push cannot be sent | It retries from the task queue with growing waits (D-41) and goes out when the connection returns. The push service is asked to keep a push for a phone that is switched off for up to 24 hours | The reminder is already in the conversation, so nothing is lost. |

### Build order

| # | Choice | Proposal | Why |
| --- | --- | --- | --- |
| 34 | Split M-07 | **Decided (D-61):** the notifier and push (choices 21 to 33) become a new milestone, M-12, built straight after M-01. The scheduler (choices 1 to 20) stays M-07 and is built after M-04, because it reuses the routine task list | The phone ping in D-45 (M-03), approvals (M-05) and spend alerts (M-06) all need push before M-07 as it was ordered (audit MJ-11). |

## Questions for the owner

Asked in chat, one at a time, in this order. Each answer becomes a decision in the spec.

1. Late firings (choice 13). Answered on 19 Dec 2026: D-52.
2. Risky scheduled jobs (choice 17). Answered on 19 Dec 2026: D-53.
3. Quiet hours (choices 22 and 23). Answered on 19 Dec 2026: D-55 and D-59. The default is a starting point to revisit after real use.
4. Household reminders from a shared device (choice 19). Answered on 19 Dec 2026: D-56 and D-57.
5. Reminders for someone else (choice 20). Answered on 19 Dec 2026: D-60.
6. Splitting M-07 (choice 34). Answered on 19 Dec 2026: D-61.

The remaining choices were approved as a set on 19 Dec 2026 (D-62), except choice 4.

## Limits to accept

These come from how phones work, not from a choice above.

- **No internet, no push.** Even on home Wi-Fi a push travels out through the internet and back. The reminder still shows live on any device with Nova open, and the push follows when the connection returns.
- **A web app on an iPhone can only be woken through Apple's push service.** Apple cannot read the content (choice 29).
- **Off the private network, the push still arrives**, because it comes through Apple. Tapping it opens Nova, which shows offline until the private network is back.
- **The phone's own Focus applies on top of Nova's quiet hours.** A reminder set for 6 AM stays silent if the phone's Focus does not allow the Nova app. The fix is on the phone: allow Nova in that Focus.
- **A web push is one banner with the standard sound.** It is not an alarm that rings until stopped. Wake-up alarms stay with the phone's Clock app until there is a native app.
- **A banner cannot be pulled back.** Reading a message on one device marks it seen everywhere, but a banner already on another device's lock screen stays until it is dismissed.

## Data model changes

Approved in the set (D-62) and now in the spec. Names are a starting point, as in the spec.

| Table | Change | Key fields |
| --- | --- | --- |
| schedules | Replaces today's row | owner (a person or the household user), made by (user and device), kind (reminder or job), text, task list, due time or repeat rule with local time and zone, next due, late limit, what it reports, status (active, paused, finished, cancelled) |
| schedule\_firings | New | schedule, due at, fired at, outcome (on time, late, skipped, failed), run. Unique on schedule plus due at |
| push\_subscriptions | New | device, address at the push service, keys, created, last success, ended at |
| messages | Two fields added | kind of notice, pushed at |

## Settings added

Approved in the set (D-62). They are in the Settings table in the spec (D-46).

| Setting | Default | Scope |
| --- | --- | --- |
| Home time zone | The hub's time zone | Per person |
| Quiet hours | Off | Per person |
| Late limit for a scheduled job | 15 minutes | Per person, and per schedule |
| Hide the text on the lock screen | Off | Per person |
| How long the push service keeps an undelivered push | 24 hours | Hub-wide |
| Who a household reminder reaches (D-57) | The shared devices plus every owner and member | Hub-wide |

## What this changes elsewhere, once approved

- C-09 in the spec is rewritten as two halves, and Q-06 is closed (D-62).
- The interim line under C-05 about results waiting in the app until push exists was removed, because push now comes before M-03 (D-61).
- The router needs a built-in target for the scheduler (choice 8). That depends on audit B-1, the next scope.
- The done check for C-04 uses a reminder as its second job. It can only pass once the scheduler exists (audit, minor items).

## Done checks

- "Remind me at 3 to call the dentist" gets an answer that states the time. At 3:00 the message is in the conversation on every open device within 5 seconds, and a push reaches the phone with the app closed.
- Stop the hub across a due time. On restart the reminder arrives marked late, a job more than 15 minutes late is skipped and reported, and neither fires twice.
- Kill the hub between claiming a firing and finishing it. There is exactly one firing row and one delivery.
- Promote the standby with a schedule due. It fires once, from the new hub.
- A repeat at 6:30 stays at 6:30 local time across a daylight saving change.
- With the internet unplugged, a scheduled routine for a local harness still runs, the reminder shows in an open app, and the push goes out on reconnect.
- A scheduled job above the person's level is refused when it is made. Lowering the role later pauses the schedule.
- A destructive job that got its yes when it was scheduled runs at its time with no second question (D-53).
- A person changes their quiet hours, turns them off, and exempts one kind of notice, all in the app (D-55).
- Said to a shared device, "turn off the kitchen lights in 30 minutes" is scheduled and runs. "Delete the old backups on Friday" said to the same device is refused (D-56).
- A household reminder reaches the shared devices and every owner and member by default, and only the shared devices once the setting is narrowed (D-57).
- "Remind Sam at 5 to collect the parcel", said by any person or to a shared device, lands in Sam's conversation, pushes to Sam's devices and names who or which device it came from (D-60).
- With quiet hours on, a For-your-information notice at 2 AM sends no push and appears in the morning summary. A reminder set for 6 AM still pushes.
- No push is ever sent without a visible notification.

## Not verified

- Push to the installed web app on the owner's iPhone. It needs the installed app from M-01 and is tested on the real phone, like passkeys.
- Whether Snooze and Done buttons can show on the notification itself on an iPhone. A 2023 report says only the default action showed. The design does not depend on them: a tap opens the app at the reminder.
- Whether the app can renew a dead subscription by itself or needs a fresh tap.
- That a banner cannot be withdrawn from another device. This is reasoned from the rule against silent pushes, not tested.
- Whether a web push can break through a Focus. Assumed not.
- Push after a promote. The audit reasoned it from the design of the Push API and did not test it. M-09 tests it.
- The declarative format on browsers other than Safari. The service worker fallback covers them.

## Sources

- [Apple: Sending web push notifications in web apps and browsers](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers). Home Screen web apps from iOS 16.4, permission from a gesture, no invisible pushes, outgoing access to `*.push.apple.com`, the 4 KB limit, expired subscriptions.
- [WebKit: Web Push for Web Apps on iOS and iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/). Lock Screen, Notification Center, a paired Apple Watch, Focus.
- [WebKit: Meet Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/). The declarative format and its fallback.
- [WebKit commit: Enforce silent push quota](https://bugs.webkit.org/show_bug.cgi?id=236863). Three silent pushes remove the subscription.
- [RFC 8291: Message Encryption for Web Push](https://www.rfc-editor.org/info/rfc8291). The push service cannot inspect, change or forge a message.
- [RFC 8030: Generic Event Delivery Using HTTP Push](https://datatracker.ietf.org/doc/html/rfc8030). The Web Push protocol.
- [Apple developer forum: notification actions on iOS 16.4](https://developer.apple.com/forums/thread/726793). The report on action buttons.
- RFC 5545 (iCalendar) for repeat rules. Cited by number and not re-read on this date.

## Approval record

| Date | Question | Answer | Decision |
| --- | --- | --- | --- |
| 19 Dec 2026 | 1. Late firings (choice 13) | As proposed: the reminder arrives late and marked, the job is skipped past 15 minutes and the person is told. The two parts about repeats and about grouping late reminders were not asked and stay Proposed | D-52 |
| 19 Dec 2026 | 2. Risky scheduled jobs (choice 17) | Not as proposed. The owner chose the yes at scheduling time, with no second ask when the job comes due. Repeats, edits and the after-run notice were not asked and stay Proposed | D-53 |
| 19 Dec 2026 | Not a listed question. The owner raised it while answering question 2 | A setting that lets risky actions run with no yes. It changes HR-12. Its limits are Proposed | D-54 |
| 19 Dec 2026 | 3. Quiet hours (choices 22 and 23), by voice | Each person sets their own quiet hours, can turn them off, and can turn them off for specific things. On the proposed defaults the owner said "probably", so they stay Proposed | D-55 |
| 19 Dec 2026 | Auto-run limits, by voice | Yes to: off by default, only an owner can turn it on and only for themselves, never on a shared device | D-54 |
| 19 Dec 2026 | 4. Household reminders from a shared device (choice 19), by voice | Not as proposed. The owner rejected the ban on scheduling from a shared device: it can schedule whatever it may do right now. On who a household reminder reaches, the owner asked for a choice, and agreed to the default of the shared devices plus every owner and member | D-56, D-57 |
| 19 Dec 2026 | 3. Quiet hours default (choice 23), typed | "I think so", with two notes: phones have their own notification switches and Focus, and it will take some use to know exactly how it should work. Recorded as the starting default, to revisit after real use | D-59 |
| 19 Dec 2026 | 5. Reminders for someone else (choice 20), typed | Yes to the widened proposal: anyone in the home, from their own device or a shared one, and the reminder says who or which device it came from. The switch for turning off reminders from shared devices was not asked and stays Proposed | D-60 |
| 19 Dec 2026 | 6. Splitting M-07 (choice 34), typed | Yes: push moves up to straight after M-01 as M-12, and reminders and schedules come after M-04 as M-07 | D-61 |
| 19 Dec 2026 | The remaining choices as a set, typed | Yes to all of it as starting defaults, after a ten-line summary of the parts a person would notice. The owner did not go through the choices one by one. Choice 4 was not accepted: the owner asked about sunset and a door opening for people without Home Assistant | D-62, Q-23 |
