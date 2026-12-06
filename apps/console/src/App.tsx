// The console container: routes, polling the hub, opening a session,
// sending and deleting. Everything it shows is rendered by screens.tsx from
// design-system components.

import { MessageSquare } from "lucide-react";
import { AppShell, SessionList, StatusText } from "@nova/design-system";
import type { Destination, SendResult, Status } from "@nova/design-system";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HubClient, HubProblem } from "./api.ts";
import { problemOf } from "./api.ts";
import { cleanToken } from "./auth.ts";
import type { TokenStore } from "./auth.ts";
import { applyChatEvent, emptyConversation, removeMessage } from "./conversation.ts";
import type { Conversation } from "./conversation.ts";
import { ChatView, NewSessionView, notSentReason, SeatView, SessionsView, SignInView } from "./screens.tsx";
import type { ActionProblem } from "./screens.tsx";
import { IDENTIFIER, NAMESPACE, sessionGroups } from "./view.ts";
import type { ChatStreamEvent, Health, Pick, Seat, Session } from "./wire.ts";

/** Only Chat exists so far. More destinations arrive with their screens (at most five). */
const destinations: Destination[] = [{ id: "chat", label: "Chat", icon: MessageSquare }];

/** How often the session list, seat status and hub health are refreshed. */
const REFRESH_MS = 10_000;

export type Route = { name: "sessions" } | { name: "new" } | { name: "session"; id: string } | { name: "seat"; id: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "new") return { name: "new" };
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
  }
}

interface HubState {
  sessions: Session[] | null;
  seats: Seat[];
  health: Health | null;
  problem: HubProblem | null;
}

function useHub(client: HubClient, signedIn: boolean) {
  const [hub, setHub] = useState<HubState>({ sessions: null, seats: [], health: null, problem: null });
  const refresh = useCallback(async () => {
    if (!signedIn) return;
    try {
      const [health, sessions, seats] = await Promise.all([client.health(), client.sessions(), client.seats()]);
      setHub({ health, sessions, seats: seats.seats, problem: null });
    } catch (e) {
      setHub((h) => ({ ...h, problem: problemOf(e) }));
    }
  }, [client, signedIn]);
  useEffect(() => {
    if (!signedIn) {
      setHub({ sessions: null, seats: [], health: null, problem: null });
      return;
    }
    void refresh();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  return { hub, refresh };
}

function hubFooter(hub: HubState): { status: Status; words: string } {
  if (hub.problem?.kind === "offline") return { status: "down", words: "Hub · not answering" };
  if (hub.problem?.kind === "signed-out") return { status: "down", words: "Hub · not signed in" };
  if (!hub.health) return { status: "idle", words: "Hub · checking" };
  if (hub.health.status === "healthy") return { status: "live", words: "Hub · online" };
  if (hub.health.status === "degraded") return { status: "attention", words: "Hub · a service is not healthy" };
  return { status: "down", words: "Hub · unhealthy" };
}

/** An open session: its messages and the reply in progress. */
function useSession(client: HubClient, id: string | null, hubUp: boolean, onLive: (id: string | null) => void, afterSend: () => void, onProblem: (p: HubProblem) => void) {
  const [conv, setConv] = useState<Conversation>(emptyConversation());
  const [loading, setLoading] = useState(false);
  const [loadProblem, setLoadProblem] = useState<HubProblem | null>(null);
  const [actionProblem, setActionProblem] = useState<ActionProblem | null>(null);
  const current = useRef<string | null>(null);
  current.current = id;

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setLoadProblem(null);
    setActionProblem(null);
    setConv(emptyConversation());
    try {
      const messages = await client.messages(id);
      if (current.current === id) setConv(emptyConversation(messages));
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

  // "sent" once the hub has stored the owner's message; otherwise not sent,
  // with the reason, and the Composer keeps the text. Nothing is queued.
  const send = useCallback(
    async (text: string): Promise<SendResult> => {
      if (!id) return { notSent: "no session is open" };
      let stream: AsyncIterable<ChatStreamEvent>;
      try {
        stream = await client.send(id, text);
      } catch (e) {
        const p = problemOf(e);
        onProblem(p);
        return { notSent: notSentReason(p) };
      }
      return new Promise<SendResult>((resolve) => {
        let accepted = false;
        let problem: HubProblem = { kind: "offline" };
        onLive(id);
        void (async () => {
          try {
            for await (const e of stream) {
              if (current.current === id) setConv((c) => applyChatEvent(c, e));
              // The hub refused before storing the message: its own words.
              if (e.type === "error" && !accepted) problem = { kind: "error", status: 200, error: e.error };
              if (e.type === "owner-message" && !accepted) {
                accepted = true;
                resolve("sent");
              }
            }
          } catch (e) {
            problem = problemOf(e);
          } finally {
            onLive(null);
            if (!accepted) {
              onProblem(problem);
              resolve({ notSent: notSentReason(problem) });
            }
            afterSend();
          }
        })();
      });
    },
    [client, id, onLive, afterSend, onProblem],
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

  return { conv, loading, loadProblem, actionProblem, send, del, reload: load };
}

type FieldErrors = { namespace?: string | undefined; project?: string | undefined };

function useNewSession(client: HubClient, active: boolean, suggested: string) {
  const [namespace, setNamespace] = useState("");
  const [project, setProject] = useState("");
  const [touched, setTouched] = useState(false);
  const [pick, setPick] = useState<Pick | null>(null);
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
      const r = await client.createSession({ namespace, project });
      setTouched(false);
      setProject("");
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
  const { hub, refresh } = useHub(client, auth.signedIn);
  const { onProblem } = auth;
  useEffect(() => {
    if (hub.problem) onProblem(hub.problem);
  }, [hub.problem, onProblem]);
  const [liveId, setLiveId] = useState<string | null>(null);
  const openId = route.name === "session" || route.name === "seat" ? route.id : null;
  const hubUp = hub.problem === null && hub.sessions !== null;
  const offline = hub.problem?.kind === "offline";
  const session = useSession(client, auth.signedIn && route.name === "session" ? route.id : null, hubUp, setLiveId, refresh, onProblem);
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
  const footer = auth.signedIn ? hubFooter(hub) : { status: "idle" as Status, words: "Hub · not signed in" };
  const seatOf = (s: Session | null) => (s ? hub.seats.find((x) => x.id === s.seatId) : undefined);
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
        problem={create.problem ?? (offline ? hub.problem : null)}
        submitting={create.submitting}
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
        conversation={session.conv}
        loading={session.loading || waiting}
        loadProblem={session.loadProblem ?? (openSession === null && hub.sessions !== null ? { kind: "error", status: 404, error: { code: "not-found", message: "This session was not found on the hub. It may have been started in a namespace this device can't reach.", retryable: false } } : hub.sessions === null ? hub.problem : null)}
        hubOffline={offline && hub.sessions !== null}
        actionProblem={session.actionProblem}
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
      />
    );
  }

  return (
    <AppShell
      destinations={destinations}
      active="chat"
      onNavigate={() => go({ name: "sessions" })}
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
