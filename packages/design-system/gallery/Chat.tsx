import { ChevronLeft, CircleAlert, CloudOff, Plus, RefreshCw, SquarePen } from "lucide-react";
import {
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
import type { OrbState } from "../src/index.ts";
import { sessionGroups } from "./data.ts";
import type { GalleryState } from "./main.tsx";

const back = (
  <a href="#sessions">
    <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
    Sessions
  </a>
);

function ChatHeader({ orb }: { orb: OrbState }) {
  return (
    <Header
      back={back}
      mark={<Orb state={orb} />}
      title="Design system tokens"
      meta="Dell XPS 8960 → Claude → nova · personal"
      actions={<Button variant="quiet" icon={SquarePen} label="New session" />}
    />
  );
}

function Conversation({ queued = false }: { queued?: boolean }) {
  return (
    <MessageList>
      <Message from="owner" time="09:41" dateTime="2026-12-05T09:41">
        <p>Pick up the design system work on nova. Start with the colour tokens.</p>
      </Message>
      <Message from="nova" time="09:41" dateTime="2026-12-05T09:41">
        <p>Using Claude on the Dell — your default seat; Codex is at its usage limit until 14:00. Working in nova on the branch phase0/design-system.</p>
      </Message>
      <Message
        from="nova"
        time="09:58"
        dateTime="2026-12-05T09:58"
        panel={{
          label: "Changed in nova",
          body: "packages/design-system/src/tokens/themes.ts\npackages/design-system/src/tokens/scale.ts\npackages/design-system/src/styles/tokens.css",
        }}
      >
        <p>Colour tokens are in. Light and dark both pass 4.5:1 for every text and background pair; the tightest is secondary text on a selected row, at 5.0:1.</p>
      </Message>
      <Message from="owner" time="10:03" dateTime="2026-12-05T10:03">
        <p>Is the 8B model still loaded on the Beelink? I want the local seat for the vividcloud invoices.</p>
      </Message>
      <Message from="nova" time="10:03" dateTime="2026-12-05T10:03">
        <p>Yes. qwen3 8B is loaded in Ollama on the Beelink and answered a test prompt in 1.8 seconds.</p>
        <p>vividcloud is set to local-only, so that session will never fall back to a cloud model.</p>
      </Message>
      <Message from="owner" time="10:04" dateTime="2026-12-05T10:04">
        <p>Good. Start it.</p>
      </Message>
      <Message from="nova" time="10:04" dateTime="2026-12-05T10:04">
        <p>Started: Beelink → qwen3 8B → invoices, in vividcloud. It is in your session list under the Beelink.</p>
      </Message>
      {queued ? (
        <Message from="owner" time="10:15" dateTime="2026-12-05T10:15" note="Queued — sends when the hub is back">
          <p>When the invoices are drafted, put the totals in the ledger.</p>
        </Message>
      ) : null}
    </MessageList>
  );
}

export function ChatScreen({ state }: { state: GalleryState }) {
  switch (state) {
    case "loading":
      return (
        <>
          <ChatHeader orb="idle" />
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
          <ChatHeader orb="idle" />
          <StatePanel
            kind="error"
            icon={CircleAlert}
            title="Couldn't open this session"
            body="The hub answered with an error at 10:04: this session's journal file is missing on the Dell."
            action={<Button icon={RefreshCw}>Try again</Button>}
          />
        </>
      );
    case "hub-offline":
      return (
        <>
          <ChatHeader orb="offline" />
          <Notice icon={CloudOff}>The hub (Beelink) has not answered since 10:12. Showing saved messages; anything you send goes out when it is back.</Notice>
          <Conversation queued />
          <Composer placeholder="Message Claude on the Dell" hint="Hub offline — messages are queued on this device" />
        </>
      );
    case "service-down":
      return (
        <>
          <ChatHeader orb="idle" />
          <Notice
            tone="critical"
            icon={CircleAlert}
            action={<Button>Continue with Gemini</Button>}
          >
            Claude is not responding on the Dell (last answer 10:06).
          </Notice>
          <Conversation />
          <Composer placeholder="Message Claude on the Dell" hint="Claude is not responding — messages wait until it is back" />
        </>
      );
    default:
      return (
        <>
          <ChatHeader orb="working" />
          <Conversation />
          <Composer placeholder="Message Claude on the Dell" hint="Claude on the Dell · personal" />
        </>
      );
  }
}

/** Mobile: the Chat tab's first page. Desktop shows this list in the sidebar. */
export function SessionsScreen() {
  const count = sessionGroups.reduce((n, g) => n + g.sessions.length, 0);
  return (
    <>
      <Header
        mark={<Orb />}
        title="Sessions"
        meta={`${count} sessions on ${sessionGroups.length} machines`}
        actions={<Button variant="quiet" icon={SquarePen} label="New session" />}
      />
      <Page>
        <SessionList groups={sessionGroups} />
      </Page>
    </>
  );
}
