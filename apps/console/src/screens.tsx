// The console's screens, as pure views of hub data. Assembled only from
// @nova/design-system components: no class names, no styles of its own
// (src/test/assembly.test.ts checks this). The container (App.tsx) does the
// fetching; these only render what they are given, so every state is
// testable without a browser.

import { ChevronLeft, CircleAlert, CloudOff, Info, LockKeyhole, LogIn, LogOut, Plus, RefreshCw, SquarePen } from "lucide-react";
import {
  Button,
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
  Section,
  SessionList,
  StatePanel,
} from "@nova/design-system";
import type { Fact, OrbState, SendHandler, SessionGroupData } from "@nova/design-system";
import type { ReactNode } from "react";
import type { HubProblem } from "./api.ts";
import type { Conversation } from "./conversation.ts";
import { clock, KIND_WORDS, seatState } from "./view.ts";
import type { Pick, Seat, Session } from "./wire.ts";

const DEV_AUTH = "npm run hub -- --dev-auth";

/** The hub's words as a sentence that can sit before another: capital first, full stop last. */
export function sentence(text: string): string {
  const t = text.trim();
  if (t === "") return t;
  const first = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

function BackLink({ href, label, onClick }: { href: string; label: string; onClick: () => void }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        onClick();
      }}
    >
      <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
      {label}
    </a>
  );
}

/** The surface for a problem that leaves nothing else to show. */
export function ProblemPanel({ problem, what, onRetry }: { problem: HubProblem; what: string; onRetry: () => void }) {
  const retry = (
    <Button icon={RefreshCw} onClick={onRetry}>
      Try again
    </Button>
  );
  if (problem.kind === "offline") {
    return <StatePanel kind="error" icon={CloudOff} title="The hub is not answering" body={`Nova couldn't reach the hub to load ${what}. Check that the hub is running, then try again.`} action={retry} />;
  }
  if (problem.kind === "signed-out") {
    return (
      <StatePanel
        kind="error"
        icon={LockKeyhole}
        title="The hub didn't let this device in"
        body={`${sentence(problem.message)} Sign in again with the token the hub printed when it started.`}
        action={retry}
      />
    );
  }
  return <StatePanel kind="error" icon={CircleAlert} title={`Couldn't load ${what}`} body={`The hub said: ${problem.error.message}`} action={retry} />;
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
}

