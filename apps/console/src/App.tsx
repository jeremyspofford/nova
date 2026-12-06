// The console container: routes, polling the hub, opening a session,
// sending and deleting. Everything it shows is rendered by screens.tsx from
// design-system components.

import { Activity, MessageSquare } from "lucide-react";
import { AppShell, clearNotSent, SessionList, settleSend, StatusText } from "@nova/design-system";
import type { Destination, SendResult, Status } from "@nova/design-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { needAnswer, needAnswerWords } from "./activity.ts";
import { ActivityView, RunPage } from "./activity-screens.tsx";
import type { HubClient, HubProblem } from "./api.ts";
import { problemOf } from "./api.ts";
import { cleanToken } from "./auth.ts";
import type { TokenStore } from "./auth.ts";
import { applyChatEvent, emptyConversation, removeMessage } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";
import { ChatView, draftKeyOf, NewSessionView, SeatView, SessionsView, SignInView } from "./screens.tsx";
import { CHECK_FIRST, notAmongSaved, replyEvents, replyTo, SAVED_AFTER_ALL, sendMessage, SIGNED_OUT, storedSend } from "./send.ts";
import type { Unsettled } from "./send.ts";
import type { ActionProblem } from "./screens.tsx";
import { useActivity } from "./use-activity.ts";
import { anySeatConnected, IDENTIFIER, NAMESPACE, sessionGroups } from "./view.ts";
import type { ChatMessage, Health, Pick, Seat, Session } from "./wire.ts";

/** More destinations arrive with their screens (at most five). `waiting`: runs that need the owner's answer. */
const destinationsWith = (waiting: number): Destination[] => [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "activity", label: "Activity", icon: Activity, ...(waiting > 0 ? { badge: { count: waiting, label: needAnswerWords(waiting) } } : {}) },
];

/** How often the session list, seat status and hub health are refreshed. */
const REFRESH_MS = 10_000;

export type Route = { name: "sessions" } | { name: "new" } | { name: "session"; id: string } | { name: "seat"; id: string } | { name: "activity" } | { name: "run"; id: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "new") return { name: "new" };
  if (parts[0] === "activity") return parts[1] ? { name: "run", id: parts[1] } : { name: "activity" };
  if (parts[0] === "session" && parts[1]) return parts[2] === "seat" ? { name: "seat", id: parts[1] } : { name: "session", id: parts[1] };
  return { name: "sessions" };
}

export function routeHash(r: Route): string {
  switch (r.name) {
    case "sessions":
      return "#sessions";
    case "new":
      return "#new";
    case "session":
      return `#session/${encodeURIComponent(r.id)}`;
    case "seat":
      return `#session/${encodeURIComponent(r.id)}/seat`;
    case "activity":
      return "#activity";
    case "run":
      return `#activity/${encodeURIComponent(r.id)}`;
  }
}

interface HubState {
  sessions: Session[] | null;
  /** Session files the hub could not read (not in `sessions`); ids for the owner only. */
  unreadable: { count: number; ids: string[] };
  seats: Seat[];
  health: Health | null;
  problem: HubProblem | null;
}

function useHub(client: HubClient, signedIn: boolean) {
  const [hub, setHub] = useState<HubState>({ sessions: null, unreadable: { count: 0, ids: [] }, seats: [], health: null, problem: null });
  /** Counts the refreshes the hub answered: each one is a moment the hub is reachable. */
  const [answered, setAnswered] = useState(0);
  const refresh = useCallback(async () => {
    if (!signedIn) return;
    try {
      const [health, list, seats] = await Promise.all([client.health(), client.sessions(), client.seats()]);
      setHub({ health, sessions: list.sessions, unreadable: { count: list.unreadable, ids: list.unreadableIds ?? [] }, seats: seats.seats, problem: null });
      setAnswered((n) => n + 1);
    } catch (e) {
      setHub((h) => ({ ...h, problem: problemOf(e) }));
    }
  }, [client, signedIn]);
  useEffect(() => {
    if (!signedIn) {
      setHub({ sessions: null, unreadable: { count: 0, ids: [] }, seats: [], health: null, problem: null });
      return;
    }
    void refresh();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    // The browser says the network is back: ask the hub now rather than at the next tick.
    const onOnline = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    addEventListener("online", onOnline);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("online", onOnline);
    };
  }, [refresh]);
  return { hub, refresh, answered };
}

