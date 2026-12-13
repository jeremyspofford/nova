// The owner's phones, at the hub's own machine: the list, adding one, removing
// one. What a phone shows meanwhile is in phone-screens.tsx.

import { CircleAlert, CircleCheck, CloudOff, Plus, RefreshCw, ShieldAlert, Smartphone, TimerOff, Trash2 } from "lucide-react";
import { Actions, BackLink, Button, Code, ConfirmBar, Facts, Header, Notice, Orb, Page, Prose, Section, StatePanel } from "@nova/design-system";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HubProblem, PhonesClient } from "./api.ts";
import { problemOf } from "./api.ts";
import { numberOfFingerprint } from "./phone.ts";
import { ProblemPanel } from "./screens.tsx";
import { clock } from "./view.ts";
import type { Device, Pairing } from "./wire.ts";

const LIST_MS = 10_000;
const POLL_MS = 2000;

const said = (p: HubProblem): string => (p.kind === "offline" ? "The hub is not answering." : p.kind === "error" ? `The hub said: ${p.error.message}` : p.message);

// ---------------------------------------------------------------- The list

export interface PhonesViewProps {
  phones: readonly Device[] | null;
  problem: HubProblem | null;
  /** The phone being asked about. */
  asking: string | null;
  /** Why the last removal isn't known to have happened. */
  failed: { name: string; words: string } | null;
  busy: boolean;
  onAdd: () => void;
  onRetry: () => void;
  onAsk: (id: string | null) => void;
  onRemove: (phone: Device) => void;
}

const sectionId = (id: string) => `phone-${id}`;

export function PhonesView(p: PhonesViewProps) {
  const offline = p.problem?.kind === "offline";
  const header = (
    <Header
      mark={<Orb state={offline ? "offline" : "idle"} />}
      title="Phones"
      meta={p.phones === null ? undefined : offline ? "Last known list" : "Signed in as you until you remove them"}
      actions={p.phones && p.phones.length > 0 ? <Button variant="quiet" icon={Plus} label="Add a phone" onClick={p.onAdd} /> : undefined}
    />
  );
  if (p.phones === null) {
    return (
      <>
        {header}
        {p.problem ? <ProblemPanel problem={p.problem} what="your phones" onRetry={p.onRetry} /> : <StatePanel kind="loading" title="Loading your phones" />}
      </>
    );
  }
  const notices = [
    p.problem ? (
      <Notice key="problem" icon={offline ? CloudOff : CircleAlert} action={<Button icon={RefreshCw} onClick={p.onRetry}>Try again</Button>}>
        {`${said(p.problem)} This is the last list this page saw.`}
      </Notice>
    ) : null,
    p.failed ? (
      <Notice key="failed" tone="critical" icon={CircleAlert} reveal>
        {`${p.failed.name} may still be signed in. ${p.failed.words} Try again.`}
      </Notice>
    ) : null,
  ].filter((n) => n !== null);
  if (p.phones.length === 0) {
    return (
      <>
        {header}
        <StatePanel
          kind="empty"
          icon={Smartphone}
          title="No phones yet"
          body="Add your phone to use Nova on it. It stays signed in until you remove it here."
          action={
            <Button variant="primary" icon={Plus} onClick={p.onAdd}>
              Add a phone
            </Button>
          }
          notices={notices.length > 0 ? notices : undefined}
        />
      </>
    );
  }
  return (
    <>
      {header}
      <Page width="reading" notices={notices.length > 0 ? notices : undefined}>
        {p.phones.map((d) => (
          <Section key={d.deviceId} id={sectionId(d.deviceId)} title={d.name}>
            <Facts
              items={[
                { label: "Added", value: clock(d.pairedAt) },
                { label: "Last used", value: d.lastSeenAt ? clock(d.lastSeenAt) : "Not yet" },
              ]}
            />
            {p.asking === d.deviceId ? (
              <ConfirmBar
                question={`Remove ${d.name}? It's signed out at once. To use it again you'd pair it again.`}
                confirmLabel="Remove it"
                keepLabel="Keep it"
                unavailable={p.busy}
                onConfirm={() => p.onRemove(d)}
                onKeep={() => p.onAsk(null)}
                returnFocus={() => document.getElementById(sectionId(d.deviceId))?.focus()}
              />
            ) : (
              <Actions>
                <Button icon={Trash2} label={`Remove ${d.name}`} onClick={() => p.onAsk(d.deviceId)}>
                  Remove
                </Button>
              </Actions>
            )}
          </Section>
        ))}
      </Page>
    </>
  );
}

