import {
  Cctv,
  CircleAlert,
  CloudOff,
  CookingPot,
  DoorClosed,
  Fan,
  House,
  Lamp,
  Lightbulb,
  LogIn,
  LogOut,
  Lock,
  Moon,
  RefreshCw,
  Sunrise,
  Thermometer,
  Tv,
  Warehouse,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button, Header, Notice, Orb, Page, Section, StatePanel, Tile, TileGrid } from "../src/index.ts";
import type { GalleryState } from "./main.tsx";

interface Device {
  icon: LucideIcon;
  name: string;
  status: string;
  on?: boolean;
  /** Bridged through Home Assistant (goes "No response" if HA is down). */
  ha?: boolean;
  /** Last known state, when the hub is offline. */
  lastKnown?: string;
}

const rooms: { name: string; meta?: string; devices: Device[] }[] = [
  {
    name: "Entry",
    devices: [
      { icon: Lock, name: "Front door", status: "Locked", on: true, lastKnown: "Locked at 10:12" },
      { icon: Lightbulb, name: "Porch light", status: "Off", ha: true, lastKnown: "Off at 10:12" },
      { icon: Cctv, name: "Front door camera", status: "Motion at 10:08", ha: true, lastKnown: "Motion at 10:08" },
    ],
  },
  {
    name: "Living room",
    devices: [
      { icon: Lightbulb, name: "Ceiling lights", status: "On · 60%", on: true, lastKnown: "On at 10:12" },
      { icon: Lamp, name: "Floor lamp", status: "Off", lastKnown: "Off at 10:12" },
      { icon: Thermometer, name: "Thermostat", status: "Heating to 70°", on: true, ha: true, lastKnown: "68° at 10:12" },
      { icon: Tv, name: "Apple TV", status: "Off", lastKnown: "Off at 10:12" },
    ],
  },
  {
    name: "Kitchen",
    devices: [
      { icon: Lightbulb, name: "Kitchen lights", status: "On", on: true, lastKnown: "On at 10:12" },
      { icon: CookingPot, name: "Dishwasher", status: "Running · 38 min left", on: true, ha: true, lastKnown: "Running at 10:12" },
    ],
  },
  {
    name: "Garage",
    devices: [
      { icon: Warehouse, name: "Garage door", status: "Closed", ha: true, lastKnown: "Closed at 10:12" },
      { icon: DoorClosed, name: "Side door", status: "Locked", on: true, ha: true, lastKnown: "Locked at 10:12" },
      { icon: Cctv, name: "Driveway camera", status: "No motion today", ha: true, lastKnown: "No motion today" },
    ],
  },
  {
    name: "Bedroom",
    devices: [
      { icon: Lamp, name: "Bedside lamps", status: "Off", lastKnown: "Off at 10:12" },
      { icon: Fan, name: "Ceiling fan", status: "Off", ha: true, lastKnown: "Off at 10:12" },
    ],
  },
];

const scenes: { icon: LucideIcon; name: string }[] = [
  { icon: Sunrise, name: "Good morning" },
  { icon: LogOut, name: "Leaving home" },
  { icon: LogIn, name: "Arriving home" },
  { icon: Moon, name: "Good night" },
];

type Mode = "live" | "ha-down" | "hub-offline";

function Rooms({ mode }: { mode: Mode }) {
  return (
    <>
      <Section title="Scenes">
        <TileGrid size="scene">
          {scenes.map((s) => (
            <Tile key={s.name} icon={s.icon} name={s.name} />
          ))}
        </TileGrid>
      </Section>
      {rooms.map((r) => (
        <Section key={r.name} title={r.name}>
          <TileGrid>
            {r.devices.map((d) => {
              const unavailable = mode === "ha-down" && d.ha === true;
              const status = mode === "hub-offline" ? (d.lastKnown ?? d.status) : unavailable ? "No response" : d.status;
              return (
                <Tile
                  key={d.name}
                  icon={d.icon}
                  name={d.name}
                  status={status}
                  on={mode === "live" || (mode === "ha-down" && !d.ha) ? d.on === true : false}
                  unavailable={unavailable}
                />
              );
            })}
          </TileGrid>
        </Section>
      ))}
    </>
  );
}

function HomeHeader({ meta, orb = "idle" }: { meta: string; orb?: "idle" | "offline" }) {
  return <Header mark={<Orb state={orb} />} title="Home" meta={meta} />;
}

const SUMMARY = "Front door locked · 68° inside · Garage closed";

export function HomeScreen({ state }: { state: GalleryState }) {
  switch (state) {
    case "loading":
      return (
        <>
          <HomeHeader meta="Checking your devices" />
          <StatePanel kind="loading" title="Loading your home" body="Asking Home Assistant and Apple Home for each device's state." />
        </>
      );
    case "empty":
      return (
        <>
          <HomeHeader meta="No devices yet" />
          <StatePanel
            kind="empty"
            icon={House}
            title="No devices yet"
            body="Connect Home Assistant, or Apple Home through Scrypted, and your rooms appear here."
            action={<Button variant="primary">Connect a home</Button>}
          />
        </>
      );
    case "error":
      return (
        <>
          <HomeHeader meta="Couldn't load" />
          <StatePanel
            kind="error"
            icon={CircleAlert}
            title="Couldn't load your home"
            body="The hub could not read the device list at 10:14. Your devices still work in Apple Home."
            action={<Button icon={RefreshCw}>Try again</Button>}
          />
        </>
      );
    case "hub-offline":
      return (
        <>
          <HomeHeader meta="Last known state at 10:12" orb="offline" />
          <Notice icon={CloudOff}>The hub (Beelink) has not answered since 10:12. These are the last known states; controls work again when it is back. Apple Home still works.</Notice>
          <Page>
            <Rooms mode="hub-offline" />
          </Page>
        </>
      );
    case "service-down":
      return (
        <>
          <HomeHeader meta="Front door locked · Home Assistant not responding" />
          <Notice tone="critical" icon={CircleAlert} action={<Button>Restart Home Assistant</Button>}>
            Home Assistant is not responding (last answer 10:14). Devices it bridges show No response.
          </Notice>
          <Page>
            <Rooms mode="ha-down" />
          </Page>
        </>
      );
    default:
      return (
        <>
          <HomeHeader meta={SUMMARY} />
          <Page>
            <Rooms mode="live" />
          </Page>
        </>
      );
  }
}