export function SessionsView({ groups, loading, problem, hasData, onOpen, onNew, onRetry, onSignOut }: SessionsViewProps) {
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
  );
  if (loading) {
    return (
      <>
        {header}
        <StatePanel kind="loading" title="Loading sessions" body="Asking the hub for the sessions on each machine." />
      </>
    );
  }
  if (problem && (!hasData || problem.kind !== "offline")) {
    return (
      <>
        {header}
        <ProblemPanel problem={problem} what="sessions" onRetry={onRetry} />
      </>
    );
  }
  if (count === 0) {
    return (
      <>
        {header}
        {offline ? <OfflineNotice>The hub is not answering. This is the last list this device saw.</OfflineNotice> : null}
        <StatePanel
          kind="empty"
          icon={SquarePen}
          title="No sessions yet"
          body="Start one: name the namespace and project. Nova picks the seat and tells you why."
          action={
            <Button variant="primary" icon={Plus} onClick={onNew}>
              Start a session
            </Button>
          }
        />
      </>
    );
  }
  return (
    <>
      {header}
      {offline ? <OfflineNotice>The hub is not answering. This is the last list this device saw; what is running now is unknown.</OfflineNotice> : null}
      <Page>
        <SessionList groups={groups} onOpen={onOpen} />
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- Chat

export interface ChatViewProps {
  session: Session | null;
  seat: Seat | undefined;
  conversation: Conversation;
  /** Opening the session: its messages are not loaded yet. */
  loading: boolean;
  /** Why opening the session failed. */
  loadProblem: HubProblem | null;
  /** The hub stopped answering (from the regular refresh). */
  hubOffline: boolean;
  /** Why the last delete did not happen. (A send that did not happen is said under the message field, with the text kept.) */
  actionProblem: ActionProblem | null;
  onSend: SendHandler;
  onDelete: (messageId: string) => Promise<unknown>;
  onBack: () => void;
  onNew: () => void;
  onSeat: () => void;
  onRetry: () => void;
  now?: Date;
}

export interface ActionProblem {
  action: "delete";
  problem: HubProblem;
}

export function actionProblemWords({ problem: p }: ActionProblem): string {
  if (p.kind === "offline") return "Not deleted: the hub is not answering.";
  if (p.kind === "signed-out") return `Not deleted: the hub didn't let this device in. ${sentence(p.message)}`;
  return `Not deleted: ${p.error.message}`;
}

/**
 * Why a message was not sent, as the Composer shows it ("Not sent — <reason>").
 * The console does not queue: a message the hub did not store is not sent,
 * and the Composer keeps the text in the field.
 */
export function notSentReason(p: HubProblem): string {
  if (p.kind === "offline") return "the hub is not answering. Your text is still here; send it again once the hub is back.";
  if (p.kind === "signed-out") return "the hub didn't let this device in. Sign in again; your text is kept.";
  return p.error.message;
}

export function ChatView(p: ChatViewProps) {
  const now = p.now ?? new Date();
  const s = p.session;
  const seatLabel = p.seat?.label ?? s?.agent ?? "this seat";
  const machine = s?.machine ?? "";
  const orb: OrbState = p.hubOffline ? "offline" : p.conversation.working ? "working" : "idle";
  const header = (
    <Header
      back={<BackLink href="#sessions" label="Sessions" onClick={p.onBack} />}
      mark={<Orb state={orb} />}
      title={s ? s.project : "Session"}
      meta={s ? `${s.machine} → ${seatLabel} → ${s.project} · ${s.namespace}` : undefined}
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
  if (p.loadProblem || !s) {
    return (
      <>
        {header}
        <ProblemPanel problem={p.loadProblem ?? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found.", retryable: false } }} what="this session" onRetry={p.onRetry} />
      </>
    );
  }
  const c = p.conversation;
  const state = seatState(p.seat, now);
  const failedId = c.failure?.ownerMessageId ?? null;
  const notices = (
    <>
      {p.hubOffline ? <OfflineNotice>The hub is not answering. Showing the messages this device already has; a message can be sent once it is back.</OfflineNotice> : null}
      {p.actionProblem ? (
        <Notice tone={p.actionProblem.problem.kind === "offline" ? "neutral" : "critical"} icon={p.actionProblem.problem.kind === "offline" ? CloudOff : CircleAlert}>
          {actionProblemWords(p.actionProblem)}
        </Notice>
      ) : null}
      {c.failure ? (
        <Notice tone="critical" icon={CircleAlert} action={<Button onClick={p.onSeat}>Why this seat</Button>}>
          {c.failure.error.message}
        </Notice>
      ) : null}
    </>
  );
  const hasContent = c.messages.length > 0 || c.streaming !== null || c.partial !== null;
  return (
    <>
      {header}
      {notices}
      {hasContent ? (
        <MessageList key={s.id}>
          {c.messages.map((m) => (
            <Message
              key={m.id}
              from={m.role === "owner" ? "owner" : "nova"}
              time={clock(m.createdAt, now)}
              dateTime={m.createdAt}
              {...(m.id === failedId ? { note: "Saved · nothing answered" } : {})}
              onDelete={() => p.onDelete(m.id)}
            >
              <Paragraphs text={m.text} />
            </Message>
          ))}
          {c.streaming ? (
            <Message from="nova" time={clock(now.toISOString(), now)} note="Replying">
              <Paragraphs text={c.streaming} />
            </Message>
          ) : null}
          {c.partial ? (
            <Message from="nova" time={clock(c.partial.at, now)} dateTime={c.partial.at} note="Stopped part-way · not saved">
              <Paragraphs text={c.partial.text} />
            </Message>
          ) : null}
        </MessageList>
      ) : (
        <StatePanel kind="empty" icon={SquarePen} title="No messages yet" body={`Write below. ${seatLabel} on ${machine} answers in this session.`} />
      )}
      <Composer placeholder={`Message ${seatLabel}`} hint={`${seatLabel} on ${machine} · ${s.namespace} · ${state.words}`} onSend={p.onSend} draftKey={`session:${s.id}`} />
    </>
  );
}

/** Message text as paragraphs: blank lines split them. */
function Paragraphs({ text }: { text: string }) {
  const parts = text.split(/\n\s*\n/);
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
  onBack: () => void;
  onRetry: () => void;
  now?: Date;
}

export function seatFacts(seat: Seat, now: Date): Fact[] {
  return [
    { label: "Seat", value: seat.label },
    { label: "Kind", value: KIND_WORDS[seat.kind] },
    { label: "Machine", value: seat.machine },
    { label: "Account", value: seat.account },
    { label: "Model", value: seat.models[0] ?? "None listed" },
    { label: "Where data goes", value: seat.location === "local" ? "Stays on your machines" : "Leaves your machines (cloud)" },
    { label: "Now", value: seatState(seat, now).words },
  ];
}

export function SeatView({ session, seat, pickNow, seats, pickProblem, onBack, onRetry, now = new Date() }: SeatViewProps) {
  const label = seat?.label ?? session?.agent ?? "Seat";
  const header = <Header back={<BackLink href={session ? `#session/${session.id}` : "#sessions"} label="Back to the session" onClick={onBack} />} backOnDesktop mark={<Orb />} title={label} meta={session ? `The seat for ${session.project} · ${session.namespace}` : undefined} />;
  if (!session) {
    return (
      <>
        {header}
        <ProblemPanel problem={pickProblem ?? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found.", retryable: false } }} what="this session" onRetry={onRetry} />
      </>
    );
  }
  const labelOf = (id: string) => seats.find((x) => x.id === id)?.label ?? id;
  return (
    <>
      {header}
      <Page width="reading">
        <Section title="Why this seat">
          <Facts items={[{ label: "Picked on " + clock(session.createdAt, now), value: session.seatReason }, { label: "Can it change?", value: "No. A session stays on its seat; to use another seat, start a new session." }]} />
        </Section>
        <Section title="This seat">
          <Facts items={seat ? seatFacts(seat, now) : [{ label: "Seat", value: `${session.seatId} is no longer registered on the hub.` }]} />
        </Section>
        <Section title="If you started a session now" meta={session.namespace}>
          {pickProblem ? (
            <Facts items={[{ label: "Couldn't ask the hub", value: pickProblem.kind === "offline" ? "The hub is not answering." : pickProblem.kind === "signed-out" ? pickProblem.message : pickProblem.error.message }]} />
          ) : pickNow ? (
            <Facts items={[{ label: "Nova would pick", value: pickNow.seatId ? labelOf(pickNow.seatId) : "No seat" }, { label: "Why", value: pickNow.reason }, ...pickNow.considered.filter((c) => c.verdict !== "chosen").map((c) => ({ label: labelOf(c.seatId), value: c.reason }))]} />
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
  /** The picker's choice for the namespace typed so far. */
  pick: Pick | null;
  seats: readonly Seat[];
  /** Why the picker or the create call failed. */
  problem: HubProblem | null;
  submitting: boolean;
  onSubmit: () => void;
  onBack: () => void;
}

export function NewSessionView(p: NewSessionViewProps) {
  const labelOf = (id: string) => p.seats.find((x) => x.id === id)?.label ?? id;
  const seatOf = (id: string) => p.seats.find((x) => x.id === id);
  const chosen = p.pick?.seatId ? seatOf(p.pick.seatId) : undefined;
  const offline = p.problem?.kind === "offline";
  return (
    <>
      <Header back={<BackLink href="#sessions" label="Sessions" onClick={p.onBack} />} mark={<Orb state={offline ? "offline" : "idle"} />} title="Start a session" meta="Nova picks the seat and says why" />
      {offline ? <OfflineNotice>The hub is not answering. A session can be started once it is back.</OfflineNotice> : null}
      {p.problem && !offline ? (
        <Notice tone="critical" icon={CircleAlert}>
          {p.problem.kind === "signed-out" ? p.problem.message : p.problem.kind === "error" ? p.problem.error.message : null}
        </Notice>
      ) : null}
      <Page width="reading">
        <Form
          label="Start a session"
          onSubmit={p.onSubmit}
          actions={
            <Button variant="primary" type="submit" icon={Plus} disabled={p.submitting || !p.pick?.seatId}>
              {p.submitting ? "Starting" : "Start session"}
            </Button>
          }
        >
          <Field label="Namespace" name="namespace" value={p.namespace} onChange={p.onNamespace} hint="Whose work this is, e.g. personal or client/acme." error={p.namespaceError} autoFocus />
          <Field label="Project" name="project" value={p.project} onChange={p.onProject} hint="Lower-case letters, digits and dashes, e.g. general or nova." error={p.projectError} />
          <Section title="Seat">
            {p.pick ? (
              <Facts
                items={[
                  { label: "Nova would pick", value: chosen ? `${chosen.label} on ${chosen.machine}` : p.pick.seatId ? labelOf(p.pick.seatId) : "No seat can take it" },
                  { label: "Why", value: p.pick.reason },
                  ...(chosen ? [{ label: "Now", value: seatState(chosen).words }] : []),
                ]}
              />
            ) : (
              <Facts items={[{ label: "Nova would pick", value: "Type a namespace to see which seat and why." }]} />
            )}
          </Section>
        </Form>
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- Sign in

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