export function PhonesPage({ client, onAdd, onProblem }: { client: PhonesClient; onAdd: () => void; onProblem: (p: HubProblem) => void }) {
  const [phones, setPhones] = useState<Device[] | null>(null);
  const [problem, setProblem] = useState<HubProblem | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ name: string; words: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** Lists asked for before a removal are old news after it. */
  const turn = useRef(0);
  const load = useCallback(async () => {
    const n = ++turn.current;
    try {
      const list = await client.phones();
      if (n !== turn.current) return;
      setPhones(list);
      setProblem(null);
    } catch (e) {
      if (n !== turn.current) return;
      setProblem(problemOf(e));
      onProblem(problemOf(e));
    }
  }, [client, onProblem]);
  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), LIST_MS);
    return () => {
      clearInterval(t);
      turn.current++;
    };
  }, [load]);
  const remove = async (d: Device) => {
    setBusy(true);
    setFailed(null);
    try {
      await client.removePhone(d.deviceId);
      setPhones((l) => l?.filter((x) => x.deviceId !== d.deviceId) ?? null);
      setAsking(null);
    } catch (e) {
      const p = problemOf(e);
      // Not found: it is gone already; the list says so.
      if (!(p.kind === "error" && p.status === 404)) setFailed({ name: d.name, words: said(p) });
      onProblem(p);
    } finally {
      setBusy(false);
      void load();
    }
  };
  const ask = (id: string | null) => {
    setAsking(id);
    setFailed(null);
  };
  return <PhonesView phones={phones} problem={problem} asking={asking} failed={failed} busy={busy} onAdd={onAdd} onRetry={() => void load()} onAsk={ask} onRemove={(d) => void remove(d)} />;
}

// ---------------------------------------------------------------- Adding one

/** Where adding a phone stands. `gone`: the hub no longer knows this pairing (it restarted). */
export type Adding =
  | { at: "starting" }
  | { at: "failed"; problem: HubProblem }
  | { at: "code"; pairing: Pairing; code: string; addresses: readonly string[] }
  | { at: "compare"; name: string; number: string }
  | { at: "added"; name: string }
  | { at: "refused" }
  | { at: "ended"; why: "expired" | "replaced" | "gone" };

export interface AddPhoneViewProps {
  state: Adding;
  offline: boolean;
  /** Confirming or refusing is under way. */
  busy: boolean;
  /** What the hub said to the last try. */
  refusal: string | null;
  onAdd: () => void;
  onRefuse: () => void;
  onNewCode: () => void;
  onBack: () => void;
}

const ENDED = {
  expired: { title: "The code ran out", body: "No phone was added. A code works for ten minutes." },
  replaced: { title: "This code no longer works", body: "It was cancelled, or another window started adding a phone. No phone was added here." },
  gone: { title: "This code no longer works", body: "The hub restarted. If you had already added the phone, it's in the list." },
};

export function AddPhoneView(p: AddPhoneViewProps) {
  const s = p.state;
  const newCode = (
    <Button variant="primary" icon={RefreshCw} onClick={p.onNewCode}>
      Get a new code
    </Button>
  );
  const back = <BackLink href="#phones" label="Phones" onClick={p.onBack} />;
  const header = (title: string, meta?: string) => <Header back={back} backOnDesktop mark={<Orb state={p.offline ? "offline" : "idle"} />} title={title} meta={meta} />;
  const notices = p.offline ? (
    <Notice icon={CloudOff}>The hub is not answering. Nova keeps trying.</Notice>
  ) : p.refusal ? (
    <Notice icon={CircleAlert} reveal>
      {p.refusal}
    </Notice>
  ) : undefined;
  if (s.at === "starting") {
    return (
      <>
        {header("Add a phone")}
        <StatePanel kind="loading" title="Getting a code" />
      </>
    );
  }
  if (s.at === "failed") {
    return (
      <>
        {header("Add a phone")}
        <ProblemPanel problem={s.problem} what="a code" onRetry={p.onNewCode} />
      </>
    );
  }
  if (s.at === "added") {
    return (
      <>
        {header("Add a phone")}
        <StatePanel kind="empty" icon={CircleCheck} title={`${s.name} is signed in`} body="It stays signed in until you remove it in Phones." takeFocus action={<Button onClick={p.onBack}>See your phones</Button>} />
      </>
    );
  }
  if (s.at === "refused") {
    return (
      <>
        {header("Add a phone")}
        <StatePanel kind="empty" icon={ShieldAlert} title="That phone was not added" body="Its code no longer works. If you were adding your own phone, get a new code and type it only there." takeFocus action={newCode} />
      </>
    );
  }
  if (s.at === "ended") {
    return (
      <>
        {header("Add a phone")}
        <StatePanel kind="empty" icon={TimerOff} {...ENDED[s.why]} takeFocus action={newCode} />
      </>
    );
  }
  if (s.at === "compare") {
    return (
      <>
        {header("Is this your phone?", `It calls itself ${s.name}`)}
        <Page width="reading" notices={notices}>
          <Code label="Your phone must show" value={s.number} />
          <Prose>Look at your phone. Add it only if it shows exactly this number: it will be able to do everything you can do in Nova, except add or remove phones.</Prose>
          <Actions>
            <Button variant="primary" unavailable={p.busy || p.offline} onClick={p.onAdd}>
              Add this phone
            </Button>
            <Button unavailable={p.busy || p.offline} onClick={p.onRefuse}>
              It doesn't match
            </Button>
          </Actions>
        </Page>
      </>
    );
  }
  return (
    <>
      {header("Add a phone", "Waiting for your phone")}
      <Page width="reading" notices={notices}>
        {s.addresses.length === 0 ? (
          <Notice icon={CircleAlert}>No phone can reach this hub yet: it has no address off this machine. Set up Tailscale first (apps/console/README.md says how).</Notice>
        ) : (
          <Section title="1. Put Nova on your phone">
            <Prose>{`With Tailscale on, open ${s.addresses.join(" or ")} in Safari. Tap Share, then Add to Home Screen. Open Nova from its new icon.`}</Prose>
          </Section>
        )}
        <Section title="2. Type this code on it">
          <Code label={`Works once, until ${clock(s.pairing.expiresAt)}`} value={s.code} />
        </Section>
        <Section title="3. Compare the numbers">
          <Prose>Your phone then shows a number, and so does this page. If they're the same, add it.</Prose>
        </Section>
      </Page>
    </>
  );
}

