// @vitest-environment happy-dom
// This device as the owner's phone (phone.ts): the same rules as the hub's, pairing, signed requests, removal.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairingNumber } from "@nova/contracts/ports/device-registry.port";
import vectors from "../../../../tests/fixtures/device-identity/vectors.json" with { type: "json" };
import { createHubClient, HubRequestError } from "../api.ts";
import type { Fetch, PhonesClient } from "../api.ts";
import { cleanCode, cleanName, numberOf, numberOfFingerprint, Phone, signedMessage } from "../phone.ts";
import type { KeptKey, KeyStore } from "../phone.ts";
import { AddPhonePage, PhonesPage } from "../phones.tsx";
import type { Device, Pairing } from "../wire.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the contract's rules, restated", () => {
  it("the signed message", async () => {
    const { method, path, keyId, ts, nonce, body, message } = vectors.request;
    expect(await signedMessage({ method, target: path, keyId, ts, nonce, body })).toBe(message);
  });
  it("the number", async () => {
    expect(await numberOf(vectors.publicKey)).toBe(pairingNumber(vectors.fingerprint));
    expect(numberOfFingerprint(vectors.fingerprint)).toBe(pairingNumber(vectors.fingerprint));
    for (const f of ["0000-0000-0000-0000-0000-0000-0000-0000", "ffff-ffff-ffff-ffff-ffff-ffff-ffff-ffff", "0000-0000-0007-0000-0000-0000-0000-0000"]) expect(numberOfFingerprint(f)).toBe(pairingNumber(f));
  });
});

it("a code and a name as people type them", () => {
  for (const c of ["k7qm4t2x", " K7QM 4T2X ", "K7QM-4T2X", "k7qm–4t2x"]) expect(cleanCode(c)).toBe("K7QM-4T2X");
  expect(cleanCode("OIL0 1234")).toBe("0110-1234");
  for (const c of ["", "K7QM-4T2", "K7QM-4T2XX", "UUUU-UUUU"]) expect(cleanCode(c), c).toBeNull();
  expect(cleanName(" Jeremy’s  iPhone ")).toBe("Jeremy's iPhone");
  for (const n of ["", " ", "\u{1F4F1}", "x".repeat(65)]) expect(cleanName(n), n).toBeNull();
});

