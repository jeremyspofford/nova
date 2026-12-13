// The console's screens, as pure views of hub data. Assembled only from
// @nova/design-system components: no class names, no styles of its own
// (src/test/assembly.test.ts checks this). The container (App.tsx) does the
// fetching; these only render what they are given, so every state is
// testable without a browser.

import { ArrowRightLeft, CircleAlert, CircleHelp, Clock, CloudOff, FileWarning, Info, LockKeyhole, LogIn, LogOut, MapPinOff, Plus, RefreshCw, SquarePen, Unplug } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  BackLink,
  Button,
  Choices,
  Composer,
  Facts,
  Field,
  Form,
  Header,
  Message,
  MessageList,
  Notice,
  Orb,
  Page,
  ReplyText,
  Section,
  SessionList,
  StatePanel,
} from "@nova/design-system";
import type { ChoiceOption, Fact, OrbState, SendHandler, SessionGroupData } from "@nova/design-system";
import { memo } from "react";
import type { ReactNode } from "react";
import type { HubProblem } from "./api.ts";
import { awayFromHub } from "./auth.ts";
import type { Aside, Conversation } from "./conversation.ts";
import { clock, HIDDEN_SEAT_WORDS, KIND_WORDS, localTimes, seatLabelOf, seatState, sessionSeatState } from "./view.ts";
import type { Pick, Seat, SeatMove, Session, WireError } from "./wire.ts";

export { notSentReason } from "./send.ts";

const DEV_AUTH = "npm run hub -- --dev-auth";

