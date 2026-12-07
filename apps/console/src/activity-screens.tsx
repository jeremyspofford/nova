// The Activity view: every background run, what it is doing, how long, what
// it has spent, with pause, resume, stop and answer (spec 13, #48 "Visible
// and killable"). Reference: Things 3 (docs/spec/18). Like screens.tsx, pure
// views of what they are given, assembled only from the design system.

import { ArrowDownUp, CircleAlert, CircleHelp, CirclePause, CirclePlay, CircleStop, CloudOff, LockKeyhole, PowerOff, RefreshCw, SearchX, Waves } from "lucide-react";
import { ActivityList, Actions, BackLink, Button, Composer, ConfirmBar, Facts, focusActivity, Header, keptDraft, Notice, Orb, Page, Prose, Section, StatePanel } from "@nova/design-system";
import type { ActivityRowData, Fact, SendResult } from "@nova/design-system";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { FocusEvent, ReactNode } from "react";
import { actionWords, allowedActions, childrenOf, duration, heldTitle, holdPlaces, isFinished, kindWords, questionWords, rowLine, runWords, spend, startedByWords, summary } from "./activity.ts";
import type { Family, Places, SeatName } from "./activity.ts";
import { answerKey, askedBy } from "./activity-store.ts";
import type { ActionNote, ActivityState, ActivityStore } from "./activity-store.ts";
import type { HubProblem } from "./api.ts";
import { ProblemPanel, sentence } from "./screens.tsx";
import { clock } from "./view.ts";
import type { Run, RunAction, RunView, Seat } from "./wire.ts";

export interface ActivityProps {
  state: ActivityState;
  /** The list is too old to be called current (the device slept). */
  tooOld: boolean;
  /** Names the seats runs use. */
  seats: readonly Seat[];
  onOpen: (id: string) => void;
  onControl: (id: string, action: RunAction) => Promise<void>;
  onDismiss: (id: string) => void;
  onRetry: () => void;
  now?: Date;
}

/** How many finished runs show before "Show older". */
const FINISHED_PAGE = 10;

const seatNames = (seats: readonly Seat[]): SeatName => (id) => seats.find((s) => s.id === id)?.label ?? id;

/** A live run's time so far, counting on from the hub's answer; frozen when that answer is no longer current. */
function Elapsed({ view, fetchedAt, frozen }: { view: RunView; fetchedAt: number; frozen: boolean }) {
  const ticking = !frozen && !isFinished(view.run);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [ticking]);
  return <>{duration(view.elapsedMs + (ticking ? Math.max(0, Date.now() - fetchedAt) : 0))}</>;
}

const DOING: Record<RunAction, string> = { pause: "Pausing", resume: "Resuming", stop: "Stopping" };
const ASKED: Record<RunAction, string> = { pause: "Pause not confirmed yet", resume: "Resume not confirmed yet", stop: "Stop not confirmed yet" };
const NOT: Record<RunAction, string> = { pause: "Not paused", resume: "Not resumed", stop: "Not stopped" };

/** Why a pause, resume or stop did not happen. */
export function noteWords(note: ActionNote, run: Run): string {
  const not = NOT[note.action];
  if ("notDone" in note) {
    const again = allowedActions(run).includes(note.action) ? "Try again." : "The run has changed since.";
    return note.notDone.kind === "error" ? `${not}. The hub said: ${sentence(note.notDone.error.message)} ${again}` : `${not}: the connection broke before the hub did it. ${again}`;
  }
  const p = note.problem;
  if (p.kind === "offline") return `${not}: the hub is not answering.`;
  if (p.kind === "signed-out") return `${not}: the hub didn't let this device in.`;
  if (p.status === 403) return `${not}: only Nova's owner can pause, resume, stop or answer background work. This sign-in can look, not change.`;
  if (p.status === 404) return `${not}: this run isn't on the hub any more.`;
  if (p.status === 409) return `${not}: the run had already changed. What it is doing now is shown here.`;
  return `${not}. The hub said: ${sentence(p.error.message)}`;
}

function NoteNotice({ note, run, onDismiss }: { note: ActionNote; run: Run; onDismiss: () => void }) {
  const forbidden = "problem" in note && note.problem.kind === "error" && note.problem.status === 403;
  return (
    <Notice tone="critical" icon={forbidden ? LockKeyhole : CircleAlert} action={<Button onClick={onDismiss}>Dismiss</Button>}>
      {noteWords(note, run)}
    </Notice>
  );
}