export function AddPhonePage({ client, onBack, onProblem }: { client: PhonesClient; onBack: () => void; onProblem: (p: HubProblem) => void }) {
  const [state, setState] = useState<Adding>({ at: "starting" });
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The pairing on screen, as last seen. */
  const now = useRef<Pairing | null>(null);
  const refused = useRef(false);
  const see = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let gone = false;
    let t: ReturnType<typeof setInterval> | undefined;
    now.current = null;
    refused.current = false;
    setState({ at: "starting" });
    setRefusal(null);
    void (async () => {
      try {
        const r = await client.startPairing();
        // Left meanwhile: nobody is there to confirm it.
        if (gone) return void client.cancelPairing(r.pairing.pairingId).catch(() => {});
        now.current = r.pairing;
        setOffline(false);
        setState({ at: "code", pairing: r.pairing, code: r.code, addresses: r.addresses });
      } catch (e) {
        if (gone) return;
        onProblem(problemOf(e));
        return setState({ at: "failed", problem: problemOf(e) });
      }
      const id = now.current.pairingId;
      let asked = 0;
      let ended = 0;
      const over = (s: Adding) => {
        clearInterval(t);
        now.current = null;
        setState(s);
      };
      see.current = async () => {
        if (gone || now.current === null) return;
        const n = ++asked;
        try {
          const p = await client.pairing(id);
          if (gone || now.current === null || n < ended) return;
          ended = n;
          now.current = p;
          setOffline(false);
          if (p.state === "claimed" && p.claim) setState({ at: "compare", name: p.claim.name, number: numberOfFingerprint(p.claim.fingerprint) });
          else if (p.state === "confirmed") over({ at: "added", name: p.claim?.name ?? "Your phone" });
          else if (p.state === "expired") over({ at: "ended", why: "expired" });
          else if (p.state === "cancelled") over(refused.current ? { at: "refused" } : { at: "ended", why: "replaced" });
        } catch (e) {
          if (gone || now.current === null || n < ended) return;
          const p = problemOf(e);
          onProblem(p);
          setOffline(p.kind === "offline");
          if (p.kind === "error" && p.status === 404) over({ at: "ended", why: "gone" });
        }
      };
      t = setInterval(() => void see.current(), POLL_MS);
    })();
    return () => {
      gone = true;
      clearInterval(t);
      // Left: a code nobody is looking at works for nobody.
      if (now.current) void client.cancelPairing(now.current.pairingId).catch(() => {});
    };
  }, [client, attempt, onProblem]);

  /** Whatever comes of it, the hub is asked how the pairing stands. */
  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setRefusal(null);
    try {
      await run();
    } catch (e) {
      const p = problemOf(e);
      onProblem(p);
      if (p.kind === "offline") setOffline(true);
      else setRefusal(said(p));
    }
    await see.current();
    setBusy(false);
  };
  const add = () => {
    const p = now.current;
    if (p?.claim) void act(() => client.confirmPairing(p.pairingId, p.claim!.fingerprint));
  };
  const refuse = () => {
    const p = now.current;
    refused.current = true;
    if (p) void act(() => client.cancelPairing(p.pairingId));
  };
  return <AddPhoneView state={state} offline={offline} busy={busy} refusal={refusal} onAdd={add} onRefuse={refuse} onNewCode={() => setAttempt((n) => n + 1)} onBack={onBack} />;
}
