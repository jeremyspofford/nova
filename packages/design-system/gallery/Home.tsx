// Home, as it truly is today: Nova has no home system connected (the
// home-automation adapter does not exist yet), so there are no rooms, devices
// or states to show. The populated Home (rooms, device tiles, scenes) will be
// designed against real device data once that adapter exists -- never against
// invented devices.
import { CircleAlert, CloudOff, House, RefreshCw } from "lucide-react";
import { Button, Header, Notice, Orb, StatePanel } from "../src/index.ts";
import type { GalleryState } from "./main.tsx";

function HomeHeader({ meta, orb = "idle" }: { meta: string; orb?: "idle" | "offline" }) {
  return <Header mark={<Orb state={orb} />} title="Home" meta={meta} />;
}

const CONNECT_BODY =
  "Nova isn't connected to a home system. Connect Home Assistant, or Apple Home through Scrypted, and your rooms and devices appear here.";

function NotConnected({ canConnect = true, body = CONNECT_BODY }: { canConnect?: boolean; body?: string }) {
  return (
    <StatePanel
      kind="empty"
      icon={House}
      title="No home connected yet"
      body={body}
      action={
        <Button variant="primary" disabled={!canConnect}>
          Connect a home
        </Button>
      }
    />
  );
}

export function HomeScreen({ state }: { state: GalleryState }) {
  switch (state) {
    case "loading":
      return (
        <>
          <HomeHeader meta="Checking for a connected home" />
          <StatePanel kind="loading" title="Checking your home connection" body="Asking the hub whether a home system is connected." />
        </>
      );
    case "error":
      return (
        <>
          <HomeHeader meta="Couldn't check" />
          <StatePanel
            kind="error"
            icon={CircleAlert}
            title="Couldn't check your home connection"
            body="The hub returned an error while reading Nova's home connections."
            action={<Button icon={RefreshCw}>Try again</Button>}
          />
        </>
      );
    case "hub-offline":
      return (
        <>
          <HomeHeader meta="Hub not answering" orb="offline" />
          <Notice icon={CloudOff}>The hub (Beelink) is not answering. Connecting a home needs the hub.</Notice>
          <NotConnected canConnect={false} body="When the hub last answered, no home system was connected." />
        </>
      );
    case "service-down":
      return (
        <>
          <HomeHeader meta="Home connections not responding" />
          <Notice tone="critical" icon={CircleAlert} action={<Button>Restart home connections</Button>}>
            The hub's home connection service is not responding.
          </Notice>
          <NotConnected canConnect={false} body="Connecting a home is unavailable until the service is back." />
        </>
      );
    // "ready" and "empty" are the same today: nothing is connected, which is
    // Home's empty state.
    default:
      return (
        <>
          <HomeHeader meta="Nothing connected yet" />
          <NotConnected />
        </>
      );
  }
}
