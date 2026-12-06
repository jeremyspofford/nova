// The Activity view: every background run, what it is doing, how long, what
// it has spent, with pause, resume, stop and answer (spec 13, #48 "Visible
// and killable"). Reference: Things 3 (docs/spec/18). Like screens.tsx, pure
// views of what they are given, assembled only from the design system.

import { ArrowDownUp, CircleAlert, CircleHelp, CirclePause, CirclePlay, CircleStop, CloudOff, LockKeyhole, PowerOff, RefreshCw, SearchX, Waves } from "lucide-react";
import { ActivityList, Actions, BackLink, Button, Composer, ConfirmBar, discardDraft, Facts, focusActivity, Header, keptDraft, Notice, Orb, Page, Prose, Section, StatePanel } from "@nova/design-system";
import type { ActivityRowData, Fact, SendResult } from "@nova/design-system";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { actionWords, allowedActions, childrenOf, duration, groupRuns, holdPlaces, isFinished, kindWords, questionWords, rowLine, runWords, spend, startedByWords, summary } from "./activity.ts";
import type { Family, Places, SeatName } from "./activity.ts";
import { answerKey } from "./activity-store.ts";
import type { ActionNote, ActivityState } from "./activity-store.ts";
import type { HubProblem } from "./api.ts";
import { ProblemPanel, sentence } from "./screens.tsx";
import { clock } from "./view.ts";
import type { RunAction, RunView, Seat } from "./wire.ts";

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
export function noteWords(note: ActionNote): string {
  const not = NOT[note.action];
  if ("notDone" in note) return `${not}: the connection broke, and the hub shows the run as it was. Try again.`;
  const p = note.problem;
  if (p.kind === "offline") return `${not}: the hub is not answering.`;
  if (p.kind === "signed-out") return `${not}: the hub didn't let this device in.`;
  if (p.status === 403) return `${not}: only Nova's owner can pause, resume, stop or answer background work. This sign-in can look, not change.`;
  if (p.status === 404) return `${not}: this run isn't on the hub any more.`;
  if (p.status === 409) return `${not}: the run had already changed. What it is doing now is shown here.`;
  return `${not}. The hub said: ${sentence(p.error.message)}`;
}