function hubFooter(hub: HubState): { status: Status; words: string } {
  if (hub.problem?.kind === "offline") return { status: "down", words: "Hub · not answering" };
  if (hub.problem?.kind === "signed-out") return { status: "down", words: "Hub · not signed in" };
  if (!hub.health) return { status: "idle", words: "Hub · checking" };
  if (hub.health.status === "healthy") return { status: "live", words: "Hub · online" };
  if (hub.health.status === "degraded") return { status: "attention", words: "Hub · a service is not healthy" };
  return { status: "down", words: "Hub · unhealthy" };
}

/**
 * An open session: its messages and the reply in progress.
 *
 * Review 3, B1: what the hub could not be asked about yet (a send that may
 * have been stored, a reply that may have been stored) is kept per session
 * (`unsettled`). Each time the hub answers again (`answered`: a refresh the
 * hub answered, which the browser's online event also starts), the open
 * session's messages are asked for and it is settled: the send shown as
 * saved (with its reply, if stored) and taken out of the field, or "Not
 * sent" with the text kept. Opening the session settles it too.
 */
function useSession(client: HubClient, id: string | null, hubUp: boolean, answered: number, onLive: (id: string | null) => void, afterSend: () => void, onProblem: (p: HubProblem) => void) {
  const [conv, setConv] = useState<Conversation>(emptyConversation());
  const [loading, setLoading] = useState(false);
  const [loadProblem, setLoadProblem] = useState<HubProblem | null>(null);
  const [actionProblem, setActionProblem] = useState<ActionProblem | null>(null);
  const [unsettled, setUnsettledState] = useState<ReadonlyMap<string, Unsettled>>(new Map());
  const unsettledRef = useRef(unsettled);
  const setUnsettled = useCallback((sid: string, u: Unsettled | null) => {
    const next = new Map(unsettledRef.current);
    if (u) next.set(sid, u);
    else next.delete(sid);
    unsettledRef.current = next;
    setUnsettledState(next);
  }, []);
  /** A send is in flight in this session: nothing is settled under it. */
  const live = useRef<string | null>(null);
  const current = useRef<string | null>(null);
  current.current = id;
  const shown = useRef<readonly string[]>([]);
  shown.current = conv.messages.map((m) => m.id);

  /** Settles what was unsettled in session `sid` from the hub's list of its messages. Returns the send's stored message, if it was one. */
  const settleWith = useCallback(
    (sid: string, messages: readonly ChatMessage[]): ChatMessage | undefined => {
      const u = unsettledRef.current.get(sid);
      if (!u) return undefined;
      if (u.kind === "send") {
        const mine = storedSend(messages, u.text, u.known);
        if (!mine) {
          setUnsettled(sid, null);
          settleSend(draftKeyOf(sid), { notSent: notAmongSaved(null) });
          return undefined;
        }
        const r = replyEvents(messages, mine.id);
        setUnsettled(sid, r.unsettled);
        if (current.current === sid) setConv((c) => r.events.reduce((x: Conversation, e) => applyChatEvent(x, e), applyChatEvent(c, { type: "owner-message", message: mine })));
        settleSend(draftKeyOf(sid), { saved: SAVED_AFTER_ALL });
        return mine;
      }
      const reply = replyTo(messages, u.ownerId);
      if (reply) {
        setUnsettled(sid, null);
        if (current.current === sid) setConv((c) => ({ ...applyChatEvent(c, { type: "reply", message: reply }), failure: null, partial: null }));
      } else if (current.current === sid) {
        // Asked now: the list proves no reply is stored yet (no longer "couldn't tell").
        const r = replyEvents(messages, u.ownerId);
        setConv((c) => (c.failure?.ownerMessageId === u.ownerId ? r.events.reduce((x: Conversation, e) => applyChatEvent(x, e), c) : c));
      }
      return undefined;
    },
    [setUnsettled],
  );

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setLoadProblem(null);
    setActionProblem(null);
    setConv(emptyConversation());
    try {
      const messages = await client.messages(id);
      if (current.current === id) setConv(emptyConversation(messages));
      // Loaded from the list: a pending reply that is in it now shows by itself; a pending send is settled.
      settleWith(id, messages);
    } catch (e) {
      const p = problemOf(e);
      onProblem(p);
      if (current.current === id) setLoadProblem(p);
    } finally {
      if (current.current === id) setLoading(false);
    }
  }, [client, id, onProblem]);
  useEffect(() => {
    void load();
  }, [load]);
  // The hub came back after opening failed because it was down: try again.
  useEffect(() => {
    if (hubUp && loadProblem?.kind === "offline") void load();
  }, [hubUp, loadProblem, load]);

  // The hub answered again: settle what it couldn't be asked about in the open session.
  const ask = useCallback(
    async (sid: string) => {
      if (!unsettledRef.current.has(sid) || live.current === sid) return;
      try {
        settleWith(sid, await client.messages(sid));
      } catch {
        // Still can't be asked: the next answer tries again.
      }
    },
    [client, settleWith],
  );
  useEffect(() => {
    if (id && answered > 0) void ask(id);
  }, [id, answered, ask]);

  // "sent" once the hub has stored the owner's message; otherwise not sent,
  // with the reason, and the Composer keeps the text. Nothing is queued (send.ts).
  const send = useCallback(
    async (text: string): Promise<SendResult> => {
      if (!id) return { notSent: "no session is open. Your text is still here." };
      // The same words again while the last send is unsettled: ask the hub first; if it can't be
      // asked, warn once ("check first"); sending again after the warning is the owner's call.
      const u = unsettledRef.current.get(id);
      if (u?.kind === "send" && u.text === text && !u.warned) {
        let messages: ChatMessage[] | null = null;
        try {
          messages = await client.messages(id);
        } catch {
          setUnsettled(id, { ...u, warned: true });
          return { unconfirmed: CHECK_FIRST };
        }
        const mine = settleWith(id, messages);
        if (mine) return { saved: SAVED_AFTER_ALL };
      }
      if (u?.kind === "send") setUnsettled(id, null);
      live.current = id;
      return sendMessage(client, id, text, {
        onEvent: (e) => {
          if (current.current === id) setConv((c) => applyChatEvent(c, e));
        },
        onLive: (on) => {
          live.current = on ? id : live.current === id ? null : live.current;
          onLive(on ? id : null);
        },
        onProblem,
        afterSend,
        knownIds: () => shown.current,
        onUnsettled: (next) => setUnsettled(id, next),
      });
    },
    [client, id, onLive, afterSend, onProblem, setUnsettled, settleWith],
  );

  const del = useCallback(
    async (messageId: string) => {
      if (!id) return;
      setActionProblem(null);
      try {
        await client.deleteMessage(id, messageId);
        setConv((c) => removeMessage(c, messageId));
      } catch (e) {
        const p = problemOf(e);
        onProblem(p);
        setActionProblem({ action: "delete", problem: p });
      }
    },
    [client, id, onProblem],
  );

  return { conv, loading, loadProblem, actionProblem, send, del, reload: load, unconfirmedSend: id !== null && unsettled.get(id)?.kind === "send" };
}

