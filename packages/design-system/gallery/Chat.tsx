import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { CircleAlert, CloudOff, Plus, RefreshCw, SquarePen } from "lucide-react";
import {
  BackLink,
  Button,
  Composer,
  Header,
  Message,
  MessageList,
  Notice,
  Orb,
  Page,
  SessionList,
  StatePanel,
} from "../src/index.ts";
import type { OrbState, SendHandler, SessionGroupData } from "../src/index.ts";
import { conversationSessionId, sessionGroups } from "./data.ts";
import type { GalleryState } from "./main.tsx";

/** The gallery has nowhere to send to: Send is enabled, the draft is kept, and the composer says why. */
const nowhere = () => ({ notSent: "the gallery is not connected to a hub" });
/**
 * Hub offline: the notice and hint say sends are queued on this device, so
 * Send shows the designed queued state (the sent text leaves the field, the
 * note says where it waits).
 */
const queuedOnDevice = () => ({ queued: "Queued on this device until the hub is back" });
/** Claude not responding: the hint says messages wait, so Send shows them waiting. */
const waitingForClaude = () => ({ queued: "Waiting on the hub until Claude responds" });

function ChatHeader({ orb, sessionId, onBack }: { orb: OrbState; sessionId: string; onBack: () => void }) {
  const s = sessionGroups.flatMap((g) => g.sessions.map((x) => ({ ...x, machine: g.machine }))).find((x) => x.id === sessionId);
  return (
    <Header
      back={<BackLink href="?screen=sessions" label="Sessions" onClick={onBack} />}
      mark={<Orb state={orb} />}
      title={s?.title ?? "Session"}
      meta={s ? `${s.machine} → ${s.agent} → ${s.project} · ${s.namespace}` : undefined}
      actions={<Button variant="quiet" icon={SquarePen} label="New session" />}
    />
  );
}

/**
 * Real events from this build (git, GitHub), times in ET on 2026-12-05.
 * `notices` sit after the messages, in the conversation's one scroll region.
 */
function Conversation({ notices }: { notices?: ReactNode }) {
  // ?incoming=1: a reply arrives a second after opening, so "Jump to latest"
  // can be seen (scroll up first). The design review screenshots use it.
  const incoming = new URLSearchParams(location.search).get("incoming") === "1";
  const [arrived, setArrived] = useState(false);
  useEffect(() => {
    if (!incoming) return;
    const t = setTimeout(() => setArrived(true), 1000);
    return () => clearTimeout(t);
  }, [incoming]);
  return (
    <MessageList notices={notices}>
      <Message from="nova" time="22:22" dateTime="2026-12-05T22:22">
        <p>Committed the design system to phase0/design-system: tokens, components and a gallery, with screenshots of three variants — Graphite, Linen and Deep Field.</p>
      </Message>
      <Message from="owner" time="22:27" dateTime="2026-12-05T22:27">
        <p>Graphite.</p>
      </Message>
      <Message from="nova" time="22:27" dateTime="2026-12-05T22:27">
        <p>Graphite is now Nova's one theme, in light and dark. Linen and Deep Field are deleted.</p>
      </Message>
      <Message from="nova" time="22:28" dateTime="2026-12-05T22:28">
        <p>CI passed on PR #3. The checks job ran in 18 seconds.</p>
      </Message>
      <Message
        from="nova"
        time="22:44"
        dateTime="2026-12-05T22:44"
        panel={{
          label: "Reviews from Codex",
          body: "#1 Workspace skeleton and CI · 22:42\n#2 Contracts scaffolding · 22:44\n#3 Design system · 22:44",
        }}
      >
        <p>Codex reviewed PRs #1, #2 and #3 and asked for changes on all three.</p>
      </Message>
      <Message from="nova" time="22:56" dateTime="2026-12-05T22:56">
        <p>Working through the review findings on #3. The repo now has 92 passing tests.</p>
      </Message>
      {arrived ? (
        <Message from="nova" time="23:04" dateTime="2026-12-05T23:04">
          <p>All review findings on #3 are fixed and pushed. CI is green.</p>
        </Message>
      ) : null}
    </MessageList>
  );
}