let kept: KeptKey | null;
const keys: KeyStore = { get: async () => kept, set: async (k) => void (kept = k && { ...k }) };
let hub: (path: string, init: RequestInit) => Response;
let asked: { path: string; init: RequestInit; auth: string }[];
const fetchIt: Fetch = async (path, init = {}) => {
  asked.push({ path, init, auth: (init.headers as Record<string, string>)["authorization"] ?? "" });
  return hub(path, init);
};
const refuse = (reason: string, hubTime = new Date().toISOString()) => Response.json({ error: { code: "permission-denied", message: "no", retryable: false }, refusal: { reason, hubTime } }, { status: 401 });
beforeEach(() => {
  kept = null;
  asked = [];
  (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL("https://nova.example.ts.net/");
});
afterEach(() => vi.useRealTimers());

async function paired(): Promise<Phone> {
  const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
  kept = { privateKey: pair.privateKey, publicKey: "x", name: "iPhone", deviceId: "dev-1" };
  const phone = new Phone(fetchIt, keys);
  await vi.waitFor(() => expect(phone.get().is).toBe("paired"));
  return phone;
}
const clientOf = (phone: Phone) => createHubClient(fetchIt, { signer: phone });
const OK = () => Response.json({ status: "healthy", sessions: [], seats: [] });

describe("pairing", () => {
  it("claims the code with a key that can't be taken out, shows its number, and signs in once confirmed", async () => {
    let state: "claimed" | "confirmed" = "claimed";
    let claim: Record<string, unknown> = {};
    hub = (path, init) => {
      if (path === "/api/device/claim") {
        claim = JSON.parse(String(init.body));
        return Response.json({ pairingId: "pair-1" }, { status: 201 });
      }
      return Response.json({ pairingId: "pair-1", state, ...(state === "confirmed" ? { deviceId: "dev-9" } : {}) });
    };
    const phone = new Phone(fetchIt, keys);
    await vi.waitFor(() => expect(phone.get().is).toBe("none"));
    expect(await phone.pair("k7qm 4t2x", "iPhone")).toBeNull();
    expect(claim).toMatchObject({ code: "K7QM-4T2X", kind: "phone", name: "iPhone" });
    expect(kept!.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", kept!.privateKey)).rejects.toThrow();
    const number = await numberOf(String(claim["publicKey"]));
    expect(phone.get()).toEqual({ is: "waiting", name: "iPhone", number });
    // The app is closed and opened again: it still waits for the same pairing.
    const again = new Phone(fetchIt, keys);
    await vi.waitFor(() => expect(again.get()).toEqual({ is: "waiting", name: "iPhone", number }));
    state = "confirmed";
    await again.check();
    expect(again.get()).toEqual({ is: "paired", name: "iPhone" });
    expect(kept!.deviceId).toBe("dev-9");
    expect(await again.sign("GET", "/health", "")).toMatch(/^Nova-Device-Sig-V1 key="device:dev-9", ts="\d{13}", nonce="[\w-]{22}", sig="[\w-]{86}"$/);
  });
  it("a wrong code, a name the hub can't take, no answer: says which, and stays", async () => {
    const phone = new Phone(fetchIt, keys);
    await vi.waitFor(() => expect(phone.get().is).toBe("none"));
    hub = () => Response.json({ error: { code: "permission-denied", message: "no", retryable: false } }, { status: 403 });
    expect((await phone.pair("K7QM-4T2X", "iPhone"))?.at).toBe("code");
    expect(asked).toHaveLength(1);
    expect((await phone.pair("nope", "iPhone"))?.at).toBe("code");
    expect((await phone.pair("K7QM-4T2X", ""))?.at).toBe("name");
    expect(asked).toHaveLength(1); // not asked of the hub
    hub = () => {
      throw new TypeError("Load failed");
    };
    expect((await phone.pair("K7QM-4T2X", "iPhone"))?.at).toBe("hub");
    expect(phone.get().is).toBe("none");
  });
  for (const [what, answer, why] of [
    ["turned down at the desk", () => Response.json({ state: "cancelled" }), "declined"],
    ["run out", () => Response.json({ state: "expired" }), "ended"],
    ["forgotten by a hub that restarted", () => refuse("unknown-device"), "ended"],
  ] as const) {
    it(`${what}: the key goes, and it says so`, async () => {
      hub = (path) => (path === "/api/device/claim" ? Response.json({ pairingId: "pair-1" }, { status: 201 }) : answer());
      const phone = new Phone(fetchIt, keys);
      await phone.pair("K7QM-4T2X", "iPhone");
      await phone.check();
      expect(phone.get()).toEqual({ is: "none", why });
      await vi.waitFor(() => expect(kept).toBeNull());
    });
  }
  it("a phone that can't keep the key is told, before the code is spent", async () => {
    const phone = new Phone(fetchIt, { get: async () => null, set: async () => Promise.reject(new Error("blocked")) });
    await phone.pair("K7QM-4T2X", "iPhone");
    expect(phone.get()).toEqual({ is: "unsupported", why: "storage" });
    expect(asked).toEqual([]);
  });
});

describe("signed in", () => {
  it("every request is signed, over the very address fetch sends and its body; no two alike", async () => {
    hub = OK;
    const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
    kept = { privateKey: pair.privateKey, publicKey: "x", name: "iPhone", deviceId: "dev-1" };
    const c = clientOf(new Phone(fetchIt, keys));
    await c.health();
    await c.seats({ namespace: "client/it's" });
    await c.answerAgent("run-1", "naïve").catch(() => {});
    expect(new Set(asked.map((a) => a.auth)).size).toBe(3);
    const part = (h: string, k: string) => new RegExp(`${k}="([^"]*)"`).exec(h)![1]!;
    for (const { path, init, auth } of asked) {
      const u = new URL(path, "https://nova.example.ts.net/");
      const m = await signedMessage({ method: init.method ?? "GET", target: u.pathname + u.search, keyId: part(auth, "key"), ts: part(auth, "ts"), nonce: part(auth, "nonce"), body: (init.body as string | undefined) ?? "" });
      expect(await crypto.subtle.verify("Ed25519", pair.publicKey, Buffer.from(part(auth, "sig"), "base64url"), Buffer.from(m)), path).toBe(true);
    }
  });
  it("the phone's clock is wrong: takes the hub's, and asks once more", async () => {
    const c = clientOf(await paired());
    const hubNow = Date.now() + 3_600_000;
    let n = 0;
    hub = () => (n++ === 0 ? refuse("clock-skew", new Date(hubNow).toISOString()) : OK());
    await c.health();
    const ts = Number(/ts="(\d+)"/.exec(asked[1]!.auth)![1]);
    expect(Math.abs(ts - hubNow)).toBeLessThan(5000);
    hub = () => refuse("clock-skew");
    asked = [];
    await expect(c.health()).rejects.toMatchObject({ problem: { kind: "error" } });
    expect(asked).toHaveLength(2);
  });
  it("the browser sent a message twice: not known whether it arrived, never 'not sent' and never signed out", async () => {
    const phone = await paired();
    hub = () => refuse("replay");
    await expect(clientOf(phone).send("s-1", "hi", "x")).rejects.toMatchObject({ problem: { kind: "offline" } });
    expect(asked).toHaveLength(1);
    expect(phone.get().is).toBe("paired");
  });
  it("removed at the desk: signed out, and the key is gone", async () => {
    const phone = await paired();
    hub = () => refuse("unknown-device");
    await expect(clientOf(phone).health()).rejects.toMatchObject({ problem: { kind: "signed-out" } });
    expect(phone.get()).toEqual({ is: "none", why: "removed" });
    await vi.waitFor(() => expect(kept).toBeNull());
    expect(await phone.sign("GET", "/health", "")).toBeNull();
  });
  it("any other refusal, or none in the hub's form, is no reason to forget the key", async () => {
    const phone = await paired();
    for (const r of [() => refuse("bad-signature"), () => new Response("no", { status: 401 })]) {
      hub = r;
      await expect(clientOf(phone).health()).rejects.toBeInstanceOf(HubRequestError);
      expect(phone.get().is).toBe("paired");
    }
  });
  it("signing out tells the hub, and forgets the key whatever it answers", async () => {
    const phone = await paired();
    hub = () => {
      throw new TypeError("Load failed");
    };
    await phone.leave();
    expect(asked.at(-1)).toMatchObject({ path: "/api/device/unpair" });
    expect(phone.get()).toEqual({ is: "none", why: "left" });
    expect(kept).toBeNull();
  });
});

describe("at the desk", () => {
  let host: HTMLDivElement;
  const FP = vectors.fingerprint;
  let pairing: Pairing;
  let phones: Device[];
  let calls: string[];
  const client: PhonesClient = {
    phones: async () => phones,
    startPairing: async () => (calls.push("start"), (pairing = { pairingId: "pair-1", state: "open", expiresAt: "2026-12-06T12:00:00Z" }), { pairing, code: "K7QM-4T2X", addresses: ["https://nova.example.ts.net/"] }),
    pairing: async () => pairing,
    confirmPairing: async (id, fp) => (calls.push(`confirm ${fp}`), void (pairing = { ...pairing, state: "confirmed" })),
    cancelPairing: async () => (calls.push("cancel"), void (pairing = { ...pairing, state: "cancelled" })),
    removePhone: async (id) => (calls.push(`remove ${id}`), void (phones = phones.filter((p) => p.deviceId !== id))),
  };
  let unmount: () => void;
  const show = async (el: ReturnType<typeof createElement>) => {
    const root = createRoot(host);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(el));
    await pass(1);
  };
  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const click = async (words: string) => {
    const b = [...host.querySelectorAll("button")].find((x) => x.textContent === words);
    expect(b, words).toBeDefined();
    await act(async () => b!.click());
    await pass(1);
  };
  const noop = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement("div"));
    calls = [];
    phones = [];
  });
  afterEach(() => {
    unmount();
    host.remove();
  });
  const add = () => show(createElement(AddPhonePage, { client, onBack: noop, onProblem: noop }));
  const claim = () => (pairing = { ...pairing, state: "claimed", claim: { name: "iPhone", fingerprint: FP } });

  it("shows the code; the phone's number to compare only once a phone gave it; adds that very key", async () => {
    await add();
    expect(host.textContent).toContain("K7QM-4T2X");
    expect(host.textContent).not.toContain("Add this phone");
    claim();
    await pass(2100);
    expect(host.textContent).toContain(pairingNumber(FP));
    expect(host.textContent).not.toContain("K7QM");
    await click("Add this phone");
    expect(calls).toEqual(["start", `confirm ${FP}`]);
    expect(host.textContent).toContain("iPhone is signed in");
  });
  it("it doesn't match: not added", async () => {
    await add();
    claim();
    await pass(2100);
    await click("It doesn't match");
    expect(calls).toEqual(["start", "cancel"]);
    expect(host.textContent).toContain("That phone was not added");
    await click("Get a new code");
    expect(host.textContent).toContain("K7QM-4T2X");
  });
  it("leaving the page ends the code; one that ran out says so", async () => {
    await add();
    pairing = { ...pairing, state: "expired" };
    await pass(2100);
    expect(host.textContent).toContain("The code ran out");
    unmount();
    expect(calls).toEqual(["start"]);
    await add();
    unmount();
    expect(calls).toEqual(["start", "start", "cancel"]);
  });
  it("removing a phone is asked first", async () => {
    phones = [{ deviceId: "dev-1", kind: "phone", name: "iPhone", pairedAt: "2026-12-06T12:00:00Z" }];
    await show(createElement(PhonesPage, { client, onAdd: noop, onProblem: noop }));
    expect(host.textContent).toContain("Not yet");
    await click("Remove");
    expect(calls).toEqual([]);
    await click("Remove it");
    expect(calls).toEqual(["remove dev-1"]);
    expect(host.textContent).toContain("No phones yet");
  });
  it("a removal that failed never reads as done", async () => {
    phones = [{ deviceId: "dev-1", kind: "phone", name: "iPhone", pairedAt: "2026-12-06T12:00:00Z" }];
    const failing: PhonesClient = { ...client, removePhone: async () => Promise.reject(new HubRequestError({ kind: "offline" })) };
    await show(createElement(PhonesPage, { client: failing, onAdd: noop, onProblem: noop }));
    await click("Remove");
    await click("Remove it");
    expect(host.textContent).toContain("iPhone may still be signed in");
  });
});