function NoteNotice({ note, onDismiss }: { note: ActionNote; onDismiss: () => void }) {
  const forbidden = "problem" in note && note.problem.kind === "error" && note.problem.status === 403;
  return (
    <Notice tone="critical" icon={forbidden ? LockKeyhole : CircleAlert} action={<Button onClick={onDismiss}>Dismiss</Button>}>
      {noteWords(note)}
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

export function ActivityView({ state, tooOld, seats, onOpen, onControl, onDismiss, onRetry, now = new Date() }: ActivityProps) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [shown, setShown] = useState(FINISHED_PAGE);
  const views = state.views ?? [];
  const stale = staleWords(state, tooOld, now);
  const offline = state.problem?.kind === "offline";
  const seat = seatNames(seats);

  // Rows stay where they are while the owner looks; they are sorted again on Sort, and on coming back to the tab.
  const places = useRef<Places | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const resort = () => {
    places.current = null;
    rerender();
  };
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) resort();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, []);
  const held = holdPlaces(groupRuns(views), places.current);
  useLayoutEffect(() => {
    // Nothing is held before there is a list to look at.
    places.current = views.length > 0 ? held.places : null;
  });

  // Keyboard focus stays with a run whose button goes away (stopped, so it moves to Finished).
  const follow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = follow.current;
    if (id === null || (document.activeElement && document.activeElement !== document.body)) return;
    if (!focusActivity(id) || views.some((v) => v.run.id === id && isFinished(v.run))) follow.current = null;
  });

  const other = instead(state, onRetry);
  const meta = noRuntime(state.problem) ? "Not on this hub" : state.views === null ? (state.problem ? "Couldn't load" : "Asking the hub") : stale ? capital(staleMeta(state, now)) : summary(views);
  const sort = held.moved ? <Button variant="quiet" icon={ArrowDownUp} onClick={resort}>Sort</Button> : undefined;
  const header = <Header actions={stale && views.length > 0 ? <RetryButton onRetry={onRetry} /> : sort} mark={<Orb state={offline ? "offline" : !stale && views.some((v) => v.run.status === "running") ? "working" : "idle"} />} title="Activity" meta={<span role="status">{meta}</span>} />;
  if (other) {
    return (
      <>
        {header}
        {other}
      </>
    );
  }
  if (views.length === 0) {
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
    const words = runWords(v, seat, now);
    const op = state.ops.get(run.id);
    const note = state.notes.get(run.id);
    const allowed = allowedActions(run);
    const toggle = allowed.find((a) => a !== "stop");
    const liveChildren = children.filter((c) => !isFinished(c.run)).length;
    const line = op ? (op.phase === "sending" ? DOING[op.action] : ASKED[op.action]) : stale && run.status === "running" ? `Last known: ${rowLine(words)}` : rowLine(words);
    const keep = () => {
      setConfirming(null);
      // After the bar is gone.
      setTimeout(() => document.getElementById(controlId(run.id, "stop"))?.focus(), 0);
    };
    const button = (action: RunAction, onClick: () => void) => (
      <Button id={controlId(run.id, action === "stop" ? "stop" : "toggle")} variant="quiet" icon={ICON[action]} label={`${actionWords(run, action)}: ${shorten(run.goal)}`} disabled={op !== undefined || stale !== null} onClick={onClick} />
    );
    const confirmingThis = confirming === run.id && allowed.includes("stop") && !stale && !op;
    return {
      id: run.id,
      title: run.goal,
      href: `#activity/${encodeURIComponent(run.id)}`,
      status: stale && !isFinished(run) ? "off" : words.status,
      line,
      // Why it waits, or what it asks, may take two lines; only a running run's words keep changing.
      wrapLine: run.status !== "running",
      time: <Elapsed view={v} fetchedAt={state.fetchedAt} frozen={stale !== null} />,
      facts: rowFacts(v, seat, nested),
      ...(allowed.length > 0
        ? {
            actions: (
              <>
                {toggle ? button(toggle, () => void onControl(run.id, toggle)) : null}
                {button("stop", () => setConfirming(run.id))}
              </>
            ),
          }
        : {}),
      ...(confirmingThis
        ? {
            below: (
              <ConfirmBar
                question={stopQuestion(`“${shorten(run.goal)}”`, liveChildren)}
                confirmLabel="Stop for good"
                keepLabel="Keep it going"
                onKeep={keep}
                onConfirm={() => {
                  setConfirming(null);
                  follow.current = run.id;
                  focusActivity(run.id);
                  void onControl(run.id, "stop");
                }}
              />
            ),
          }
        : note
          ? { below: <NoteNotice note={note} onDismiss={() => onDismiss(run.id)} /> }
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
          <Section title={stale ? "Needed your answer" : "Needs your answer"}>
            <ActivityList label="Needs your answer" items={rows(groups.answer)} onOpen={onOpen} />
          </Section>
        ) : null}
        {groups.live.length > 0 ? (
          <Section title={stale ? "Last known" : "Now"}>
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
      </Page>
    </>
  );
}

// ---------------------------------------------------------------- One run

export interface RunPageProps extends ActivityProps {
  id: string;
  onAnswer: (id: string, question: string, text: string) => Promise<SendResult>;
  onBack: () => void;
}

export function RunPage({ id, state, tooOld, seats, onOpen, onControl, onDismiss, onRetry, onAnswer, onBack, now = new Date() }: RunPageProps) {
  const [confirming, setConfirming] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const stale = staleWords(state, tooOld, now);
  const offline = state.problem?.kind === "offline";
  const seat = seatNames(seats);
  const v = state.views?.find((x) => x.run.id === id);
  const words = v ? runWords(v, seat, now) : null;
  const op = state.ops.get(id);
  const title = !words ? "Background run" : op ? (op.phase === "sending" ? DOING[op.action] : ASKED[op.action]) : words.short.split(": ")[0];
  const header = <Header back={<BackLink href="#activity" label="Activity" onClick={onBack} />} backOnDesktop mark={<Orb state={offline ? "offline" : !stale && v?.run.status === "running" ? "working" : "idle"} />} actions={stale && v ? <RetryButton onRetry={onRetry} /> : undefined} title={<span role="status">{title}</span>} meta={!words ? undefined : stale ? <span role="status">{capital(staleMeta(state, now))}</span> : op ? undefined : words.short.includes(": ") ? capital(words.short.slice(words.short.indexOf(": ") + 2)) : undefined} />;
  const parent = v?.run.parentRunId !== undefined ? state.views?.find((x) => x.run.id === v.run.parentRunId) : undefined;
  const key = answerKey(id);
  const parked = v?.run.status === "parked";
  // The field stays while it holds something the owner typed, whatever became of the run.
  const draftKept = keptDraft(key) !== "";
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
            notices={draftKept ? <KeptText text={keptDraft(key)} onDiscard={() => (discardDraft(key), rerender())} /> : undefined}
          />
        )}
      </>
    );
  }
  const { run } = v;
  const note = state.notes.get(id);
  const allowed = allowedActions(run);
  const toggle = allowed.find((a) => a !== "stop");
  const children = childrenOf(state.views ?? [], id);
  const liveChildren = children.filter((c) => !isFinished(c.run)).length;
  const finished = isFinished(run);
  const frozen = stale !== null;

  const notices = [
    note ? <NoteNotice key="note" note={note} onDismiss={() => onDismiss(id)} /> : null,
    answered && !parked && !draftKept ? (
      <Notice key="answered">Your answer reached the run.</Notice>
    ) : null,
    !parked && draftKept && !answering ? <KeptText key="kept" onDiscard={() => (discardDraft(key), rerender())} /> : null,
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

  const facts: Fact[] = [
    ...(parked ? [] : words.long ? [{ label: "Why", value: words.long }] : []),
    ...(words.doing && !parked && !finished ? [{ label: run.status === "running" && !frozen ? "Doing now" : "Last did", value: sentence(words.doing) }] : []),
    { label: finished ? "Took" : "Time so far", value: <Elapsed view={v} fetchedAt={state.fetchedAt} frozen={frozen} /> },
    { label: "Spent", value: spend(v) },
    ...(run.machine ? [{ label: "Machine", value: run.machine }] : []),
    ...(run.seat ? [{ label: "Seat", value: seat(run.seat) }] : []),
    { label: "Kind", value: run.kind === "subagent" && !parent ? "A subagent of a run that isn't listed here" : (kindWords[run.kind] ?? run.kind) },
    ...(run.kind === "subagent" ? [] : [{ label: "Started by", value: startedByWords[run.spawnedBy.kind] ?? run.spawnedBy.kind }]),
    { label: "Started", value: clock(run.createdAt, now) },
    ...(run.finishedAt ? [{ label: "Ended", value: clock(run.finishedAt, now) }] : []),
    { label: "Namespace", value: run.namespace },
  ];

  return (
    <>
      {header}
      <Page width="reading" notices={notices.length > 0 ? notices : undefined}>
        <Prose lead>{run.goal}</Prose>
        {parked && run.parkedQuestion ? (
          <Section title={frozen ? "It asked" : "It asks"}>
            <Prose lead>{questionWords(run.parkedQuestion, seat, now)}</Prose>
          </Section>
        ) : null}
        {finished && words.doing ? (
          <Section title={run.status === "succeeded" ? "Result" : run.status === "failed" ? "Why it ended" : "How it ended"}>
            <Prose>{sentence(words.doing)}</Prose>
          </Section>
        ) : null}
        {allowed.length > 0 ? (
          confirming && !frozen && !op ? (
            <ConfirmBar
              question={stopQuestion("this run", liveChildren)}
              confirmLabel="Stop for good"
              keepLabel="Keep it going"
              onKeep={() => {
                setConfirming(false);
                setTimeout(() => document.getElementById(controlId(id, "stop"))?.focus(), 0);
              }}
              onConfirm={() => {
                setConfirming(false);
                void onControl(id, "stop");
              }}
            />
          ) : (
            <Actions>
              {toggle ? (
                <Button id={controlId(id, "toggle")} icon={ICON[toggle]} disabled={op !== undefined || frozen} onClick={() => void onControl(id, toggle)}>
                  {actionWords(run, toggle)}
                </Button>
              ) : null}
              <Button id={controlId(id, "stop")} icon={CircleStop} disabled={op !== undefined || frozen} onClick={() => setConfirming(true)}>
                Stop
              </Button>
            </Actions>
          )
        ) : null}
        <Section title="Details">
          <Facts items={facts} />
        </Section>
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
      </Page>
      {composer ? (
        <Composer
          placeholder="Your answer"
          hint={parked || answering ? "The run goes on once it has your answer" : "This run isn't waiting for an answer"}
          draftKey={key}
          onDraftChange={() => rerender()}
          {...(parked && run.parkedQuestion !== undefined
            ? {
                onSend: async (text: string) => {
                  setAnswering(true);
                  try {
                    const r = await onAnswer(id, run.parkedQuestion!, text);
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
function KeptText({ onDiscard, text }: { onDiscard: () => void; text?: string }) {
  return (
    <Notice icon={CircleHelp} action={<Button onClick={onDiscard}>Discard my text</Button>}>
      {text !== undefined ? `You had typed an answer for it: “${text}”` : "This run isn't waiting for an answer any more. What you typed is kept below until you discard it."}
    </Notice>
  );
}
