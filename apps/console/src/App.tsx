// The console container: routes, polling the hub, opening a session,
// sending and deleting. Everything it shows is rendered by screens.tsx from
// design-system components.

import { Activity, MessageSquare, RefreshCw, Smartphone } from "lucide-react";
import { AppShell, Button, clearDrafts, clearNotSent, Notice, SessionList, StatusText, unsentDrafts } from "@nova/design-system";
import type { Destination, SendResult, Status } from "@nova/design-system";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { needAnswer, needAnswerWords } from "./activity.ts";
import { ActivityView, RunPage } from "./activity-screens.tsx";
import type { HubClient, HubProblem, PhonesClient } from "./api.ts";
import { problemOf } from "./api.ts";
import type { AppUpdate } from "./app-update.ts";
import { awayFromHub, cleanToken } from "./auth.ts";
import type { TokenStore } from "./auth.ts";
import { ChatSessions } from "./chat-sessions.ts";
import type { Phone, PhoneState } from "./phone.ts";
import { AddPhonePage, PhonesPage } from "./phones.tsx";
import { PairView, PhoneWaitingView } from "./phone-screens.tsx";
import { ChatView, NewSessionView, NoHubView, SeatView, SessionsView, SignInView } from "./screens.tsx";
import { busyCause, newSendId, SIGNED_OUT } from "./send.ts";
import { useActivity } from "./use-activity.ts";
import { anySeatConnected, IDENTIFIER, NAMESPACE, sessionGroups, withBusy } from "./view.ts";
import type { Health, Pick, Seat, Session } from "./wire.ts";

/** More destinations arrive with their screens (at most five). `waiting`: runs that need the owner's answer. */
const destinationsWith = (waiting: number, phones: boolean): Destination[] => [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "activity", label: "Activity", icon: Activity, ...(waiting > 0 ? { badge: { count: waiting, label: needAnswerWords(waiting) } } : {}) },
  ...(phones ? [{ id: "phones", label: "Phones", icon: Smartphone }] : []),
];

/** How often the session list, seat status and hub health are refreshed. */
const REFRESH_MS = 10_000;
/** How often the open session is asked for while the hub writes a reply that no stream here brings. */
const WAITING_MS = 3000;
/** How soon a question that failed is asked again. */
const RETRY_MS = 3000;
/** How long an app that just opened waits for the hub before it says the hub is not answering. */
const REACH_MS = 5000;

export type Route = { name: "sessions" } | { name: "new" } | { name: "session"; id: string } | { name: "seat"; id: string } | { name: "activity" } | { name: "run"; id: string } | { name: "phones" } | { name: "add-phone" };