type FieldErrors = { namespace?: string | undefined; project?: string | undefined };

function useNewSession(client: HubClient, active: boolean, suggested: string) {
  const [namespace, setNamespace] = useState("");
  const [project, setProject] = useState("");
  const [touched, setTouched] = useState(false);
  const [pick, setPick] = useState<Pick | null>(null);
  // The owner's seat override: "" lets Nova pick. The hub's answer for it comes from its own query.
  const [seatChoice, setSeatChoice] = useState("");
  const [seatPick, setSeatPick] = useState<Pick | null>(null);
  const [problem, setProblem] = useState<HubProblem | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [submitting, setSubmitting] = useState(false);

  // Start from the namespace of the newest session, if there is one.
  useEffect(() => {
    if (active && !touched && suggested) setNamespace(suggested);
  }, [active, touched, suggested]);

  useEffect(() => {
    if (!active) return;
    setPick(null);
    if (!NAMESPACE.test(namespace)) return;
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const r = await client.seats({ namespace });
        if (!stale) {
          setPick(r.pick);
          setProblem(null);
          setFieldErrors((f) => ({ ...f, namespace: undefined }));
        }
      } catch (e) {
        if (stale) return;
        const p = problemOf(e);
        if (p.kind === "error" && (p.error.code === "permission-denied" || p.error.code === "invalid-input")) setFieldErrors((f) => ({ ...f, namespace: p.error.message }));
        else setProblem(p);
      }
    }, 200);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [client, active, namespace]);

  // A seat chosen: ask the hub whether it takes that seat here (seat=), and why not if it doesn't.
  useEffect(() => {
    if (!active) return;
    setSeatPick(null);
    if (seatChoice === "" || !NAMESPACE.test(namespace)) return;
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const r = await client.seats({ namespace, seat: seatChoice });
        if (!stale) setSeatPick(r.pick);
      } catch (e) {
        if (!stale) setProblem(problemOf(e));
      }
    }, 200);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [client, active, namespace, seatChoice]);

  const validate = () => {
    const errors: FieldErrors = {};
    if (!NAMESPACE.test(namespace)) errors.namespace = "Use lower-case words separated by / , e.g. personal or client/acme.";
    if (!IDENTIFIER.test(project)) errors.project = "Use lower-case letters, digits and dashes, e.g. general.";
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const submit = async (): Promise<Session | null> => {
    if (!validate()) return null;
    setSubmitting(true);
    setProblem(null);
    try {
      const r = await client.createSession({ namespace, project, ...(seatChoice ? { seat: seatChoice } : {}) });
      setTouched(false);
      setProject("");
      setSeatChoice("");
      return r.session;
    } catch (e) {
      const p = problemOf(e);
      const issues = p.kind === "error" && Array.isArray(p.error.details?.["issues"]) ? (p.error.details["issues"] as { path: string; message: string }[]) : [];
      if (issues.length > 0) {
        setFieldErrors(Object.fromEntries(issues.map((i) => [i.path.replace(/^\//, ""), i.message])));
      } else setProblem(p);
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  return {
    namespace,
    project,
    setNamespace: (v: string) => {
      setTouched(true);
      setNamespace(v.trim().toLowerCase());
      setFieldErrors((f) => ({ ...f, namespace: undefined }));
    },
    setProject: (v: string) => {
      setProject(v.trim().toLowerCase());
      setFieldErrors((f) => ({ ...f, project: undefined }));
    },
    pick,
    seatChoice,
    setSeatChoice,
    seatPick,
    problem,
    fieldErrors,
    submitting,
    submit,
  };
}

/** Sign-in: the token the owner pasted, checked with the hub before it is kept. */
function useSignIn(client: HubClient, tokens: TokenStore) {
  const [signedIn, setSignedIn] = useState(() => tokens.get() !== null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [reason, setReason] = useState<string | undefined>(undefined);
  const [offline, setOffline] = useState(false);
  const [checking, setChecking] = useState(false);

  const submit = async () => {
    const token = cleanToken(draft);
    if (token === "") return;
    setChecking(true);
    setError(undefined);
    setOffline(false);
    try {
      await client.checkToken(token);
      tokens.set(token);
      // A "Not sent — … Sign in again" line is over now; the text stays in its field.
      clearNotSent(SIGNED_OUT);
      setDraft("");
      setReason(undefined);
      setSignedIn(true);
    } catch (e) {
      const p = problemOf(e);
      if (p.kind === "offline") setOffline(true);
      else if (p.kind === "signed-out") setError("The hub did not accept this token. Copy it again from the hub's output; it changes each time the hub starts.");
      else setError(p.error.message);
    } finally {
      setChecking(false);
    }
  };

  /** Forgets the token. `why` is shown on the sign-in screen. */
  const signOut = useCallback(
    (why?: string) => {
      tokens.clear();
      setReason(why);
      setSignedIn(false);
    },
    [tokens],
  );

  /** Any 401 means the kept token no longer works (the hub restarted, most often). */
  const onProblem = useCallback(
    (p: HubProblem) => {
      if (p.kind === "signed-out" && tokens.get() !== null) signOut("The hub no longer accepts the token this tab had. It makes a new one each time it starts: sign in with the new one.");
    },
    [tokens, signOut],
  );

  return { signedIn, draft, setDraft: (v: string) => (setDraft(v), setError(undefined)), error, reason, offline, checking, submit, signOut, onProblem };
}

function useRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.hash));
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const go = useCallback((r: Route) => {
    const h = routeHash(r);
    if (location.hash !== h) location.hash = h;
    setRoute(r);
  }, []);
  return [route, go];
}

export function App({ client, tokens }: { client: HubClient; tokens: TokenStore }) {
  const [route, go] = useRoute();
  const auth = useSignIn(client, tokens);
  const { hub, refresh, answered } = useHub(client, auth.signedIn);
  const { onProblem } = auth;
  useEffect(() => {
    if (hub.problem) onProblem(hub.problem);
  }, [hub.problem, onProblem]);
  const onActivity = route.name === "activity" || route.name === "run";
  const activity = useActivity(client, auth.signedIn, onActivity, onProblem);
  // Counted only while it is known: a badge is never a guess.
  const waitingForOwner = activity.state.problem || activity.tooOld ? 0 : needAnswer(activity.state.views ?? []);
  const [liveId, setLiveId] = useState<string | null>(null);
  const openId = route.name === "session" || route.name === "seat" ? route.id : null;
  const hubUp = hub.problem === null && hub.sessions !== null;
  const offline = hub.problem?.kind === "offline";
  const session = useSession(client, auth.signedIn && route.name === "session" ? route.id : null, hubUp, answered, setLiveId, refresh, onProblem);
  const suggested = hub.sessions?.[0]?.namespace ?? "";
  const create = useNewSession(client, auth.signedIn && route.name === "new", suggested);

  // The seat page asks the picker what it would choose for this namespace now.
  const [pickNow, setPickNow] = useState<{ pick: Pick | null; problem: HubProblem | null }>({ pick: null, problem: null });
  const openSession = hub.sessions?.find((s) => s.id === openId) ?? null;
  useEffect(() => {
    if (!auth.signedIn || route.name !== "seat" || !openSession) return;
    let stale = false;
    setPickNow({ pick: null, problem: null });
    client.seats({ namespace: openSession.namespace }).then(
      (r) => !stale && setPickNow({ pick: r.pick, problem: null }),
      (e: unknown) => !stale && setPickNow({ pick: null, problem: problemOf(e) }),
    );
    return () => {
      stale = true;
    };
  }, [client, auth.signedIn, route.name, openSession?.namespace]);

  const groups = useMemo(() => sessionGroups(hub.sessions ?? [], hub.seats, { liveId: liveId ?? undefined, offline }), [hub.sessions, hub.seats, liveId, offline]);
  const loadingList = hub.sessions === null && hub.problem === null;
  const footer = auth.signedIn ? hubFooter(activity.state.problem?.kind === "offline" ? { ...hub, problem: activity.state.problem } : hub) : { status: "idle" as Status, words: "Hub · not signed in" };
  const seatOf = (s: Session | null) => (s && s.seatId !== undefined ? hub.seats.find((x) => x.id === s.seatId) : undefined);
  // Known only once the hub answered: the seats it shows this device, none with a model connected.
  const noSeatConnected = hub.sessions !== null && hub.problem === null && !anySeatConnected(hub.seats);
  const open = (id: string) => go({ name: "session", id });

  const sidebarEmpty = !auth.signedIn ? "Sign in to see sessions" : loadingList ? "Loading sessions" : hub.problem && hub.sessions === null ? (hub.problem.kind === "signed-out" ? "Not signed in" : "Couldn't load sessions") : "No sessions yet";

  let main;
  if (!auth.signedIn) {
    main = (
      <SignInView
        token={auth.draft}
        onToken={auth.setDraft}
        error={auth.error}
        reason={auth.reason}
        offline={auth.offline}
        checking={auth.checking}
        onSubmit={() => void auth.submit()}
      />
    );
  } else if (onActivity) {
    const common = {
      state: activity.state,
      tooOld: activity.tooOld,
      seats: hub.seats,
      onOpen: (id: string) => go({ name: "run", id }),
      onControl: activity.store.control,
      onDismiss: activity.store.dismiss,
      onRetry: () => void activity.store.refresh(),
    };
    main =
      route.name === "run" ? (
        <RunPage key={route.id} {...common} id={route.id} onAnswer={activity.store.answer} onBack={() => go({ name: "activity" })} />
      ) : (
        <ActivityView {...common} />
      );
  } else if (route.name === "new") {
    main = (
      <NewSessionView
        namespace={create.namespace}
        project={create.project}
        onNamespace={create.setNamespace}
        onProject={create.setProject}
        namespaceError={create.fieldErrors.namespace}
        projectError={create.fieldErrors.project}
        pick={create.pick}
        seats={hub.seats}
        seatChoice={create.seatChoice}
        onSeatChoice={create.setSeatChoice}
        seatPick={create.seatPick}
        problem={create.problem ?? (offline ? hub.problem : null)}
        submitting={create.submitting}
        noSeatConnected={noSeatConnected}
        onSubmit={async () => {
          const s = await create.submit();
          if (s) {
            await refresh();
            open(s.id);
          }
        }}
        onBack={() => go({ name: "sessions" })}
      />
    );
  } else if (route.name === "session") {
    const waiting = hub.sessions === null && !hub.problem;
    main = (
      <ChatView
        session={openSession}
        seat={seatOf(openSession)}
        seats={hub.seats}
        conversation={session.conv}
        loading={session.loading || waiting}
        loadProblem={session.loadProblem ?? (openSession === null && hub.sessions !== null ? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found on the hub. It may have been started in a namespace this device can't reach.", retryable: false } } : hub.sessions === null ? hub.problem : null)}
        hubOffline={offline && hub.sessions !== null}
        actionProblem={session.actionProblem}
        unconfirmedSend={session.unconfirmedSend}
        onSend={session.send}
        onDelete={session.del}
        onBack={() => go({ name: "sessions" })}
        onNew={() => go({ name: "new" })}
        onSeat={() => go({ name: "seat", id: route.id })}
        onRetry={() => {
          void refresh();
          void session.reload();
        }}
      />
    );
  } else if (route.name === "seat") {
    main = (
      <SeatView
        session={openSession}
        seat={seatOf(openSession)}
        seats={hub.seats}
        pickNow={pickNow.pick}
        pickProblem={pickNow.problem ?? (openSession ? null : hub.problem)}
        onBack={() => go({ name: "session", id: route.id })}
        onRetry={() => void refresh()}
      />
    );
  } else {
    main = (
      <SessionsView
        groups={groups}
        loading={loadingList}
        problem={hub.problem}
        hasData={hub.sessions !== null}
        onOpen={open}
        onNew={() => go({ name: "new" })}
        onRetry={() => void refresh()}
        onSignOut={() => auth.signOut()}
        unreadable={hub.unreadable}
        noSeatConnected={noSeatConnected}
      />
    );
  }

  return (
    <AppShell
      destinations={destinationsWith(waitingForOwner)}
      active={onActivity ? "activity" : "chat"}
      onNavigate={(id) => go({ name: id === "activity" ? "activity" : "sessions" })}
      sidebar={<SessionList groups={groups} selectedId={openId ?? undefined} empty={sidebarEmpty} onOpen={open} fit={{ allHref: "#sessions", onAll: () => go({ name: "sessions" }) }} />}
      footer={
        <StatusText dot status={footer.status}>
          {footer.words}
        </StatusText>
      }
    >
      {main}
    </AppShell>
  );
}
