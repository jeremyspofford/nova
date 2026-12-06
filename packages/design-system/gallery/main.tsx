// Gallery: renders the reference screens for design review.
//   ?variant=graphite|linen|deep-field  ?screen=chat|sessions|home
//   ?state=ready|loading|empty|error|hub-offline|service-down
//   ?theme=light|dark (omit to follow the system setting)
import { BookOpen, House, MessageSquare, Server, Settings } from "lucide-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/index.css";
import { AppShell, SessionList, StatusText } from "../src/index.ts";
import type { Destination } from "../src/index.ts";
import { ChatScreen, SessionsScreen } from "./Chat.tsx";
import { hubFooter, sessionGroups } from "./data.ts";
import { HomeScreen } from "./Home.tsx";

export type GalleryState = "ready" | "loading" | "empty" | "error" | "hub-offline" | "service-down";

const destinations: Destination[] = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "home", label: "Home", icon: House },
  { id: "machines", label: "Machines", icon: Server },
  { id: "memory", label: "Memory", icon: BookOpen },
  { id: "settings", label: "Settings", icon: Settings },
];

const params = new URLSearchParams(location.search);
const variant = params.get("variant") ?? "graphite";
const screen = params.get("screen") ?? "chat";
const state = (params.get("state") ?? "ready") as GalleryState;
const theme = params.get("theme");

document.documentElement.dataset.novaVariant = variant;
if (theme === "light" || theme === "dark") document.documentElement.dataset.novaTheme = theme;

const hubDown = state === "hub-offline";
const footer = (
  <StatusText dot status={hubDown ? "down" : "live"}>
    {hubDown ? hubFooter.offline : hubFooter.live}
  </StatusText>
);

/** What the sidebar knows in each state: with the hub offline nothing is known to be running; with Claude down, its session says so. */
function groupsFor(s: GalleryState) {
  if (s === "empty") return [];
  return sessionGroups.map((g) => ({
    ...g,
    machineState: s === "hub-offline" ? ("off" as const) : g.machineState,
    machineStatus: s === "hub-offline" ? "Unknown" : g.machineStatus,
    sessions: g.sessions.map((x) => ({
      ...x,
      status:
        s === "hub-offline" && x.status === "live"
          ? ("off" as const)
          : s === "service-down" && x.id === "dell-claude-nova"
            ? ("down" as const)
            : x.status,
    })),
  }));
}

function App() {
  const isChat = screen === "chat" || screen === "sessions";
  const sidebar = isChat ? (
    <SessionList groups={groupsFor(state)} selectedId="dell-claude-nova" empty="No sessions yet" />
  ) : undefined;
  return (
    <AppShell destinations={destinations} active={isChat ? "chat" : "home"} sidebar={sidebar} footer={footer}>
      {screen === "home" ? <HomeScreen state={state} /> : screen === "sessions" ? <SessionsScreen /> : <ChatScreen state={state} />}
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
