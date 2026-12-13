// Nova on a phone that is not signed in: pairing it with the hub. The code
// comes from the Phones page at the hub's machine (phones.tsx).

import { CloudOff, LockKeyhole, RefreshCw, Smartphone } from "lucide-react";
import { Actions, Button, Code, Field, Form, Header, Notice, Orb, Page, Prose, StatePanel } from "@nova/design-system";
import { useState } from "react";
import type { PairRefusal, PhoneState } from "./phone.ts";
import { isInstalled, isIos } from "./phone.ts";

/** The hub can't be reached right now. */
type HubAway = { onRetry: () => void } | null;

const away = (hub: HubAway) =>
  hub ? (
    <Notice
      key="away"
      icon={CloudOff}
      action={
        <Button icon={RefreshCw} onClick={hub.onRetry}>
          Try again
        </Button>
      }
    >
      The hub is not answering. Check that Tailscale is on here and that the hub is running. Nova keeps trying.
    </Notice>
  ) : null;

const UNSUPPORTED = {
  old: "Signing in needs iOS 17 or newer, or another up-to-date browser. Update this device, then open Nova again.",
  plain: "Nova can only keep a sign-in safe over a secure connection. Open the address that starts with https.",
  storage: "This browser isn't letting Nova keep anything. Leave private browsing, or allow site data for this address, then open Nova again.",
};
const ENDED = {
  removed: "This phone was removed at your desk, so it's signed out. To use it again, pair it again.",
  declined: "This phone wasn't added: it was turned down at your desk. To try again, get a new code there.",
  ended: "That code has run out. Get a new one at your desk.",
};

export function PairView({ state, hubAway, onPair }: { state: PhoneState; hubAway: HubAway; onPair: (code: string, name: string) => Promise<PairRefusal | null> }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => (isIos() ? "iPhone" : "Phone"));
  const [refusal, setRefusal] = useState<PairRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy || code.trim() === "") return;
    setBusy(true);
    setRefusal(null);
    const r = await onPair(code, name);
    setBusy(false);
    setRefusal(r);
  };
  if (state.is === "unsupported") {
    return (
      <>
        <Header mark={<Orb />} title="Nova" meta="Not signed in" />
        <StatePanel kind="error" icon={LockKeyhole} title="This phone can't sign in yet" body={UNSUPPORTED[state.why]} />
      </>
    );
  }
  const why = state.is === "none" && state.why !== undefined && state.why !== "left" ? ENDED[state.why] : null;
  const tab = isIos() && !isInstalled();
  const notices = [
    away(hubAway),
    why && !busy ? (
      <Notice key="why" icon={LockKeyhole}>
        {why}
      </Notice>
    ) : null,
    tab ? (
      <Notice key="tab" icon={Smartphone}>
        Add Nova to your Home Screen first: tap Share, then Add to Home Screen, and pair in the app. Safari and the app sign in separately.
      </Notice>
    ) : null,
    refusal?.at === "hub" && !hubAway ? (
      <Notice key="refused" icon={CloudOff} reveal>
        {refusal.words}
      </Notice>
    ) : null,
  ].filter((n) => n !== null);
  const change = (set: (v: string) => void) => (v: string) => {
    set(v);
    setRefusal(null);
  };
  return (
    <>
      <Header mark={<Orb state={hubAway ? "offline" : "idle"} />} title="Pair this phone" meta="Not signed in" />
      <Page width="reading" notices={notices.length > 0 ? notices : undefined}>
        <Prose>On the computer your hub runs on, open Nova, choose Phones, then Add a phone. It shows a code.</Prose>
        <Form
          label="Pair this phone"
          onSubmit={() => void submit()}
          actions={
            <Button variant="primary" type="submit" disabled={busy || code.trim() === ""}>
              {busy ? "Checking" : "Pair"}
            </Button>
          }
        >
          <Field label="Code" name="code" value={code} onChange={change(setCode)} placeholder="K7QM-4T2X" capitals error={refusal?.at === "code" ? refusal.words : undefined} hint="8 letters and digits. Capitals and the dash don't matter." />
          <Field label="Name for this phone" name="name" value={name} onChange={change(setName)} error={refusal?.at === "name" ? refusal.words : undefined} hint="How you'll know it in the list at your desk." />
        </Form>
      </Page>
    </>
  );
}

export function PhoneWaitingView({ name, number, hubAway, onCancel }: { name: string; number: string; hubAway: HubAway; onCancel: () => void }) {
  return (
    <>
      <Header mark={<Orb state={hubAway ? "offline" : "idle"} />} title="Almost there" meta="Waiting for you at your desk" />
      <Page width="reading" notices={away(hubAway) ?? undefined}>
        <Code label={`${name} shows`} value={number} />
        <Prose>Your desk shows a number too. If it's the same as this one, choose Add this phone there. If it isn't, choose It doesn't match.</Prose>
        <Actions>
          <Button onClick={onCancel}>Cancel</Button>
        </Actions>
      </Page>
    </>
  );
}