/** Whether what is shown is no longer known to be so, and the words for it. */
function staleWords(state: ActivityState, tooOld: boolean, now: Date): string | null {
  if (state.views === null || (!state.problem && !tooOld)) return null;
  const at = `This is what it said at ${clock(new Date(state.fetchedAt).toISOString(), now)}; what is running now is unknown.`;
  if (!state.problem) return `Checking with the hub. ${at}`;
  if (state.problem.kind === "error") return `The hub couldn't say what is running: ${sentence(state.problem.error.message)} ${at}`;
  return `The hub is not answering. ${at} Work may still be going on.`;
}

/** The same in the header, which never scrolls away: a notice in the page would push every row down as it appears. */
const staleMeta = (state: ActivityState, now: Date) =>
  `last known ${clock(new Date(state.fetchedAt).toISOString(), now)} · ${!state.problem ? "checking with the hub" : state.problem.kind === "error" ? "the hub couldn't say" : "hub not answering"}`;

const RetryButton = ({ onRetry }: { onRetry: () => void }) => <Button variant="quiet" icon={RefreshCw} label="Try again" onClick={onRetry} />;

function StaleNotice({ words, offline, onRetry }: { words: string; offline: boolean; onRetry: () => void }) {
  return (
    <Notice
      icon={offline ? CloudOff : CircleHelp}
      action={
        <Button icon={RefreshCw} onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {words}
    </Notice>
  );
}

const noRuntime = (p: HubProblem | null) => p?.kind === "error" && p.status === 404;

/** What to show instead of runs, when there is nothing to show; null when there is. */
function instead(state: ActivityState, onRetry: () => void): ReactNode | null {
  if (noRuntime(state.problem))
    return <StatePanel kind="empty" icon={PowerOff} title="This hub doesn't run background work" body="Its background agents aren't turned on, so there is nothing to show here. Chat works as usual." action={<Button icon={RefreshCw} onClick={onRetry}>Check again</Button>} />;
  if (state.views !== null) return null;
  if (state.problem) return <ProblemPanel problem={state.problem} what="background work" onRetry={onRetry} />;
  return <StatePanel kind="loading" title="Loading activity" body="Asking the hub what is running." />;
}

const stopQuestion = (what: string, subagents: number) => `Stop ${what}${subagents > 0 ? ` and its ${subagents === 1 ? "subagent" : `${subagents} subagents`}` : ""}? It can't be undone.`;
const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const shorten = (t: string) => (t.length > 80 ? `${t.slice(0, 79).trimEnd()}…` : t);
const ICON = { pause: CirclePause, resume: CirclePlay, stop: CircleStop };
const controlId = (id: string, action: "toggle" | "stop") => `run-${id}-${action}`;

const KIND_SHORT: Record<string, string> = { subagent: "subagent", scheduled: "scheduled", idle: "improvement loop" };
/** "$0.03 of $0.50 · subagent · on dell · Claude (subscription)" */
const rowFacts = (v: RunView, seat: SeatName, nested = false) => [spend(v), nested ? "" : KIND_SHORT[v.run.kind], v.run.machine ? `on ${v.run.machine}` : "", v.run.seat ? seat(v.run.seat) : ""].filter(Boolean).join("\u00a0· ");

// ---------------------------------------------------------------- The list

export function ActivityView({ state, tooOld, seats, onOpen, onControl, onRetry, now = new Date() }: ActivityProps) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [shown, setShown] = useState(FINISHED_PAGE);
  const views = state.views ?? [];
  const stale = staleWords(state, tooOld, now);
  const offline = state.problem?.kind === "offline";
  const seat = seatNames(seats);

  // Rows stay where they are while the owner looks. They are sorted on Sort, and by the first list asked for after the
  // owner opened the view or came back to it: from here on `since` is when that was, until then.
  const places = useRef<Places | null>(null);
  const since = useRef<number | null>(Date.now());
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const resort = () => {
    places.current = null;
    if (!asking) setConfirming(null);
    rerender();
  };
  useEffect(() => {
    const back = () => {
      if (!document.hidden) since.current = Date.now();
    };
    // Before the store hears of it, and asks.
    document.addEventListener("visibilitychange", back, true);
    addEventListener("pageshow", back);
    return () => {
      document.removeEventListener("visibilitychange", back, true);
      removeEventListener("pageshow", back);
    };
  }, []);
  const hands = useHands();
  const asHeld = holdPlaces(views, places.current);
  const due = since.current !== null && state.views !== null && !stale && state.askedAt >= since.current;
  // A stop question whose run can't be stopped any more stays, saying so, until it is closed or the rows are sorted.
  const stoppable = (id: string) => !asHeld.gone.has(id) && views.some((v) => v.run.id === id && allowedActions(v.run).includes("stop"));
  const asking = confirming !== null && stoppable(confirming);
  const sorting = due && !asking && hands.still();
  const held = sorting && asHeld.moved ? holdPlaces(views, null) : asHeld;
  useLayoutEffect(() => {
    // Too old to be current: the device slept.
    if (tooOld) since.current ??= 0;
    if (sorting) {
      since.current = null;
      if (confirming !== null) setConfirming(null);
      if (places.current && (asHeld.moved || confirming !== null)) hands.moved();
    }
    // Nothing is held before there is a list to look at.
    places.current = state.views !== null && held.places.order.size > 0 ? held.places : null;
  });
  useEffect(() => {
    if (!due || sorting) return;
    const t = setInterval(rerender, 250);
    return () => clearInterval(t);
  }, [due, sorting]);

  const lost = useLostFocus((id) => focusActivity(id));

  const other = instead(state, onRetry);
  /** Pauses, resumes and stops that were refused or lost. */
  const failed = views.filter((v) => state.notes.has(v.run.id) && !state.ops.has(v.run.id)).length;
  const meta = noRuntime(state.problem) ? "Not on this hub" : state.views === null ? (state.problem ? "Couldn't load" : "Asking the hub") : stale ? capital(staleMeta(state, now)) : `${failed > 0 ? `${failed} didn't work · ` : ""}${summary(views)}`;
  const sort = held.moved ? <Button variant="quiet" icon={ArrowDownUp} onClick={resort}>{held.groups.added.length > 0 ? "Show new" : "Sort"}</Button> : undefined;
  const header = <Header oneLine actions={stale && state.views !== null && held.places.order.size > 0 ? <RetryButton onRetry={onRetry} /> : sort} mark={<Orb state={offline ? "offline" : !stale && views.some((v) => v.run.status === "running") ? "working" : "idle"} />} title="Activity" meta={<span role="status">{meta}</span>} />;
  if (other) {
    return (
      <>
        {header}
        {other}
      </>
    );
  }
  if (held.places.order.size === 0) {
    return (
      <>
        {header}
        <StatePanel
          kind="empty"
          icon={Waves}
          title={stale ? "Nothing was running" : "Nothing running"}
          body="When Nova works in the background, each job shows here: what it is doing, how long it has taken and what it has spent."
          notices={stale ? <StaleNotice words={stale} offline={offline} onRetry={onRetry} /> : undefined}
        />
      </>
    );
  }

  const row = (v: RunView, children: readonly RunView[], nested = false): ActivityRowData => {
    const { run } = v;
    const gone = held.gone.has(run.id);
    const words = runWords(v, seat, now);
    const op = state.ops.get(run.id);
    const note = state.notes.get(run.id);
    const allowed = gone ? [] : allowedActions(run);
    const toggle = allowed.find((a) => a !== "stop");
    const room = held.places.room.get(run.id)!;
    const liveChildren = views.filter((c) => c.run.parentRunId === run.id && !isFinished(c.run)).length;
    // A refusal is said in the row's own line, so no row moves; its page has the rest.
    const line = gone ? "No longer on the hub" : op ? (op.phase === "sending" ? DOING[op.action] : ASKED[op.action]) : `${note ? `${noteWords(note, run)} ` : ""}${stale && run.status === "running" ? "Last known: " : ""}${rowLine(words)}`;
    const toStop = () => {
      const stop = document.getElementById(controlId(run.id, "stop"));
      if (stop) stop.focus({ preventScroll: true });
      else focusActivity(run.id);
    };
    const button = (action: RunAction, onClick: () => void) => (
      <Button id={controlId(run.id, action === "stop" ? "stop" : "toggle")} variant="quiet" icon={ICON[action]} label={`${actionWords(run, action)}: ${shorten(run.goal)}`} {...lost(run.id)} unavailable={op !== undefined || stale !== null} onClick={onClick} />
    );
    return {
      id: run.id,
      title: run.goal,
      href: `#activity/${encodeURIComponent(run.id)}`,
      status: note && !op && !gone ? "down" : gone || (stale && !isFinished(run)) ? "off" : words.status,
      line,
      // Why it waits, or what it asks, may take two lines; only a running run's words keep changing.
      wrapLine: room.wrap,
      time: <Elapsed view={v} fetchedAt={state.fetchedAt} frozen={stale !== null || gone} />,
      facts: rowFacts(v, seat, nested),
      ...(allowed.length > 0 || room.controls
        ? {
            actions: (
              <>
                {toggle ? button(toggle, () => void onControl(run.id, toggle)) : null}
                {allowed.includes("stop") ? button("stop", () => setConfirming(run.id)) : null}
              </>
            ),
          }
        : {}),
      ...(confirming === run.id
        ? {
            below: (
              <ConfirmBar
                question={stopQuestion(`“${shorten(run.goal)}”`, liveChildren)}
                confirmLabel="Stop for good"
                keepLabel="Keep it going"
                onKeep={() => setConfirming(null)}
                returnFocus={toStop}
                unavailable={op !== undefined || stale !== null}
                ended={asking ? undefined : `“${shorten(run.goal)}” ended. Nothing to stop.`}
                onConfirm={() => {
                  setConfirming(null);
                  void onControl(run.id, "stop");
                }}
              />
            ),
          }
        : {}),
      children: children.map((c) => row(c, [], true)),
    };
  };
  const rows = (families: readonly Family[]) => families.map((f) => row(f.view, f.children));
  const groups = held.groups;
  const older = groups.finished.length - shown;
  return (
    <>
      {header}
      <Page width="reading">
        {groups.answer.length > 0 ? (
          <Section title={stale ? "Needed your answer" : heldTitle("answer", groups.answer, held.now)}>
            <ActivityList label="Needs your answer" items={rows(groups.answer)} onOpen={onOpen} />
          </Section>
        ) : null}
        {groups.live.length > 0 ? (
          <Section title={stale ? "Last known" : heldTitle("live", groups.live, held.now)}>
            <ActivityList label={stale ? "Last known" : "Now"} items={rows(groups.live)} onOpen={onOpen} />
          </Section>
        ) : null}
        {groups.finished.length > 0 ? (
          <Section title="Finished">
            <ActivityList label="Finished" items={rows(groups.finished.slice(0, shown))} onOpen={onOpen} />
            {older > 0 ? (
              <Actions>
                <Button variant="quiet" onClick={() => setShown(shown + FINISHED_PAGE)}>
                  Show older ({older})
                </Button>
              </Actions>
            ) : null}
          </Section>
        ) : null}
        {groups.added.length > 0 ? (
          <Section title="New">
            <ActivityList label="New" items={rows(groups.added)} onOpen={onOpen} />
          </Section>
        ) : null}
      </Page>
    </>
  );
}

