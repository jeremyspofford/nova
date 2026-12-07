// Gallery: renders the reference screens for design review.
//   ?screen=chat|sessions|home|parts|activity
//   ?state=ready|loading|empty|error|hub-offline|service-down
//   ?theme=light|dark (omit to follow the system setting)
// Chat, Home, a session row and "All sessions" navigate in place.
import { Activity, BookOpen, House, MessageSquare, Server, Settings } from "lucide-react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/index.css";
import { AppShell, SessionList, StatusText } from "../src/index.ts";
import type { Destination, SessionGroupData } from "../src/index.ts";
import { ActivityScreen } from "./Activity.tsx";
import { ChatScreen, SessionsScreen } from "./Chat.tsx";
import { conversationSessionId, hubFooter, hubNotAnswering, lastSeen, sessionGroups } from "./data.ts";
import { HomeScreen } from "./Home.tsx";
import { PartsScreen } from "./Parts.tsx";

export type GalleryState = "ready" | "loading" | "empty" | "error" | "hub-offline" | "service-down";
type Screen = "chat" | "sessions" | "home" | "parts" | "activity";

const destinations: Destination[] = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "home", label: "Home", icon: House },
  { id: "machines", label: "Machines", icon: Server },
  { id: "memory", label: "Memory", icon: BookOpen },
  { id: "settings", label: "Settings", icon: Settings },
];
/** The Activity parts are shown with Activity in the navigation, and a count on it. */
const activityDestinations: Destination[] = destinations.map((d) => (d.id === "machines" ? { id: "activity", label: "Activity", icon: Activity, badge: { count: 1, label: "1 needs your answer" } } : d));

const params = new URLSearchParams(location.search);
const screenFromUrl = (): Screen => {
  const s = new URLSearchParams(location.search).get("screen");
  return s === "sessions" || s === "home" || s === "parts" || s === "activity" ? s : "chat";
};
const state = (params.get("state") ?? "ready") as GalleryState;
const theme = params.get("theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.novaTheme = theme;

/**
 * What is known in each state. With the hub offline nothing is known about
 * any session (running, idle or otherwise): every row says when it was last
 * seen, its dot says "State unknown", and the Beelink says what the notice
 * says. With Claude down, its running sessions say so.
 */
function groupsFor(s: GalleryState): SessionGroupData[] {
  if (s === "empty") return [];
  return sessionGroups.map((g) => {
    const isHub = g.machine === "Beelink";
    return {
      ...g,
      machineState: s === "hub-offline" ? (isHub ? ("down" as const) : ("off" as const)) : g.machineState,
      machineStatus: s === "hub-offline" ? (isHub ? hubNotAnswering : "Unknown") : g.machineStatus,
      sessions: g.sessions.map((x) => {
        if (s === "hub-offline") {
          return { ...x, status: "off" as const, statusLabel: "State unknown", meta: lastSeen(x.updated) };
        }
        if (s === "service-down" && x.agent === "Claude" && x.status === "live") {
          // Not known to be running now: show when it was last seen, not "now".
          return { ...x, status: "down" as const, meta: lastSeen(x.updated) };
        }
        return x;
      }),
    };
  });
}

function App() {
  const [screen, setScreen] = useState<Screen>(screenFromUrl);
  const [sessionId, setSessionId] = useState(conversationSessionId);
  // One draft per session, kept here so it survives switching tabs, Back and
  // opening another session (the Composer unmounts each time).
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // Browser Back and Forward restore the screen the URL names.
  useEffect(() => {
    const onPop = () => setScreen(screenFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const go = (next: Screen) => {
    setScreen(next);
    const url = new URL(location.href);
    url.searchParams.set("screen", next);
    history.pushState(null, "", url);
  };
  const open = (id: string) => {
    setSessionId(id);
    go("chat");
  };
  const groups = groupsFor(state);
  const isChat = screen === "chat" || screen === "sessions" || screen === "parts";
  const listUnavailable = screen === "sessions" && (state === "loading" || state === "error");
  const sidebar = isChat ? (
    <SessionList
      groups={listUnavailable ? [] : groups}
      selectedId={screen === "chat" ? sessionId : undefined}
      empty={state === "loading" ? "Loading sessions" : state === "error" ? "Couldn't load sessions" : "No sessions yet"}
      onOpen={open}
      fit={{ allHref: "?screen=sessions", onAll: () => go("sessions") }}
    />
  ) : undefined;
  const hubDown = state === "hub-offline";
  const footer = (
    <>
      <StatusText dot status={hubDown ? "down" : "live"}>
        {hubDown ? hubFooter.offline : hubFooter.live}
      </StatusText>
      {hubDown ? null : <div className="gallery-note">{hubFooter.liveNote}</div>}
    </>
  );
  return (
    <AppShell
      destinations={screen === "activity" ? activityDestinations : destinations}
      active={isChat ? "chat" : screen === "activity" ? "activity" : "home"}
      onNavigate={(id) => {
        if (id === "chat" || id === "home") go(id);
      }}
      sidebar={sidebar}
      footer={footer}
    >
      {screen === "activity" ? (
        <ActivityScreen />
      ) : screen === "home" ? (
        <HomeScreen state={state} />
      ) : screen === "parts" ? (
        <PartsScreen onBack={() => go("chat")} />
      ) : screen === "sessions" ? (
        <SessionsScreen state={state} groups={groups} onOpen={open} />
      ) : (
        <ChatScreen
          state={state}
          sessionId={sessionId}
          onBack={() => go("sessions")}
          draft={drafts[sessionId] ?? ""}
          onDraftChange={(d) => setDrafts((all) => ({ ...all, [sessionId]: d }))}
        />
      )}
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