/** The hub's words as a sentence that can sit before another: capital first, full stop last, its times this device's. */
export function sentence(text: string, now?: Date): string {
  const t = localTimes(text.trim(), now);
  if (t === "") return t;
  const first = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** The surface for a problem that leaves nothing else to show. */
export function ProblemPanel({ problem, what, onRetry, notices }: { problem: HubProblem; what: string; onRetry: () => void; notices?: ReactNode }) {
  const retry = (
    <Button icon={RefreshCw} onClick={onRetry}>
      Try again
    </Button>
  );
  if (problem.kind === "offline") {
    return <StatePanel kind="error" icon={CloudOff} title="The hub is not answering" body={`Nova couldn't reach the hub to load ${what}. ${awayFromHub() ? "Check that Tailscale is on here and that the hub is running, then try again." : "Check that the hub is running, then try again."}`} action={retry} notices={notices} />;
  }
  if (problem.kind === "signed-out") {
    return (
      <StatePanel
        kind="error"
        icon={LockKeyhole}
        title="The hub didn't let this device in"
        body={`${sentence(problem.message)} Sign in again with the token the hub printed when it started.`}
        action={retry}
        notices={notices}
      />
    );
  }
  return <StatePanel kind="error" icon={CircleAlert} title={`Couldn't load ${what}`} body={`The hub said: ${problem.error.message}`} action={retry} notices={notices} />;
}

/** In-flow line for a hub that stopped answering while there is still something to show. */
export function OfflineNotice({ children }: { children: ReactNode }) {
  return <Notice icon={CloudOff}>{children}</Notice>;
}

// ---------------------------------------------------------------- Sessions

export interface SessionsViewProps {
  groups: SessionGroupData[];
  /** Nothing loaded yet. */
  loading: boolean;
  /** Why the last refresh failed, if it did. */
  problem: HubProblem | null;
  /** Whether any list was ever loaded (shown, marked as last known, while the hub is offline). */
  hasData: boolean;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRetry: () => void;
  /** Forgets the sign-in token on this device. */
  onSignOut?: () => void;
  /** Signing out would delete unsent text: says so, and asks. */
  signOutAsk?: { onSignOut: () => void; onStay: () => void; /** This is a paired phone: to come back it has to be paired again. */ phone?: boolean } | null;
  /** Session files the hub could not read, so they are not in the list; ids only for the owner. */
  unreadable?: { count: number; ids: readonly string[] };
  /** No seat the hub shows this device has a model connected: a session cannot start. */
  noSeatConnected?: boolean;
}

/** "2 sessions couldn't be read, so they aren't listed: s-1, s-2. The hub's log says why." */
export function unreadableWords(u: { count: number; ids: readonly string[] }): string {
  const one = u.count === 1;
  const ids = u.ids.length > 0 ? `: ${u.ids.join(", ")}` : "";
  return `${u.count} session${one ? "" : "s"} couldn't be read, so ${one ? "it isn't" : "they aren't"} listed${ids}. The hub's log says why.`;
}

export function SessionsView({ groups, loading, problem, hasData, onOpen, onNew, onRetry, onSignOut, signOutAsk, unreadable, noSeatConnected = false }: SessionsViewProps) {
  const count = groups.reduce((n, g) => n + g.sessions.length, 0);
  const offline = problem?.kind === "offline";
  const meta = loading
    ? "Asking the hub"
    : problem && !hasData
      ? "Couldn't load"
      : offline
        ? "Last known list"
        : count === 0
          ? undefined
          : `${count} session${count === 1 ? "" : "s"} on ${groups.length} machine${groups.length === 1 ? "" : "s"}`;
  const header = (
    <>
      <Header
        mark={<Orb state={offline ? "offline" : "idle"} />}
        title="Sessions"
        meta={meta}
        actions={
          <>
            {problem && !hasData ? null : <Button variant="quiet" icon={SquarePen} label="New session" onClick={onNew} />}
            {onSignOut ? <Button variant="quiet" icon={LogOut} label="Sign out of the hub" onClick={onSignOut} /> : null}
          </>
        }
      />
    </>
  );
  // In the screen's scroll region, so however many there are the list keeps its room.
  const leave = signOutAsk ? (
    <Notice
      key="leave"
      icon={LogOut}
      reveal
      action={
        <>
          <Button onClick={signOutAsk.onSignOut}>{signOutAsk.phone ? "Sign out this phone" : "Sign out and delete it"}</Button>
          <Button onClick={signOutAsk.onStay}>Stay signed in</Button>
        </>
      }
    >
      {signOutAsk.phone ? "To sign in again you have to pair this phone again at your desk. Unsent text on it is deleted." : "You have unsent text in this tab. Signing out deletes it."}
    </Notice>
  ) : null;
  if (loading) {
    return (
      <>
        {header}
        <StatePanel kind="loading" title="Loading sessions" body="Asking the hub for the sessions on each machine." notices={leave} />
      </>
    );
  }
  if (problem && (!hasData || problem.kind !== "offline")) {
    return (
      <>
        {header}
        <ProblemPanel problem={problem} what="sessions" onRetry={onRetry} notices={leave} />
      </>
    );
  }
  const unreadableNotice =
    unreadable && unreadable.count > 0 ? (
      <Notice key="unreadable" icon={FileWarning} action={<Button icon={RefreshCw} onClick={onRetry}>Check again</Button>}>
        {unreadableWords(unreadable)}
      </Notice>
    ) : null;
  const noticeItems = [
    leave,
    offline ? <OfflineNotice key="offline">The hub is not answering. This is the last list this device saw{count > 0 ? "; what is running now is unknown" : ""}.</OfflineNotice> : null,
    unreadableNotice,
  ].filter((n) => n !== null);
  const notices = noticeItems.length > 0 ? noticeItems : undefined;
  if (count === 0) {
    return (
      <>
        {header}
        <StatePanel
          kind="empty"
          icon={noSeatConnected && !offline ? Unplug : SquarePen}
          title="No sessions yet"
          body={
            noSeatConnected && !offline
              ? "No model is connected to the hub yet, so a session can't start right now. Start a session shows the hub's reason."
              : "Start one: name the namespace and project. Nova picks the seat and tells you why."
          }
          action={
            <Button variant="primary" icon={Plus} onClick={onNew}>
              Start a session
            </Button>
          }
          notices={notices}
        />
      </>
    );
  }
  return (
    <>
      {header}
      <Page notices={notices}>
        <SessionList groups={groups} onOpen={onOpen} />
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- Chat

export interface ChatViewProps {
  session: Session | null;
  seat: Seat | undefined;
  /** The seats this device may see: names the seats of a move. */
  seats?: readonly Seat[];
  conversation: Conversation;
  /** Opening the session: its messages are not loaded yet. */
  loading: boolean;
  /** Why opening the session failed. */
  loadProblem: HubProblem | null;
  /** The hub stopped answering (from the regular refresh). */
  hubOffline: boolean;
  /** Why the last delete or stop did not happen. (A send that did not happen is said under the message field, with the text kept.) */
  actionProblem: ActionProblem | null;
  /** The last send may have been stored, and the hub can't be asked yet (review 3, B1): said in the conversation, in full. */
  unconfirmedSend?: boolean;
  onSend: SendHandler;
  onDelete: (messageId: string) => Promise<unknown>;
  /** Stops the reply being written; undefined when there is none. */
  onStop?: (() => void) | undefined;
  stopping?: boolean;
  onBack: () => void;
  onNew: () => void;
  onSeat: () => void;
  onRetry: () => void;
  now?: Date;
}

export interface ActionProblem {
  action: "delete" | "stop";
  messageId: string;
  problem: HubProblem;
  /** The hub's answer was lost and it can't be asked: the message may be gone, the reply stopped. */
  unsure?: boolean;
}

export function actionProblemWords({ action, problem: p, unsure }: ActionProblem): string {
  if (action === "stop") {
    if (unsure) return "The hub isn't answering, so it isn't known whether the reply stopped. Nova checks when the hub is back.";
    if (p.kind === "offline") return "Not stopped: the connection to the hub broke first. You can press Stop again.";
    if (p.kind === "signed-out") return `Not stopped: the hub didn't let this device in. ${sentence(p.message)}`;
    return `Not stopped: ${p.error.message}`;
  }
  if (unsure) return "The hub isn't answering, so it isn't known whether the message was deleted. Nova checks when the hub is back.";
  if (p.kind === "offline") return "Not deleted: the connection to the hub broke first. The message is still saved.";
  if (p.kind === "signed-out") return `Not deleted: the hub didn't let this device in. ${sentence(p.message)}`;
  return `Not deleted: ${p.error.message}`;
}

/**
 * Why a message was not sent, as the Composer shows it ("Not sent — <reason>").
 * The console does not queue: a message the hub did not store is not sent,
 * and the Composer keeps the text in the field.
 */
/** The icon of a reply failure. */
function failureIcon(e: WireError): LucideIcon {
  if (e.code === "conflict") return MapPinOff;
  if (e.code === "permission-denied") return LockKeyhole;
  return e.code === "rate-limited" ? Clock : CircleAlert;
}

/** Why a message got no answer: what happened then, in the hub's words, never how things are now (seatTrouble). */
export function failureWords(e: WireError, sentAt: string | undefined, now: Date): string {
  // Not settled yet (the connection was cut): its own words say so.
  if (e.details?.["reply"] !== undefined || sentAt === undefined) return e.message;
  return `Your message from ${clock(sentAt, now)} got no answer. ${sentence(e.message, now)}`;
}

/** Sending the same again can't help, whatever the seat's state: the hub or the seat's machine refused the work itself. */
const REFUSED = new Set(["permission-denied", "invalid-input", "not-found"]);

/** What keeps this session from getting an answer now, from the seat's state as the hub last gave it; null when nothing does. `go`: what the owner can do. */
export function seatTrouble(s: Session, seat: Seat | undefined, seats: readonly Seat[] | undefined, now: Date): { icon: LucideIcon; words: string; go: "seat" | "new" } | null {
  if (s.seatHidden || s.seatId === undefined) return null;
  if (!seat) return seats && seats.length > 0 ? { icon: Unplug, go: "new", words: "This session's seat isn't registered any more, so nothing can answer here." } : null;
  const runs = (where: string) => (where === "local" ? "on your own machines" : "in the cloud");
  if (s.seatLocation !== undefined && s.seatLocation !== seat.location) {
    return { icon: MapPinOff, go: "new", words: `${seat.label} now runs ${runs(seat.location)}; this session began with it ${runs(s.seatLocation)}. Nova doesn't carry a conversation across that change, so nothing can answer here.` };
  }
  if (s.localOnly && seat.location === "cloud") return { icon: LockKeyhole, go: "new", words: `This session is local-only and ${seat.label} runs in the cloud, so nothing can answer here.` };
  const a = seat.availability;
  if (a.state === "usage-limited") return { icon: Clock, go: "seat", words: `${seat.label} is at its usage limit until ${clock(a.until, now)}. A message you send goes to another seat, if one can take it.` };
  if (a.state === "offline") return { icon: Unplug, go: "seat", words: `${seat.label} is offline: ${a.reason}. A message you send is saved, but nothing answers until it is back.` };
  if (!seat.connected) return { icon: Unplug, go: "seat", words: `No model is connected to ${seat.label} yet. A message you send is saved, but nothing answers until one is.` };
  return null;
}

/** The Composer's draft key for a session: the app settles an unconfirmed send through it (settleSend). */
export const draftKeyOf = (sessionId: string) => `session:${sessionId}`;

/** The full story of an unconfirmed send; the composer's own line is kept short (review 3, B4). */
export const UNCONFIRMED_DETAILS =
  "Your last message may already be saved: the connection to the hub broke before the hub said, and it can't be asked right now. Nova checks again when the hub is back and shows the message here if it was saved; until then your text stays in the field.";

/** The note on the owner's message a reply failure is about. */
export function failureNote(e: WireError): string {
  const reply = e.details?.["reply"];
  if (reply === "none-yet") return "Saved · no reply yet";
  if (reply === "unknown") return "Saved · reply not known yet";
  return "Saved · nothing answered";
}

/** The note on an owner's message without a stored reply. Offline, what the hub was doing is not known any more. */
export function asideNote(a: Aside, offline: boolean): string {
  if (a.state === "running") return offline ? "Saved · reply not known yet" : "Saved · replying";
  if (a.state === "deleted") return "Reply deleted";
  if (a.state === "stopped") return "Saved · reply stopped";
  return a.error ? failureNote(a.error) : "Saved · no reply";
}

/** A move to another seat, in words. The hub's reason names both seats; a hidden move names none. */
export function moveWords(m: SeatMove, now?: Date): string {
  if (m.seatHidden) return "This session moved to another seat: its seat hit its usage limit. The seats are not ones this device can see, so they aren't named.";
  // A move the hub gave no reason for is still said, never an empty notice.
  if (m.reason.trim() === "") return "This session moved to another seat: its seat hit its usage limit.";
  return sentence(m.reason, now);
}

export function ChatView(p: ChatViewProps) {
  const now = p.now ?? new Date();
  const s = p.session;
  const seatLabel = s ? seatLabelOf(s, p.seat) : "this seat";
  const hidden = s?.seatHidden === true || (s !== null && s.seatId === undefined);
  const where = s ? (hidden ? seatLabel : `${seatLabel} on ${s.machine ?? "a machine not known"}`) : "";
  const orb: OrbState = p.hubOffline ? "offline" : p.conversation.working ? "working" : "idle";
  const header = (
    <Header
      back={<BackLink href="#sessions" label="Sessions" onClick={p.onBack} />}
      mark={<Orb state={orb} />}
      title={s ? s.project : "Session"}
      meta={s ? `${hidden ? "" : `${s.machine ?? "machine not known"} → `}${seatLabel} → ${s.project} · ${s.namespace}` : undefined}
      actions={
        <>
          {s ? <Button variant="quiet" icon={Info} label="Seat and why it was picked" onClick={p.onSeat} /> : null}
          <Button variant="quiet" icon={SquarePen} label="New session" onClick={p.onNew} />
        </>
      }
    />
  );
  if (p.loading) {
    return (
      <>
        {header}
        <StatePanel kind="loading" title="Opening this session" body="Fetching its messages from the hub." />
      </>
    );
  }
  if (p.loadProblem?.kind === "error" && p.loadProblem.error.code === "unavailable") {
    // A message file the hub could not read: it fails the whole list rather than show one with a gap.
    return (
      <>
        {header}
        <StatePanel
          kind="error"
          icon={FileWarning}
          title="This session's messages couldn't be read"
          body={`The hub said: ${sentence(p.loadProblem.error.message)} If it keeps failing, check this session's folder on the hub.`}
          action={
            <Button icon={RefreshCw} onClick={p.onRetry}>
              Try again
            </Button>
          }
        />
      </>
    );
  }
  if (p.loadProblem || !s) {
    return (
      <>
        {header}
        <ProblemPanel problem={p.loadProblem ?? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found.", retryable: false } }} what="this session" onRetry={p.onRetry} />
      </>
    );
  }
  const c = p.conversation;
  // Its own reply keeps its seat busy: said as that.
  const state = p.stopping ? "Stopping" : c.working && !p.hubOffline ? "Replying" : sessionSeatState(s, p.seat, now, p.hubOffline).words;
  const failedId = c.failure?.ownerMessageId ?? null;
  // Said before anything is sent, rather than let the first message find out; and for as long as it holds.
  const trouble = p.hubOffline ? null : seatTrouble(s, p.seat, p.seats, now);
  const f = c.failure?.error;
  const again = f !== undefined && f.details?.["reply"] === undefined && !REFUSED.has(f.code) && !hidden && !p.hubOffline && !trouble && p.seat !== undefined && !p.seat.busy && !c.working;
  // In the conversation's scroll region, after the messages (review 2, B2): what happened to the last
  // message first (seat moves, the failure), then what holds now (nothing connected, an action that
  // failed, the hub offline), nearest the composer. However many there are, the composer keeps its height.
  const noticeItems = [
    ...c.moves.map((m, i) => (
      <Notice key={`move-${i}`} icon={ArrowRightLeft} action={i === c.moves.length - 1 && !c.failure ? <Button onClick={p.onSeat}>Why this seat</Button> : undefined}>
        {moveWords(m, now)}
      </Notice>
    )),
    f ? (
      <Notice key="failure" icon={failureIcon(f)} action={trouble ? undefined : <Button onClick={p.onSeat}>Why this seat</Button>}>
        {failureWords(f, c.messages.find((m) => m.id === failedId)?.createdAt, now)}
        {again ? ` ${seatLabel} is ready now: send it again for an answer.` : ""}
      </Notice>
    ) : null,
    trouble ? (
      <Notice
        key="seat"
        icon={trouble.icon}
        action={
          trouble.go === "new" ? (
            <Button icon={SquarePen} onClick={p.onNew}>
              Start a new session
            </Button>
          ) : (
            <Button onClick={p.onSeat}>Why this seat</Button>
          )
        }
      >
        {trouble.words}
      </Notice>
    ) : null,
    p.unconfirmedSend ? (
      <Notice key="unconfirmed" icon={CircleHelp}>
        {UNCONFIRMED_DETAILS}
      </Notice>
    ) : null,
    p.actionProblem ? (
      <Notice key="action" tone={p.actionProblem.problem.kind === "offline" ? "neutral" : "critical"} icon={p.actionProblem.problem.kind === "offline" ? CloudOff : CircleAlert}>
        {actionProblemWords(p.actionProblem)}
      </Notice>
    ) : null,
    p.hubOffline ? (
      <OfflineNotice key="offline">The hub is not answering. Showing the messages this device already has; a message can be sent once it is back.</OfflineNotice>
    ) : null,
  ].filter((n) => n !== null);
  const notices = noticeItems.length > 0 ? noticeItems : undefined;
  const hasContent = c.messages.length > 0 || c.streaming !== null || c.partial !== null;
  return (
    <>
      {header}
      {hasContent ? (
        <MessageList key={s.id} notices={notices}>
          {rowsOf(c, p.hubOffline, now).map((r) => (
            <Row {...r} key={r.key} onDelete={p.onDelete} />
          ))}
        </MessageList>
      ) : (
        <StatePanel kind="empty" icon={SquarePen} title="No messages yet" body={`Write below. ${where} answers in this session.`} notices={notices} takeFocus />
      )}
      <Composer placeholder={hidden ? "Message this session" : `Message ${seatLabel}`} hint={`${where} · ${s.namespace} · ${trouble?.go === "new" && p.seat ? "Can't answer in this session" : state}`} onSend={p.onSend} onStop={p.onStop} stopping={p.stopping ?? false} draftKey={draftKeyOf(s.id)} />
    </>
  );
}

interface RowProps {
  text: string;
  from: "owner" | "nova";
  time: string;
  dateTime?: string | undefined;
  note?: string | undefined;
  busy?: boolean;
  /** Nova's text stopped part-way (stopped, cut off, cut short): its unfinished end is not drawn as finished. */
  unfinished?: boolean;
  elsewhere?: boolean;
  /** The stored message to delete. */
  messageId?: string;
}

/**
 * The conversation's messages, in order. A reply keeps its key from its first
 * word to being stored (or cut off), so finishing does not draw it anew: the
 * reader's place and selection in it stay.
 */
function rowsOf(c: Conversation, offline: boolean, now: Date): (RowProps & { key: string })[] {
  const rows: (RowProps & { key: string })[] = [];
  const keys = new Set<string>();
  const add = (key: string, row: RowProps) => {
    keys.add(key);
    rows.push({ ...row, key });
  };
  const failedId = c.failure?.ownerMessageId ?? null;
  for (const m of c.messages) {
    const aside = c.asides?.get(m.id);
    const reply = m.inReplyTo !== undefined ? `reply:${m.inReplyTo}` : m.id;
    add(keys.has(reply) ? m.id : reply, {
      text: m.text,
      from: m.role === "owner" ? "owner" : "nova",
      time: clock(m.createdAt, now),
      dateTime: m.createdAt,
      note: aside ? asideNote(aside, offline) : m.id === failedId && c.failure ? failureNote(c.failure.error) : m.cutShort ? "Cut short · reached its longest reply" : undefined,
      elsewhere: m.role === "owner" && c.sentHere !== undefined && !c.sentHere.has(m.id),
      messageId: m.id,
      ...(m.cutShort ? { unfinished: true } : {}),
    });
    if (aside?.partial) add(`reply:${m.id}`, { text: aside.partial.text, from: "nova", time: clock(aside.partial.at, now), dateTime: aside.partial.at, note: partialNote(aside), unfinished: true });
  }
  if (c.streaming) add(`reply:${c.streamingOf ?? ""}`, { text: c.streaming, from: "nova", time: clock(now.toISOString(), now), note: "Replying", busy: true });
  if (c.partial) add("partial", { text: c.partial.text, from: "nova", time: clock(c.partial.at, now), dateTime: c.partial.at, note: "Stopped part-way · not saved", unfinished: true });
  return rows;
}

/** One message. Drawn again only when something about it changed: a long session is not redrawn for each word of a reply. */
const Row = memo(function Row({ text, from, time, dateTime, note, busy = false, unfinished = false, elsewhere = false, messageId, onDelete }: RowProps & { onDelete: (messageId: string) => Promise<unknown> }) {
  return (
    <Message from={from} time={time} {...(dateTime !== undefined ? { dateTime } : {})} {...(note !== undefined ? { note } : {})} busy={busy} elsewhere={elsewhere} {...(messageId !== undefined ? { onDelete: () => onDelete(messageId) } : {})}>
      {from === "owner" ? <Paragraphs text={text} /> : <ReplyText text={text} streaming={busy} unfinished={unfinished} />}
    </Message>
  );
});

/** The note under the part of a reply that streamed in here before its connection broke, or it failed. */
function partialNote(a: Aside): string {
  if (a.state === "stopped") return "Stopped · not saved, gone on reload";
  if (a.state === "running") return "Cut off here · the hub is still replying";
  return a.error?.details?.["reply"] !== undefined ? "Cut off here" : "Stopped part-way · not saved";
}

/**
 * The owner's message as typed, in plain-text paragraphs: blank lines split them; a single line
 * break stays inside its paragraph and shows (the design system's
 * `.nova-message-body > p` keeps white space), so lists and code-like lines
 * read as written. Never HTML or markdown (Nova's replies: ReplyText).
 */
function Paragraphs({ text }: { text: string }) {
  const parts = text.split(/\n(?:[ \t]*\n)+/);
  return (
    <>
      {parts.map((t, i) => (
        <p key={i}>{t}</p>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- Seat

export interface SeatViewProps {
  session: Session | null;
  seat: Seat | undefined;
  /** What the picker would choose for this namespace now. */
  pickNow: Pick | null;
  seats: readonly Seat[];
  pickProblem: HubProblem | null;
  /** The hub is not answering: the seat's state is not known. */
  hubOffline?: boolean;
  /** The session is still being looked for. */
  loading?: boolean;
  onBack: () => void;
  onRetry: () => void;
  now?: Date;
}

export function seatFacts(seat: Seat, now: Date, offline = false): Fact[] {
  return [
    { label: "Seat", value: seat.label },
    { label: "Kind", value: KIND_WORDS[seat.kind] },
    { label: "Machine", value: seat.machine },
    { label: "Account", value: seat.account },
    { label: "Model", value: seat.models[0] ?? "None listed" },
    { label: "Where data goes", value: seat.location === "local" ? "Stays on your machines" : "Leaves your machines (cloud)" },
    { label: "Now", value: seatState(seat, now, offline).words },
  ];
}

export function SeatView({ session, seat, pickNow, seats, pickProblem, hubOffline = false, loading = false, onBack, onRetry, now = new Date() }: SeatViewProps) {
  const label = session ? seatLabelOf(session, seat) : "Seat";
  const header = <Header back={<BackLink href={session ? `#session/${session.id}` : "#sessions"} label="Back to the session" onClick={onBack} />} backOnDesktop mark={<Orb />} title={label} meta={session ? `The seat for ${session.project} · ${session.namespace}` : undefined} />;
  if (!session) {
    return (
      <>
        {header}
        {loading ? <StatePanel kind="loading" title="Opening this session" body="Asking the hub for its seat." /> : <ProblemPanel problem={pickProblem ?? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found.", retryable: false } }} what="this session" onRetry={onRetry} />}
      </>
    );
  }
  const labelOf = (id: string) => seats.find((x) => x.id === id)?.label ?? id;
  const hidden = session.seatHidden === true || session.seatId === undefined;
  const whereWords = (l: "local" | "cloud") => (l === "local" ? "on your own machines" : "in the cloud");
  const thisSeat: Fact[] = hidden
    ? [
        { label: "Seat", value: `${HIDDEN_SEAT_WORDS}: it isn't usable in the namespaces this device can reach, so the hub doesn't name it, its machine or its model.` },
        ...(session.seatLocation ? [{ label: "Where data goes", value: session.seatLocation === "local" ? "Stays on your machines" : "Leaves your machines (cloud)" }] : []),
      ]
    : seat
      ? [
          ...seatFacts(seat, now, hubOffline),
          ...(session.seatLocation && seat.location !== session.seatLocation
            ? [{ label: "Location changed", value: `This seat ran ${whereWords(session.seatLocation)} when the session recorded it and now runs ${whereWords(seat.location)}. Nova doesn't carry a conversation across that change: start a new session to go on.` }]
            : []),
        ]
      : [{ label: "Seat", value: `${session.seatId} is no longer registered on the hub.` }];
  return (
    <>
      {header}
      <Page width="reading">
        <Section title="Why this seat">
          <Facts
            items={[
              { label: "Picked on " + clock(session.createdAt, now), value: localTimes(session.seatReason, now) },
              { label: "Can it change?", value: "Only on its own: when its seat hits its usage limit, the session moves to another seat that can take it, and the chat says so. To choose a seat yourself, start a new session and choose its seat there." },
              ...(session.localOnly ? [{ label: "Local-only", value: "Yes. This session has used local-only content, so it never goes to a cloud seat." }] : []),
            ]}
          />
        </Section>
        <Section title="This seat">
          <Facts items={thisSeat} />
        </Section>
        <Section title="If you started a session now" meta={session.namespace}>
          {pickProblem ? (
            <Facts items={[{ label: "Couldn't ask the hub", value: pickProblem.kind === "offline" ? "The hub is not answering." : pickProblem.kind === "signed-out" ? pickProblem.message : pickProblem.error.message }]} />
          ) : pickNow ? (
            <Facts items={[{ label: "Nova would pick", value: pickNow.seatId ? labelOf(pickNow.seatId) : "No seat" }, { label: "Why", value: localTimes(pickNow.reason, now) }, ...pickNow.considered.filter((c) => c.verdict !== "chosen").map((c) => ({ label: labelOf(c.seatId), value: localTimes(c.reason, now) }))]} />
          ) : (
            <Facts items={[{ label: "Asking the hub", value: "Checking which seat Nova would pick now." }]} />
          )}
        </Section>
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- New session

export interface NewSessionViewProps {
  namespace: string;
  project: string;
  onNamespace: (v: string) => void;
  onProject: (v: string) => void;
  namespaceError?: string | undefined;
  projectError?: string | undefined;
  /** The picker's own choice for the namespace typed so far ("Let Nova pick"). */
  pick: Pick | null;
  seats: readonly Seat[];
  /** The seat the owner chose; "" lets Nova pick. */
  seatChoice: string;
  onSeatChoice: (seatId: string) => void;
  /** The hub's answer for the chosen seat (`/api/seats?seat=`); null while it is asked, or when Nova picks. */
  seatPick: Pick | null;
  /** Why the picker or the create call failed. */
  problem: HubProblem | null;
  /** The hub's answer to Start was lost: not known yet, not started, or started after all (with the way there). */
  lost?: { state: "unsure" | "not-started" } | { state: "started"; onOpen: () => void } | null;
  submitting: boolean;
  /** No seat the hub shows this device has a model connected. */
  noSeatConnected?: boolean;
  onSubmit: () => void;
  onBack: () => void;
}

/** "Skipped: it is not connected yet." as the reason a seat can't take this: "It is not connected yet." */
const skippedWords = (reason: string, now: Date) => sentence(reason.replace(/^Skipped:\s*/, ""), now);

/** The seat choices: Let Nova pick (with its choice and reason), then every seat this device can see. */
export function seatOptions(p: { pick: Pick | null; seats: readonly Seat[]; seatChoice: string; seatPick: Pick | null; offline?: boolean }, now: Date = new Date()): ChoiceOption[] {
  const seatOf = (id: string) => p.seats.find((x) => x.id === id);
  const named = (id: string) => {
    const s = seatOf(id);
    return s ? `${s.label} on ${s.machine}` : id;
  };
  const auto: ChoiceOption = {
    value: "",
    label: "Let Nova pick",
    // The picker's reason names the seat it chose ("Qwen (local) on dell: ..."); only a reason that doesn't is prefixed.
    detail: p.offline ? "Nova says which seat, and why, once the hub answers." : p.pick ? localTimes(p.pick.seatId && !p.pick.reason.startsWith(named(p.pick.seatId)) ? `${named(p.pick.seatId)}. ${p.pick.reason}` : p.pick.reason, now) : "Type a namespace to see which seat Nova would pick and why.",
    ...(p.pick && !p.pick.seatId && !p.offline ? { unavailable: true } : {}),
  };
  return [
    auto,
    ...p.seats.map((s): ChoiceOption => {
      const considered = p.pick?.considered.find((c) => c.seatId === s.id);
      const refused = p.seatChoice === s.id && p.seatPick?.override?.honoured === false ? localTimes(p.seatPick.override.reason, now) : undefined;
      const skipped = considered?.verdict === "skipped" ? skippedWords(considered.reason, now) : undefined;
      const why = p.offline ? undefined : (refused ?? skipped);
      return {
        value: s.id,
        label: `${s.label} on ${s.machine}`,
        status: seatState(s, now, p.offline),
        ...(why ? { detail: why, unavailable: true } : {}),
      };
    }),
  ];
}

export function NewSessionView(p: NewSessionViewProps) {
  const labelOf = (id: string) => p.seats.find((x) => x.id === id)?.label ?? id;
  const seatOf = (id: string) => p.seats.find((x) => x.id === id);
  const offline = p.problem?.kind === "offline";
  const choosing = p.seatChoice !== "";
  const honoured = choosing && p.seatPick?.override?.honoured === true && p.seatPick.seatId === p.seatChoice;
  const canStart = choosing ? honoured : Boolean(p.pick?.seatId);
  const shown = choosing ? p.seatPick : p.pick;
  const chosen = shown?.seatId ? seatOf(shown.seatId) : undefined;
  let facts: Fact[];
  if (offline) {
    // Why the hub picked a seat ("it is free to take this") was about then.
    const seat = choosing ? seatOf(p.seatChoice) : undefined;
    facts = [...(seat ? [{ label: "You chose", value: `${seat.label} on ${seat.machine}` }] : []), { label: "Now", value: seatState(undefined, undefined, true).words }];
  } else if (choosing) {
    const seat = seatOf(p.seatChoice);
    facts = !p.seatPick
      ? [{ label: "Asking the hub", value: `Checking whether ${seat?.label ?? p.seatChoice} can take this session.` }]
      : honoured
        ? [
            { label: "You chose", value: chosen ? `${chosen.label} on ${chosen.machine}` : labelOf(p.seatChoice) },
            { label: "Why", value: localTimes(p.seatPick.reason) },
            ...(chosen ? [{ label: "Now", value: seatState(chosen).words }] : []),
          ]
        : [
            { label: "Can't start on this seat", value: localTimes(p.seatPick.override?.reason ?? p.seatPick.reason) },
            { label: "Instead", value: "Choose another seat, or let Nova pick." },
          ];
  } else {
    facts = p.pick
      ? [
          { label: "Nova would pick", value: chosen ? `${chosen.label} on ${chosen.machine}` : p.pick.seatId ? labelOf(p.pick.seatId) : "No seat can take it" },
          { label: "Why", value: localTimes(p.pick.reason) },
          ...(chosen ? [{ label: "Now", value: seatState(chosen).words }] : []),
        ]
      : [{ label: "Nova would pick", value: "Type a namespace to see which seat and why." }];
  }
  const unavailable = p.problem?.kind === "error" && p.problem.error.code === "unavailable";
  // In the page's scroll region (review 4, N5): a long refusal never squeezes the form on a phone on its side.
  const notices = [
    offline ? <OfflineNotice key="offline">The hub is not answering. A session can be started once it is back.</OfflineNotice> : null,
    p.noSeatConnected && !offline && !unavailable ? (
      <Notice key="no-seat" icon={Unplug}>
        No model is connected to the hub yet, so a session can't start. What you type here stays; the hub's reason is under Seat.
      </Notice>
    ) : null,
    p.lost?.state === "unsure" ? (
      <Notice key="lost" icon={CircleHelp} reveal>
        The hub didn't answer, so it isn't known whether the session was started. Nova checks when the hub is back.
      </Notice>
    ) : p.lost?.state === "not-started" ? (
      <Notice key="lost" tone="critical" icon={CircleAlert} reveal>
        Not started: the connection to the hub broke first. Your namespace and project are kept.
      </Notice>
    ) : p.lost?.state === "started" ? (
      <Notice key="lost" icon={Info} reveal action={<Button onClick={p.lost.onOpen}>Open it</Button>}>
        The session was started; only the hub's answer was lost.
      </Notice>
    ) : null,
    p.problem?.kind === "error" && unavailable ? (
      <Notice key="problem" tone="critical" icon={Unplug} reveal>
        {`Couldn't start the session. The hub said: ${sentence(p.problem.error.message)} Your namespace and project are kept.`}
      </Notice>
    ) : p.problem && p.problem.kind !== "offline" ? (
      <Notice key="problem" tone="critical" icon={CircleAlert} reveal>
        {p.problem.kind === "signed-out" ? p.problem.message : p.problem.error.message}
      </Notice>
    ) : null,
  ].filter((n) => n !== null);
  return (
    <>
      <Header back={<BackLink href="#sessions" label="Sessions" onClick={p.onBack} />} mark={<Orb state={offline ? "offline" : "idle"} />} title="Start a session" meta="Nova picks the seat and says why, or you choose one" />
      <Page width="reading" notices={notices.length > 0 ? notices : undefined}>
        <Form
          label="Start a session"
          onSubmit={p.onSubmit}
          actions={
            // Not `disabled` while it is asked for: a disabled button loses the keyboard focus for good.
            <Button variant="primary" type="submit" icon={Plus} disabled={!p.submitting && !canStart} aria-disabled={p.submitting || undefined}>
              {p.submitting ? "Starting" : "Start session"}
            </Button>
          }
        >
          <Field label="Namespace" name="namespace" value={p.namespace} onChange={p.onNamespace} hint="Whose work this is, e.g. personal or client/acme." error={p.namespaceError} autoFocus />
          <Field label="Project" name="project" value={p.project} onChange={p.onProject} hint="Lower-case letters, digits and dashes, e.g. general or nova." error={p.projectError} />
          <Section title="Seat">
            <Choices legend="Which seat answers" name="seat" value={p.seatChoice} options={seatOptions({ ...p, offline })} onChange={p.onSeatChoice} />
            <Facts items={facts} />
          </Section>
        </Form>
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- Sign in

/** Nova opened, nobody is signed in, and the hub can't be reached (or isn't yet). */
export function NoHubView({ asking, onRetry }: { asking: boolean; onRetry: () => void }) {
  return (
    <>
      <Header mark={<Orb state={asking ? "idle" : "offline"} />} title="Nova" meta={asking ? "Asking the hub" : "Not connected"} />
      {asking ? (
        <StatePanel kind="loading" title="Looking for the hub" />
      ) : (
        <StatePanel
          kind="error"
          icon={CloudOff}
          title="The hub is not answering"
          body={awayFromHub() ? "Check that Tailscale is on here and that the hub is running. Nova keeps trying." : "Check that the hub is running. Nova keeps trying."}
          action={
            <Button icon={RefreshCw} onClick={onRetry}>
              Try again
            </Button>
          }
        />
      )}
    </>
  );
}

export interface SignInViewProps {
  token: string;
  onToken: (v: string) => void;
  /** Why the token could not be used (shown on the field). */
  error?: string | undefined;
  /** Why the owner is here again: the saved token stopped working. */
  reason?: string | undefined;
  /** The hub did not answer the check. */
  offline: boolean;
  checking: boolean;
  onSubmit: () => void;
}

export function SignInView(p: SignInViewProps) {
  return (
    <>
      <Header mark={<Orb state={p.offline ? "offline" : "idle"} />} title="Sign in to the hub" meta="Development sign-in" />
      {p.offline ? <OfflineNotice>The hub is not answering. Check that it is running, then sign in.</OfflineNotice> : null}
      {p.reason && !p.offline ? (
        <Notice icon={LockKeyhole}>{p.reason}</Notice>
      ) : null}
      <Page width="reading">
        <Form
          label="Sign in to the hub"
          onSubmit={p.onSubmit}
          actions={
            <Button variant="primary" type="submit" icon={LogIn} disabled={p.checking || p.token.trim() === ""}>
              {p.checking ? "Checking" : "Sign in"}
            </Button>
          }
        >
          <Field
            label="Sign-in token"
            name="token"
            type="password"
            value={p.token}
            onChange={p.onToken}
            error={p.error}
            hint={`The hub prints it when it starts with ${DEV_AUTH}, and keeps it in dev-auth-token in its data folder. It changes each time the hub starts.`}
            autoFocus
          />
          <Section title="Where it is kept">
            <Facts
              items={[
                { label: "On this device", value: "In this tab only. Closing the tab forgets it." },
                { label: "Sent to", value: "Only the hub, with each request." },
              ]}
            />
          </Section>
        </Form>
      </Page>
    </>
  );
}