/** How long a hand is taken to be busy after its last touch, click, key or scroll; and how soon after rows moved a click was meant for what was there before. */
const HAND_MS = 500;

/** Whether the owner's hands are off the page, so rows may move; and taps already on their way when they did. */
function useHands(): { still: () => boolean; moved: () => void } {
  const at = useRef({ down: false, last: -Infinity, moved: -Infinity });
  useEffect(() => {
    const use = (e: Event) => {
      if (e.type === "touchstart" || e.type === "mousedown") at.current.down = true;
      else if (e.type === "touchend" || e.type === "touchcancel" || e.type === "mouseup") at.current.down = false;
      at.current.last = Date.now();
    };
    const click = (e: Event) => {
      if (Date.now() - at.current.moved >= HAND_MS || !(e.target as Element).closest(".nova-activity")) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const uses = ["touchstart", "touchend", "touchcancel", "mousedown", "mouseup", "keydown", "scroll"];
    for (const t of uses) document.addEventListener(t, use, { capture: true, passive: true });
    document.addEventListener("click", click, true);
    return () => {
      for (const t of uses) document.removeEventListener(t, use, true);
      document.removeEventListener("click", click, true);
    };
  }, []);
  return { still: () => !at.current.down && Date.now() - at.current.last >= HAND_MS, moved: () => void (at.current.moved = Date.now()) };
}

/**
 * Keyboard focus when a control that had it goes away (the run ended while it
 * was being paused): `to` gets it, once. Focus the owner let go of, or moved,
 * stays where they put it.
 */
function useLostFocus(to: (id: string) => void): (id: string) => { onFocus: (e: FocusEvent<HTMLElement>) => void; onBlur: (e: FocusEvent<HTMLElement>) => void } {
  const had = useRef<{ id: string; el: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    if (!had.current || had.current.el.isConnected) return;
    const { id } = had.current;
    had.current = null;
    if (!document.activeElement || document.activeElement === document.body) to(id);
  });
  return (id) => ({
    onFocus: (e) => void (had.current = { id, el: e.currentTarget }),
    onBlur: (e) => {
      const el = e.currentTarget;
      // Later: a browser also says blur for a control it is taking out.
      setTimeout(() => {
        if (had.current?.el === el && el.isConnected && document.activeElement !== el) had.current = null;
      }, 0);
    },
  });
}