export function parseRoute(hash: string): Route {
  let parts: string[];
  try {
    parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return { name: "sessions" }; // Not an address the console makes.
  }
  if (parts[0] === "new") return { name: "new" };
  if (parts[0] === "activity") return parts[1] ? { name: "run", id: parts[1] } : { name: "activity" };
  if (parts[0] === "phones") return { name: parts[1] === "add" ? "add-phone" : "phones" };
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
    case "phones":
      return "#phones";
    case "add-phone":
      return "#phones/add";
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
  /** The newest refresh the hub answered, by its number (0: none yet): each one is a moment the hub is reachable. */
  const [answered, setAnswered] = useState(0);
  /** Refreshes asked for, and the newest that ended: one that ends after a newer one is old news. */
  const turn = useRef({ asked: 0, ended: 0 });
  /** Sessions started here that no list asked for since has had the chance to hold. */
  const added = useRef<{ after: number; session: Session }[]>([]);
  const refresh = useCallback(async () => {
    if (!signedIn) return;
    const n = ++turn.current.asked;
    const old = () => n < turn.current.ended || ((turn.current.ended = n), false);
    try {
      const [health, list, seats] = await Promise.all([client.health(), client.sessions(), client.seats()]);
      if (old()) return;
      added.current = added.current.filter((a) => a.after >= n && !list.sessions.some((s) => s.id === a.session.id));
      setHub({ health, sessions: [...added.current.map((a) => a.session), ...list.sessions], unreadable: { count: list.unreadable, ids: list.unreadableIds ?? [] }, seats: seats.seats, problem: null });
      setAnswered(n);
    } catch (e) {
      if (!old()) setHub((h) => ({ ...h, problem: problemOf(e) }));
    }
  }, [client, signedIn]);
  /** A session the hub just started: in the list at once, whatever becomes of the next refresh. */
  const add = useCallback((session: Session) => {
    added.current.push({ after: turn.current.asked, session });
    setHub((h) => ({ ...h, sessions: [session, ...(h.sessions ?? []).filter((s) => s.id !== session.id)] }));
  }, []);
  useEffect(() => {
    if (!signedIn) {
      turn.current.ended = ++turn.current.asked;
      added.current = [];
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
  /** The newest refresh asked for: one the hub answers with a higher number was asked after now. */
  const asked = useCallback(() => turn.current.asked, []);
  return { hub, refresh, add, answered, asked };
}

function hubFooter(hub: HubState): { status: Status; words: string } {
  if (hub.problem?.kind === "offline") return { status: "down", words: "Hub · not answering" };
  if (hub.problem?.kind === "signed-out") return { status: "down", words: "Hub · not signed in" };
  if (!hub.health) return { status: "idle", words: "Hub · checking" };
  if (hub.health.status === "healthy") return { status: "live", words: "Hub · online" };
  if (hub.health.status === "degraded") return { status: "attention", words: "Hub · a service is not healthy" };
  if (hub.health.status === "unknown") return { status: "attention", words: "Hub · health not known" };
  return { status: "down", words: "Hub · unhealthy" };
}

/**
 * The open session (null: none is). The sessions themselves are kept in
 * ChatSessions, whatever is on screen: this only says which one to keep fresh.
 */
function useSession(client: HubClient, id: string | null, answered: number, afterSend: () => void, onProblem: (p: HubProblem) => void) {
  const [chats] = useState(() => new ChatSessions(client));
  useLayoutEffect(() => {
    chats.afterSend = afterSend;
    chats.onProblem = onProblem;
  });
  useSyncExternalStore(chats.subscribe, chats.version);
  const reload = useCallback(() => (id ? chats.load(id) : Promise.resolve()), [chats, id]);
  useEffect(() => {
    void reload();
  }, [reload]);
  // Every refresh the hub answers: the open session as it is now, whatever was believed about it.
  useEffect(() => {
    if (id && answered > 0) void chats.ask(id);
  }, [chats, id, answered]);
  const waiting = id !== null && chats.waiting(id);
  useEffect(() => {
    if (!id || !waiting) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void chats.ask(id);
    }, WAITING_MS);
    return () => clearInterval(t);
  }, [chats, id, waiting]);
  const send = useCallback(async (text: string): Promise<SendResult> => (id ? chats.send(id, text) : { notSent: "no session is open. Your text is still here." }), [chats, id]);
  const del = useCallback(async (messageId: string) => (id ? chats.deleteMessage(id, messageId) : undefined), [chats, id]);
  const stop = useCallback(() => void (id && chats.stop(id)), [chats, id]);
  const view = chats.view(id);
  // The open session's reply may be one only the hub hears.
  const heard = chats.live;
  const working = id !== null && view.conv.working;
  const live = useMemo(() => (working && !heard.has(id!) ? new Set([...heard, id!]) : heard), [heard, working, id]);
  return { ...view, stopIs: view.stop, stop, send, del, reload, live, forget: chats.forget, unsent: () => chats.unsent() };
}

type FieldErrors = { namespace?: string | undefined; project?: string | undefined };

/**
 * The picker's answer (`null`: nothing to ask). Asked again at every refresh
 * the hub answers, and soon after a failure; what it last said stays until the
 * hub says otherwise, so asking again is never seen.
 */
function usePick(client: HubClient, query: { namespace: string; seat?: string } | null, answered: number, debounceMs = 0): { pick: Pick | null; problem: HubProblem | null; /** `answered` when it was asked. */ at: number } {
  const [state, setState] = useState<{ key: string; pick: Pick | null; problem: HubProblem | null; at: number }>({ key: "", pick: null, problem: null, at: 0 });
  const key = query ? JSON.stringify([query.namespace, query.seat ?? null]) : "";
  useEffect(() => {
    if (key === "") return;
    const [namespace, seat] = JSON.parse(key) as [string, string | null];
    let stale = false;
    let t: ReturnType<typeof setTimeout>;
    const ask = async () => {
      try {
        const r = await client.seats({ namespace, ...(seat !== null ? { seat } : {}) });
        if (!stale) setState({ key, pick: r.pick, problem: null, at: answered });
      } catch (e) {
        if (stale) return;
        const problem = problemOf(e);
        setState((s) => ({ key, pick: s.key === key && problem.kind === "offline" ? s.pick : null, problem, at: answered }));
        t = setTimeout(ask, RETRY_MS);
      }
    };
    t = setTimeout(ask, debounceMs);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [client, key, answered, debounceMs]);
  return state.key === key && key !== "" ? state : { pick: null, problem: null, at: 0 };
}

type Lost = { startId: string; words: string; known: ReadonlySet<string>; since: number };

function useNewSession(client: HubClient, active: boolean, suggested: string, { answered, asked }: { answered: number; asked: () => number }, sessions: readonly Session[] | null) {
  const [namespace, setNamespace] = useState("");
  const [project, setProject] = useState("");
  // The owner's seat override: "" lets Nova pick. The hub's answer for it comes from its own query.
  const [seatChoice, setSeatChoice] = useState("");
  /** Why the last Start was refused. */
  const [refused, setRefused] = useState<{ problem: HubProblem; since: number } | null>(null);
  /** The last Start's answer was lost. Whether it was started is read off the hub's list, at every refresh. */
  const [lost, setLost] = useState<Lost | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const valid = active && NAMESPACE.test(namespace);
  const auto = usePick(client, valid ? { namespace } : null, answered, 200);
  const chosen = usePick(client, valid && seatChoice !== "" ? { namespace, seat: seatChoice } : null, answered, 200);

  // Start from the namespace of the newest session, if there is one; never over one that is there.
  const suggest = useRef(true);
  useEffect(() => {
    if (active && suggest.current && suggested) {
      suggest.current = false;
      setNamespace((n) => n || suggested);
    }
  }, [active, suggested]);

  const over = useCallback(() => {
    setRefused(null);
    setLost(null);
  }, []);
  useEffect(() => {
    if (!active) over();
  }, [active, over]);
  // Refused because no seat could take it, and asked since, one can: the refusal is over.
  const current = seatChoice === "" ? auto : chosen;
  const canNow = current.pick?.seatId != null && (seatChoice === "" || current.pick.override?.honoured === true);
  const refusal = refused && !(refused.problem.kind === "error" && refused.problem.error.code === "unavailable" && canNow && current.at > refused.since) ? refused.problem : null;

  const validate = () => {
    const errors: FieldErrors = {};
    if (!NAMESPACE.test(namespace)) errors.namespace = "Use lower-case words separated by / , e.g. personal or client/acme.";
    if (!IDENTIFIER.test(project)) errors.project = "Use lower-case letters, digits and dashes, e.g. general.";
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const submit = async (): Promise<Session | null> => {
    if (!validate()) return null;
    const input = { namespace, project, ...(seatChoice ? { seat: seatChoice } : {}) };
    const words = JSON.stringify(input);
    // The same again after a lost answer is the same Start: the hub starts it once.
    const startId = lost?.words === words ? lost.startId : newSendId();
    const known = lost?.words === words ? lost.known : new Set(sessions?.map((x) => x.id));
    setSubmitting(true);
    over();
    try {
      const r = await client.createSession({ ...input, startId });
      setProject("");
      setSeatChoice("");
      return r.session;
    } catch (e) {
      const p = problemOf(e);
      const issues = p.kind === "error" && Array.isArray(p.error.details?.["issues"]) ? (p.error.details["issues"] as { path: string; message: string }[]) : [];
      if (issues.length > 0) {
        setFieldErrors(Object.fromEntries(issues.map((i) => [i.path.replace(/^\//, ""), i.message])));
      } else if (p.kind === "offline" || (p.kind === "error" && (p.error.code === "upstream-error" || p.status === 0 || (p.status >= 500 && p.status !== 503)))) setLost({ startId, words, known, since: asked() });
      else setRefused({ problem: p, since: asked() });
      return null;
    } finally {
      setSubmitting(false);
    }
  };

  // The namespace the hub refuses is said at its field; anything else is a notice.
  const askProblem = auto.problem ?? chosen.problem;
  const atField = askProblem?.kind === "error" && (askProblem.error.code === "permission-denied" || askProblem.error.code === "invalid-input") ? askProblem.error.message : undefined;
  const found = lost ? sessions?.find((x) => !lost.known.has(x.id) && x.namespace === namespace && x.project === project) : undefined;
  return {
    namespace,
    project,
    setNamespace: (v: string) => {
      suggest.current = false;
      over();
      setNamespace(v.trim().toLowerCase());
      setFieldErrors((f) => ({ ...f, namespace: undefined }));
    },
    setProject: (v: string) => {
      over();
      setProject(v.trim().toLowerCase());
      setFieldErrors((f) => ({ ...f, project: undefined }));
    },
    pick: auto.pick,
    seatChoice,
    setSeatChoice: (v: string) => {
      over();
      setSeatChoice(v);
    },
    seatPick: chosen.pick,
    problem: refusal ?? (atField === undefined ? askProblem : null),
    lost: lost ? { state: found ? ("started" as const) : answered > lost.since ? ("not-started" as const) : ("unsure" as const), session: found } : null,
    fieldErrors: { ...fieldErrors, namespace: fieldErrors.namespace ?? atField },
    submitting,
    submit,
  };
}

/** Sign-in: the token the owner pasted, checked with the hub before it is kept; or this device is a paired phone. */
function useSignIn(client: HubClient, tokens: TokenStore, paired: boolean) {
  const [hasToken, setSignedIn] = useState(() => tokens.get() !== null);
  const signedIn = hasToken || paired;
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

  // The hub didn't answer: until it does, that is asked again (without a token it answers "not signed in", which is an answer).
  useEffect(() => {
    if (!offline || signedIn) return;
    const t = setInterval(() => {
      client.health().then(
        () => setOffline(false),
        (e: unknown) => void (problemOf(e).kind !== "offline" && setOffline(false)),
      );
    }, RETRY_MS);
    return () => clearInterval(t);
  }, [client, offline, signedIn]);

  // Opened without a sign-in: whether the hub is there at all, asked until it answers. On a phone it is
  // asked for as long as nobody is signed in: it is shown what the hub said last, never something older.
  const [away] = useState(awayFromHub);
  const looks = useRef({ asked: 0, ended: 0 });
  const [reach, setReach] = useState<"asking" | "no" | "yes">("asking");
  const look = useCallback(async () => {
    const n = ++looks.current.asked;
    const late = new Promise<false>((r) => setTimeout(() => r(false), REACH_MS));
    const answered = client.health().then(
      () => true,
      (e: unknown) => problemOf(e).kind !== "offline",
    );
    const yes = await Promise.race([answered, late]);
    if (n < looks.current.ended) return;
    looks.current.ended = n;
    if (yes) setReach("yes");
    else setReach((was) => (was === "yes" && !away ? was : "no"));
  }, [client, away]);
  const waiting = !signedIn && (away || reach !== "yes");
  useEffect(() => {
    if (!waiting) return;
    void look();
    const t = setInterval(() => document.visibilityState === "visible" && void look(), RETRY_MS);
    return () => clearInterval(t);
  }, [waiting, look]);

  /** Forgets the token. `why` is shown on the sign-in screen. */
  const signOut = useCallback(
    (why?: string) => {
      tokens.clear();
      setReason(why);
      setReach("yes"); // the sign-in screen: the hub was reached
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

  return { signedIn, reach, look, draft, setDraft: (v: string) => (setDraft(v), setError(undefined)), error, reason, offline, checking, submit, signOut, onProblem };
}

/** Nothing to subscribe to: an app without a service worker is never told of a newer one. */
const NEVER = () => () => {};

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

const NO_PHONE: PhoneState = { is: "none" };

export interface AppProps {
  client: HubClient;
  tokens: TokenStore;
  update?: AppUpdate | undefined;
  /** This device as the owner's phone: given away from the hub's machine. */
  phone?: Phone | undefined;
  /** The owner's phones: given at the hub's machine. */
  phones?: PhonesClient | undefined;
}

export function App({ client, tokens, update, phone, phones }: AppProps) {
  const [route, go] = useRoute();
  const phoneState = useSyncExternalStore(phone?.subscribe ?? NEVER, () => phone?.get() ?? NO_PHONE);
  const auth = useSignIn(client, tokens, phoneState.is === "paired");
  const newer = useSyncExternalStore(update?.subscribe ?? NEVER, () => update?.ready() ?? false);
  const { hub, refresh, add, answered, asked } = useHub(client, auth.signedIn);
  const { onProblem } = auth;
  useEffect(() => {
    if (hub.problem) onProblem(hub.problem);
  }, [hub.problem, onProblem]);
  const onActivity = route.name === "activity" || route.name === "run";
  const activity = useActivity(client, auth.signedIn, onActivity, answered, onProblem);
  // Counted only while it is known: a badge is never a guess.
  const waitingForOwner = activity.state.problem || activity.tooOld ? 0 : needAnswer(activity.state.views ?? []);
  const openId = route.name === "session" || route.name === "seat" ? route.id : null;
  const offline = hub.problem?.kind === "offline";
  const session = useSession(client, auth.signedIn && route.name === "session" ? route.id : null, answered, refresh, onProblem);
  const suggested = hub.sessions?.[0]?.namespace ?? "";
  const create = useNewSession(client, auth.signedIn && route.name === "new", suggested, { answered, asked }, hub.sessions);

  const openSession = hub.sessions?.find((s) => s.id === openId) ?? null;
  // The seat page asks the picker what it would choose for this namespace now.
  const pickNow = usePick(client, auth.signedIn && route.name === "seat" && openSession ? { namespace: openSession.namespace } : null, answered);
  // Not in the list this tab has (started elsewhere since): the hub is asked before it is called not found.
  const missing = auth.signedIn && openId !== null && hub.sessions !== null && openSession === null;
  const [sought, setSought] = useState<string | null>(null);
  useEffect(() => {
    if (!missing) return;
    let stale = false;
    void refresh().then(() => !stale && setSought(openId));
    return () => {
      stale = true;
    };
  }, [missing, openId, refresh]);
  const seeking = (missing && sought !== openId) || (hub.sessions === null && !hub.problem);
  const notFound: HubProblem = { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found on the hub. It may have been started in a namespace this device can't reach.", retryable: false } };
  // Signing out deletes unsent text: asked first.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (route.name !== "sessions" || !auth.signedIn) setLeaving(false);
  }, [route.name, auth.signedIn]);
  const forgetAll = () => {
    session.forget();
    activity.store.forget();
    clearDrafts();
  };
  const signOut = () => {
    forgetAll();
    void phone?.leave();
    auth.signOut();
  };
  // Removed at the desk: nothing of the owner's stays on the phone.
  const removed = phoneState.is === "none" && phoneState.why === "removed";
  useEffect(() => {
    if (removed) forgetAll();
  }, [removed]);
  // The pairing screen stays once it was shown: what is typed on it outlives a hub that goes away.
  const [pairingShown, setPairingShown] = useState(false);
  const showPairing = !auth.signedIn && phone !== undefined && phoneState.is !== "loading" && (pairingShown || auth.reach === "yes" || phoneState.is !== "none" || phoneState.why !== undefined);
  useEffect(() => setPairingShown(showPairing), [showPairing]);
  const hubAway = auth.reach === "no" ? { onRetry: () => void auth.look() } : null;

  const seats = useMemo(() => withBusy(hub.seats, hub.sessions ?? [], session.live), [hub.seats, hub.sessions, session.live]);
  // A Send kept back because its seat was busy: not any more.
  useEffect(() => {
    for (const s of seats) if (!s.busy) clearNotSent(busyCause(s.id));
  }, [seats]);
  const groups = useMemo(() => sessionGroups(hub.sessions ?? [], seats, { live: session.live, offline }), [hub.sessions, seats, session.live, offline]);
  const loadingList = hub.sessions === null && hub.problem === null;
  const footer = auth.signedIn ? hubFooter(activity.state.problem?.kind === "offline" ? { ...hub, problem: activity.state.problem } : hub) : { status: "idle" as Status, words: "Hub · not signed in" };
  const seatOf = (s: Session | null) => (s && s.seatId !== undefined ? seats.find((x) => x.id === s.seatId) : undefined);
  // Known only once the hub answered: the seats it shows this device, none with a model connected.
  const noSeatConnected = hub.sessions !== null && hub.problem === null && !anySeatConnected(hub.seats);
  const open = (id: string) => go({ name: "session", id });

  const sidebarEmpty = !auth.signedIn ? (phone ? "Pair this device to see sessions" : "Sign in to see sessions") : loadingList ? "Loading sessions" : hub.problem && hub.sessions === null ? (hub.problem.kind === "signed-out" ? "Not signed in" : "Couldn't load sessions") : "No sessions yet";

  let main;
  if (showPairing && phoneState.is === "waiting") {
    main = <PhoneWaitingView {...phoneState} hubAway={hubAway} onCancel={phone.cancel} />;
  } else if (showPairing) {
    main = <PairView state={phoneState} hubAway={hubAway} onPair={(code, name) => phone.pair(code, name)} />;
  } else if (!auth.signedIn && auth.draft === "" && (auth.reach === "no" || (auth.reach === "asking" && awayFromHub()))) {
    main = <NoHubView asking={auth.reach === "asking"} onRetry={() => void auth.look()} />;
  } else if (!auth.signedIn && awayFromHub()) {
    main = <NoHubView asking onRetry={() => void auth.look()} />;
  } else if (!auth.signedIn) {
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
  } else if (phones && route.name === "phones") {
    main = <PhonesPage client={phones} onAdd={() => go({ name: "add-phone" })} onProblem={onProblem} />;
  } else if (phones && route.name === "add-phone") {
    main = <AddPhonePage client={phones} onBack={() => go({ name: "phones" })} onProblem={onProblem} />;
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
        <RunPage key={route.id} {...common} id={route.id} answers={activity.store} onBack={() => go({ name: "activity" })} />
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
        seats={seats}
        seatChoice={create.seatChoice}
        onSeatChoice={create.setSeatChoice}
        seatPick={create.seatPick}
        problem={create.problem ?? (offline ? hub.problem : null)}
        lost={create.lost?.state === "started" ? { state: "started", onOpen: () => create.lost?.session && open(create.lost.session.id) } : create.lost?.state ? { state: create.lost.state } : null}
        submitting={create.submitting}
        noSeatConnected={noSeatConnected}
        onSubmit={async () => {
          if (create.submitting) return;
          const s = await create.submit();
          if (s) add(s);
          void refresh();
          // Unless the owner has gone elsewhere meanwhile.
          if (s && parseRoute(location.hash).name === "new") open(s.id);
        }}
        onBack={() => go({ name: "sessions" })}
      />
    );
  } else if (route.name === "session") {
    main = (
      <ChatView
        session={openSession}
        seat={seatOf(openSession)}
        seats={seats}
        conversation={session.conv}
        loading={session.loading || seeking}
        loadProblem={session.loadProblem ?? (openSession === null ? (hub.problem ?? notFound) : null)}
        hubOffline={offline && hub.sessions !== null}
        actionProblem={session.actionProblem}
        unconfirmedSend={session.unconfirmedSend}
        onSend={session.send}
        onDelete={session.del}
        onStop={session.stopIs === "none" ? undefined : session.stop}
        stopping={session.stopIs === "stopping"}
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
        seats={seats}
        hubOffline={offline}
        pickNow={pickNow.pick}
        pickProblem={openSession ? pickNow.problem : (hub.problem ?? notFound)}
        loading={seeking}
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
        onSignOut={() => (phone || session.unsent() || unsentDrafts().length > 0 ? setLeaving(true) : signOut())}
        signOutAsk={leaving ? { onSignOut: signOut, onStay: () => setLeaving(false), phone: phone !== undefined } : null}
        unreadable={hub.unreadable}
        noSeatConnected={noSeatConnected}
      />
    );
  }

  return (
    <AppShell
      destinations={destinationsWith(waitingForOwner, phones !== undefined && auth.signedIn)}
      active={onActivity ? "activity" : phones && (route.name === "phones" || route.name === "add-phone") ? "phones" : "chat"}
      onNavigate={(id) => go({ name: id === "activity" || id === "phones" ? id : "sessions" })}
      sidebar={<SessionList groups={groups} selectedId={openId ?? undefined} empty={sidebarEmpty} onOpen={open} fit={{ allHref: "#sessions", onAll: () => go({ name: "sessions" }) }} />}
      notice={
        newer ? (
          <Notice icon={RefreshCw} action={<Button onClick={() => location.reload()}>Reload</Button>}>
            A newer Nova is ready.
          </Notice>
        ) : null
      }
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