export function ChatScreen({
  state,
  sessionId,
  onBack,
  draft,
  onDraftChange,
}: {
  state: GalleryState;
  sessionId: string;
  onBack: () => void;
  /** This session's draft, kept by the gallery so it survives navigation. */
  draft: string;
  onDraftChange: (draft: string) => void;
}) {
  const header = (orb: OrbState) => <ChatHeader orb={orb} sessionId={sessionId} onBack={onBack} />;
  const composer = (hint: string, onSend: SendHandler = nowhere) => (
    <Composer
      placeholder="Message Claude on the Dell"
      hint={hint}
      onSend={onSend}
      draftKey={sessionId}
      value={draft}
      onDraftChange={onDraftChange}
    />
  );
  switch (state) {
    case "loading":
      return (
        <>
          {header("idle")}
          <StatePanel kind="loading" title="Opening this session" body="Fetching messages from the hub." />
        </>
      );
    case "empty":
      return (
        <>
          <Header mark={<Orb />} title="Chat" meta="No sessions yet" />
          <StatePanel
            kind="empty"
            icon={SquarePen}
            title="No sessions yet"
            body="Start one on any machine. Nova picks the seat and tells you why; you can change it."
            action={<Button variant="primary" icon={Plus}>Start a session</Button>}
          />
        </>
      );
    case "error":
      return (
        <>
          {header("idle")}
          <StatePanel
            kind="error"
            icon={CircleAlert}
            title="Couldn't open this session"
            body="The hub returned an error: this session's journal file is missing on the Dell."
            action={<Button icon={RefreshCw}>Try again</Button>}
          />
        </>
      );
    case "hub-offline":
      return (
        <>
          {header("offline")}
          <Conversation notices={<Notice icon={CloudOff}>The hub (Beelink) is not answering. Showing saved messages; anything you send is queued on this device until it is back.</Notice>} />
          {composer("Hub offline — messages are queued on this device", queuedOnDevice)}
        </>
      );
    case "service-down":
      return (
        <>
          {header("idle")}
          <Conversation
            notices={
              <Notice tone="critical" icon={CircleAlert} action={<Button>Continue with Codex</Button>}>
                Claude is not responding on the Dell.
              </Notice>
            }
          />
          {composer("Claude is not responding — messages wait until it is back", waitingForClaude)}
        </>
      );
    default:
      if (sessionId !== conversationSessionId) {
        return (
          <>
            {header("idle")}
            <StatePanel
              kind="empty"
              title="No messages in the gallery for this session"
              body="The gallery carries only the design system conversation."
            />
            {composer("Claude on the Dell · personal")}
          </>
        );
      }
      return (
        <>
          {header("working")}
          <Conversation />
          {composer("Claude on the Dell · personal")}
        </>
      );
  }
}

/** The full session list: the Chat tab's first page on mobile, "All sessions" on desktop. */
export function SessionsScreen({
  state,
  groups,
  onOpen,
}: {
  state: GalleryState;
  groups: SessionGroupData[];
  onOpen: (id: string) => void;
}) {
  const count = groups.reduce((n, g) => n + g.sessions.length, 0);
  const header = (meta: string) => (
    <Header mark={<Orb state={state === "hub-offline" ? "offline" : "idle"} />} title="Sessions" meta={meta} actions={<Button variant="quiet" icon={SquarePen} label="New session" />} />
  );
  const list = (
    <Page>
      <SessionList groups={groups} onOpen={onOpen} />
    </Page>
  );
  switch (state) {
    case "loading":
      return (
        <>
          {header("Checking every machine")}
          <StatePanel kind="loading" title="Loading sessions" body="Asking the hub for the sessions on each machine." />
        </>
      );
    case "empty":
      return (
        <>
          {header("No sessions yet")}
          <StatePanel
            kind="empty"
            icon={SquarePen}
            title="No sessions yet"
            body="Start one on any machine. Nova picks the seat and tells you why; you can change it."
            action={<Button variant="primary" icon={Plus}>Start a session</Button>}
          />
        </>
      );
    case "error":
      return (
        <>
          {header("Couldn't load")}
          <StatePanel
            kind="error"
            icon={CircleAlert}
            title="Couldn't load sessions"
            body="The hub returned an error while listing sessions."
            action={<Button icon={RefreshCw}>Try again</Button>}
          />
        </>
      );
    case "hub-offline":
      return (
        <>
          {header("Last known list")}
          <Notice icon={CloudOff}>The hub (Beelink) is not answering. This is the last list this device saw; what is running now is unknown.</Notice>
          {list}
        </>
      );
    case "service-down":
      return (
        <>
          {header(`${count} sessions on ${groups.length} machines`)}
          <Notice tone="critical" icon={CircleAlert}>Claude is not responding on the Dell.</Notice>
          {list}
        </>
      );
    default:
      return (
        <>
          {header(`${count} sessions on ${groups.length} machines`)}
          {list}
        </>
      );
  }
}