// ---------------------------------------------------------------- One run

/** At the page's end: the run's question (or result), and why an action failed. Buttons go to them. */
const QUESTION = "run-question";
const WHY = "run-why";
const goTo = (id: string) => {
  const el = document.getElementById(id);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ block: "start" });
};
const UNSURE: Record<RunAction, string> = { pause: "Pause not confirmed", resume: "Resume not confirmed", stop: "Stop not confirmed" };
const DONE: Record<RunAction, string> = { pause: "paused", resume: "resumed", stop: "stopped" };

export interface RunPageProps extends ActivityProps {
  id: string;
  /** What was typed, the question it belongs to, and sending it. */
  answers: Pick<ActivityStore, "answer" | "draftChanged" | "fits" | "stillFits" | "discard">;
  onBack: () => void;
}

export function RunPage({ id, state, tooOld, seats, onOpen, onControl, onDismiss, onRetry, answers, onBack, now = new Date() }: RunPageProps) {
  const [confirming, setConfirming] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [answering, setAnswering] = useState(false);
  /** The run could be stopped while this page was open: its controls keep their place. */
  const live = useRef(false);
  const order = useRef<string[]>([]);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const stale = staleWords(state, tooOld, now);
  const offline = state.problem?.kind === "offline";
  const seat = seatNames(seats);
  const v = state.views?.find((x) => x.run.id === id);
  const words = v ? runWords(v, seat, now) : null;
  const op = state.ops.get(id);
  const toStop = () => document.getElementById(controlId(id, "stop"))?.focus({ preventScroll: true });
  const lost = useLostFocus(toStop);
  // A failed action is said in the header, which is always in view; the page's end says why.
  const note = v && !op ? state.notes.get(id) : undefined;
  const unsure = v && op?.phase === "unknown" ? op.action : null;
  const title = !words ? "Background run" : op ? (op.phase === "sending" ? DOING : UNSURE)[op.action] : note ? NOT[note.action] : words.short.split(": ")[0];
  const header = <Header oneLine back={<BackLink href="#activity" label="Activity" onClick={onBack} />} backOnDesktop mark={<Orb state={offline ? "offline" : !stale && v?.run.status === "running" ? "working" : "idle"} />} actions={note || unsure ? <Button variant="quiet" {...lost(id)} onClick={() => goTo(WHY)}>Why</Button> : stale && v ? <RetryButton onRetry={onRetry} /> : undefined} title={<span role="status">{title}</span>} meta={!words ? undefined : stale ? <span role="status">{capital(staleMeta(state, now))}</span> : note ? capital(words.short) : !op && words.short.includes(": ") ? capital(words.short.slice(words.short.indexOf(": ") + 2)) : (kindWords[v!.run.kind] ?? v!.run.kind)} />;
  const parent = v?.run.parentRunId !== undefined ? state.views?.find((x) => x.run.id === v.run.parentRunId) : undefined;
  const key = answerKey(id);
  const parked = v?.run.status === "parked";
  // The field stays while it holds something the owner typed, whatever became of the run.
  const draft = keptDraft(key);
  const draftKept = draft !== "";
  const asked = v ? askedBy(v.run) : null;
  /** The text was typed under another question: not sent unless the owner says it answers this one. */
  const unfit = asked !== null && draftKept && !answering && !answers.fits(id, asked);
  const discard = () => (answers.discard(id), rerender());
  const composer = parked || draftKept;

  // The field went away with focus in it (the answer was taken): focus goes to the page's first button, or its title.
  const page = useRef<string | null>(null);
  useEffect(() => {
    if (composer) page.current = "field";
    else if (page.current === "field") {
      page.current = null;
      if (!document.activeElement || document.activeElement === document.body) document.getElementById(controlId(id, "toggle"))?.focus();
    }
  }, [composer, id]);

  // Said once, about the answer just sent: not again when the run asks and is answered elsewhere.
  useEffect(() => {
    if (parked) setAnswered(false);
  }, [parked]);
  const stoppable = v !== undefined && allowedActions(v.run).includes("stop");


  const other = instead(state, onRetry);
  if (other || !v || !words) {
    return (
      <>
        {header}
        {other ?? (
          <StatePanel
            kind="empty"
            icon={SearchX}
            title="This run isn't on the hub"
            body="Finished runs are removed after a while. It may also belong to a part of Nova this device can't see."
            action={<Button onClick={onBack}>See all activity</Button>}
            notices={draftKept ? <KeptText words="You had typed an answer for it. It is kept on this device until you discard it." onDiscard={discard} /> : undefined}
          />
        )}
      </>
    );
  }
  const { run } = v;
  const allowed = allowedActions(run);
  const toggle = allowed.find((a) => a !== "stop");
  if (allowed.length > 0) live.current = true;
  const children = childrenOf(state.views ?? [], id);
  // Subagents stay where they were; a new one comes last.
  for (const c of children) if (!order.current.includes(c.run.id)) order.current.push(c.run.id);
  children.sort((a, b) => order.current.indexOf(a.run.id) - order.current.indexOf(b.run.id));
  const liveChildren = children.filter((c) => !isFinished(c.run)).length;
  const finished = isFinished(run);
  const frozen = stale !== null;

  const notices = [
    note || unsure ? (
      <Section key="why" id={WHY} title="What happened">
        {note ? (
          <NoteNotice
            note={note}
            run={run}
            onDismiss={() => {
              onDismiss(id);
              toStop();
            }}
          />
        ) : (
          <Notice icon={CircleHelp} action={<Button icon={RefreshCw} onClick={onRetry}>Try again</Button>}>
            {`The hub hasn't confirmed it: this run may or may not have been ${DONE[unsure!]}. Nova checks when the hub answers.`}
          </Notice>
        )}
      </Section>
    ) : null,
    answered && !parked && !draftKept ? (
      <Notice key="answered">Your answer reached the run.</Notice>
    ) : null,
    !parked && draftKept && !answering ? <KeptText key="kept" words="This run isn't waiting for an answer any more. What you typed is kept below until you discard it." onDiscard={discard} /> : null,
    unfit && asked ? (
      <Notice
        key="unfit"
        icon={CircleHelp}
        action={
          <Actions>
            <Button onClick={() => answers.stillFits(id, asked)}>It still fits</Button>
            <Button onClick={discard}>Discard my text</Button>
          </Actions>
        }
      >
        This run may be asking something else than when you typed your answer. Read its question; send your text only if it still fits.
      </Notice>
    ) : null,
  ].filter((n) => n !== null);

  /** A related run: no controls here, its own page has them. */
  const plainRow = (c: RunView): ActivityRowData => {
    const w = runWords(c, seat, now);
    const unknown = frozen && !isFinished(c.run);
    return {
      id: c.run.id,
      title: c.run.goal,
      href: `#activity/${encodeURIComponent(c.run.id)}`,
      status: unknown ? "off" : w.status,
      line: unknown ? `Last known: ${rowLine(w)}` : rowLine(w),
      wrapLine: c.run.status !== "running",
      time: <Elapsed view={c} fetchedAt={state.fetchedAt} frozen={frozen} />,
      facts: rowFacts(c, seat),
    };
  };

  // Short, and always the same rows, so none moves as the run changes.
  const facts: Fact[] = [
    { label: finished ? "Took" : "Time so far", value: <><Elapsed view={v} fetchedAt={state.fetchedAt} frozen={frozen} />{run.finishedAt ? `, ended ${clock(run.finishedAt, now)}` : ""}</> },
    { label: "Spent", value: spend(v) },
    { label: "Runs on", value: [run.machine ?? "Not chosen yet", run.seat ? seat(run.seat) : ""].filter(Boolean).join(" · ") },
    {
      label: "Started",
      value: [
        `${clock(run.createdAt, now)}${run.kind === "subagent" ? "" : ` by ${(startedByWords[run.spawnedBy.kind] ?? run.spawnedBy.kind).replace(/^A/, "a")}`}`,
        run.kind === "subagent" && !parent ? "A subagent of a run that isn't listed here" : (kindWords[run.kind] ?? run.kind),
        run.namespace,
      ].join(" · "),
    },
  ];

  // How it is with the run now: last on the page, with all else that comes and goes, so nothing moves.
  const lately: Fact[] =
    parked || finished
      ? []
      : [
          ...(words.long ? [{ label: "Why", value: words.long }] : []),
          ...(words.doing ? [{ label: run.status === "running" && !frozen ? "Doing now" : "Last did", value: sentence(words.doing) }] : []),
        ];
  const said =
    parked && run.parkedQuestion
      ? { title: frozen ? "It asked" : "It asks", text: questionWords(run.parkedQuestion, seat, now) }
      : finished && words.doing
        ? { title: run.status === "succeeded" ? "Result" : run.status === "failed" ? "Why it ended" : "How it ended", text: sentence(words.doing) }
        : null;

  return (
    <>
      {header}
      <Page width="reading">
        {live.current ? (
          <Actions>
            <Button id={controlId(id, "stop")} icon={CircleStop} unavailable={op !== undefined || frozen || !stoppable} onClick={() => setConfirming(true)}>
              Stop
            </Button>
            {toggle ? (
              <Button id={controlId(id, "toggle")} icon={ICON[toggle]} {...lost(id)} unavailable={op !== undefined || frozen} onClick={() => void onControl(id, toggle)}>
                {actionWords(run, toggle)}
              </Button>
            ) : null}
            {parked && said ? <Button onClick={() => goTo(QUESTION)}>Read the question</Button> : null}
          </Actions>
        ) : null}
        {confirming ? (
          <ConfirmBar
            unavailable={op !== undefined || frozen}
            question={stopQuestion("this run", liveChildren)}
            ended={stoppable ? undefined : "This run ended. Nothing to stop."}
            confirmLabel="Stop for good"
            keepLabel="Keep it going"
            onKeep={() => setConfirming(false)}
            returnFocus={toStop}
            onConfirm={() => {
              setConfirming(false);
              void onControl(id, "stop");
            }}
          />
        ) : null}
        <Prose lead>{run.goal}</Prose>
        <Facts compact items={facts} />
        {parent ? (
          <Section title="Part of">
            <ActivityList label="Part of" items={[plainRow(parent)]} onOpen={onOpen} />
          </Section>
        ) : null}
        {children.length > 0 ? (
          <Section title="Its subagents">
            <ActivityList label="Its subagents" items={children.map(plainRow)} onOpen={onOpen} />
          </Section>
        ) : null}
        {said ? (
          <Section id={QUESTION} title={said.title}>
            <Prose lead={parked}>{said.text}</Prose>
          </Section>
        ) : lately.length > 0 ? (
          <Facts items={lately} />
        ) : null}
        {notices}
      </Page>
      {composer ? (
        <Composer
          placeholder="Your answer"
          hint={unfit ? "Say above whether your text still fits" : parked || answering ? "The run goes on once it has your answer" : "This run isn't waiting for an answer"}
          draftKey={key}
          onDraftChange={(text) => {
            answers.draftChanged(id, draft, text, asked);
            rerender();
          }}
          {...(asked !== null && !unfit
            ? {
                onSend: async (text: string) => {
                  setAnswering(true);
                  try {
                    const r = await answers.answer(id, text);
                    setAnswered(r === "sent");
                    return r;
                  } finally {
                    // After the Composer has taken the sent text out.
                    setTimeout(() => setAnswering(false), 0);
                  }
                },
              }
            : {})}
        />
      ) : null}
    </>
  );
}

/** The run no longer takes an answer, and the owner had typed one: it is kept until they say otherwise. */
function KeptText({ words, onDiscard }: { words: string; onDiscard: () => void }) {
  return (
    <Notice icon={CircleHelp} action={<Button onClick={onDiscard}>Discard my text</Button>}>
      {words}
    </Notice>
  );
}
