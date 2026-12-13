// This device as the owner's phone: the key it signs in with, and pairing it.
//
// The key is made here, kept in IndexedDB as a WebCrypto key that can't be
// read back out (not by this page either), and signs every request
// (Nova-Device-Sig-V1, contracts/ports/device-registry.port.ts; the hub keeps
// the public half). So there is no secret to copy, send or leak, only a key a
// page of this origin can use while it is open. It lasts until the owner
// removes the phone at the hub's machine, or signs out here.
//
// The rules of that port are restated here (the console imports no contract);
// src/test/paired-phone.test.ts holds them to its shared vectors.

import type { Fetch, RequestSigner } from "./api.ts";

export type PhoneState =
  | { is: "loading" }
  /** It can't keep a key or sign with one. `plain`: the page came over plain http. */
  | { is: "unsupported"; why: "old" | "plain" | "storage" }
  /** Not paired. `why`: what just ended. */
  | { is: "none"; why?: "removed" | "declined" | "ended" | "left" }
  /** The code was right: the owner compares `number` with the one at the desk. */
  | { is: "waiting"; name: string; number: string }
  | { is: "paired"; name: string };

/** What is kept on the phone. Without a pairingId or a deviceId, a pairing that got no further. */
export interface KeptKey {
  privateKey: CryptoKey;
  /** Raw, base64url. */
  publicKey: string;
  name: string;
  pairingId?: string;
  deviceId?: string;
}

export interface KeyStore {
  get(): Promise<KeptKey | null>;
  /** null forgets it. */
  set(key: KeptKey | null): Promise<void>;
}

const te = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: ArrayBuffer | Uint8Array<ArrayBuffer>) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const newNonce = () => b64(crypto.getRandomValues(new Uint8Array(16)));

/** The message one request's signature is over. */
export async function signedMessage(r: { method: string; target: string; keyId: string; ts: string; nonce: string; body: string }): Promise<string> {
  return ["nova-device-sig-v1", r.method, r.target, r.keyId, r.ts, r.nonce, hex(await crypto.subtle.digest("SHA-256", te.encode(r.body)))].join("\n");
}

/** The six digits both screens show, made from the phone's public key (pairingNumber in the port). */
export async function numberOf(publicKey: string): Promise<string> {
  return numberOfFingerprint(hex(await crypto.subtle.digest("SHA-256", unb64(publicKey))).slice(0, 32));
}

/** The same, from the fingerprint the hub gives the desk. */
export function numberOfFingerprint(fingerprint: string): string {
  const n = String(Number.parseInt(fingerprint.replaceAll("-", "").slice(0, 12), 16) % 1_000_000).padStart(6, "0");
  return `${n.slice(0, 3)} ${n.slice(3)}`;
}

/** A typed code as the hub knows it, or null when it can't be one. */
export function cleanCode(typed: string): string | null {
  const c = typed.toUpperCase().replace(/[^A-Z0-9]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(c) ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
}

/** A typed name as the hub takes it, or null. */
export function cleanName(typed: string): string | null {
  const n = typed.trim().replace(/[‘’]/g, "'").replace(/\s+/g, " ");
  return /^[A-Za-z0-9][A-Za-z0-9 ._'-]{0,63}$/.test(n) ? n : null;
}

export const isIos = (nav: Navigator = navigator): boolean => /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
/** Opened from its own icon rather than in a browser's tab. */
export const isInstalled = (): boolean => (navigator as { standalone?: boolean }).standalone === true || globalThis.matchMedia?.("(display-mode: standalone)").matches === true;

/** Storage that neither answers nor fails counts as failed: the app must open. */
const STORAGE_MS = 4000;

export function indexedDbKeys(): KeyStore {
  const run = <T>(mode: IDBTransactionMode, ask: (s: IDBObjectStore) => { readonly result: T }): Promise<T> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("the phone's storage does not answer")), STORAGE_MS);
      const fail = (e: unknown) => (clearTimeout(t), reject(e instanceof Error ? e : new Error("the phone's storage failed")));
      try {
        const open = indexedDB.open("nova-phone", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("key");
        open.onerror = () => fail(open.error);
        open.onsuccess = () => {
          const db = open.result;
          try {
            const tx = db.transaction("key", mode);
            const r = ask(tx.objectStore("key"));
            tx.oncomplete = () => (clearTimeout(t), db.close(), resolve(r.result));
            tx.onabort = () => (db.close(), fail(tx.error));
          } catch (e) {
            db.close();
            fail(e);
          }
        };
      } catch (e) {
        fail(e);
      }
    });
  return {
    get: async () => ((await run("readonly", (s) => s.get("phone"))) as KeptKey | undefined) ?? null,
    set: async (key) => void (await run<unknown>("readwrite", (s) => (key ? s.put(key, "phone") : s.delete("phone")))),
  };
}

export type PairRefusal = { at: "code" | "name"; words: string } | { at: "hub"; words: string };

const POLL_MS = 2000;
const ANSWER_MS = 10_000;
const OFFLINE = "The hub is not answering. Check that Tailscale is on, then try again.";
type Json = Record<string, unknown>;

export class Phone implements RequestSigner {
  #state: PhoneState = { is: "loading" };
  #kept: KeptKey | null = null;
  /** The hub's clock less this phone's, in ms. */
  #offset = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #ready: Promise<void>;
  readonly #fetch: Fetch;
  readonly #keys: KeyStore;

  constructor(fetchImpl: Fetch, keys: KeyStore = indexedDbKeys()) {
    this.#fetch = fetchImpl;
    this.#keys = keys;
    this.#ready = this.#start();
  }

  get = (): PhoneState => this.#state;
  subscribe = (f: () => void): (() => void) => {
    this.#listeners.add(f);
    return () => void this.#listeners.delete(f);
  };
  #set(s: PhoneState): void {
    this.#state = s;
    clearTimeout(this.#timer);
    if (s.is === "waiting") this.#timer = setTimeout(() => void this.check(), POLL_MS);
    for (const f of this.#listeners) f();
  }

  async #start(): Promise<void> {
    if (!globalThis.crypto?.subtle) return this.#set({ is: "unsupported", why: globalThis.isSecureContext === false ? "plain" : "old" });
    try {
      this.#kept = await this.#keys.get();
    } catch {
      return this.#set({ is: "unsupported", why: "storage" });
    }
    const k = this.#kept;
    if (k?.deviceId !== undefined) return this.#set({ is: "paired", name: k.name });
    if (k?.pairingId !== undefined) {
      this.#set({ is: "waiting", name: k.name, number: await numberOf(k.publicKey) });
      return void this.check();
    }
    this.#set({ is: "none" });
  }

  async #forget(why: "removed" | "declined" | "ended" | "left"): Promise<void> {
    const was = this.#kept;
    this.#kept = null;
    this.#set({ is: "none", why });
    try {
      // Another window of the app may have paired again meanwhile: only this key goes.
      if ((await this.#keys.get())?.publicKey === was?.publicKey) await this.#keys.set(null);
    } catch {
      // Nothing can be read there; the hub does not know the key either.
    }
  }

  async #authorization(k: KeptKey, keyId: string, method: string, target: string, body: string): Promise<string> {
    const ts = String(Date.now() + this.#offset);
    const nonce = newNonce();
    const sig = b64(await crypto.subtle.sign("Ed25519", k.privateKey, te.encode(await signedMessage({ method, target, keyId, ts, nonce, body }))));
    return `Nova-Device-Sig-V1 key="${keyId}", ts="${ts}", nonce="${nonce}", sig="${sig}"`;
  }

  async sign(method: string, target: string, body: string): Promise<string | null> {
    await this.#ready;
    const k = this.#kept;
    return k?.deviceId !== undefined ? this.#authorization(k, `device:${k.deviceId}`, method, target, body) : null;
  }

  refused(refusal: { reason: string; hubTime?: string }, authorization: string): "again" | "repeated" | "no" {
    if (refusal.reason === "clock-skew" || refusal.reason === "predates-restart") {
      const hub = Date.parse(refusal.hubTime ?? "");
      if (Number.isFinite(hub)) this.#offset = hub - Date.now();
      return "again";
    }
    if (refusal.reason === "replay") return "repeated";
    const id = this.#kept?.deviceId;
    if (refusal.reason === "unknown-device" && id !== undefined && authorization.includes(`key="device:${id}"`)) void this.#forget("removed");
    return "no";
  }

  async #ask(method: string, path: string, body: string | undefined, authorization?: string): Promise<{ status: number; json: Json } | null> {
    try {
      const res = await this.#fetch(path, {
        method,
        ...(body !== undefined ? { body } : {}),
        headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(authorization ? { authorization } : {}) },
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      return { status: res.status, json: (await res.json()) as Json };
    } catch {
      return null;
    }
  }

  /** Claims the code the desk shows. Resolves with why not, or null: now waiting for the owner at the desk. */
  async pair(typedCode: string, typedName: string): Promise<PairRefusal | null> {
    const code = cleanCode(typedCode);
    if (!code) return { at: "code", words: "The code is 8 letters and digits, like K7QM-4T2X. Check it against the screen at your desk." };
    const name = cleanName(typedName);
    if (!name) return { at: "name", words: "Use plain letters, digits and spaces, e.g. Jeremy's iPhone." };
    let k: KeptKey;
    try {
      const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
      k = { privateKey: pair.privateKey, publicKey: b64(await crypto.subtle.exportKey("raw", pair.publicKey)), name };
    } catch {
      this.#set({ is: "unsupported", why: "old" });
      return null;
    }
    try {
      await this.#keys.set(k); // before the code is spent
    } catch {
      this.#set({ is: "unsupported", why: "storage" });
      return null;
    }
    const platform = { os: isIos() ? "ios" : /Android/.test(navigator.userAgent) ? "android" : "other", arch: "unknown" };
    const r = await this.#ask("POST", "/api/device/claim", JSON.stringify({ code, publicKey: k.publicKey, name, platform, nonce: newNonce(), kind: "phone" }));
    if (!r) return { at: "hub", words: OFFLINE };
    if (r.status === 403) return { at: "code", words: "That code isn't right, or it has run out. Check it against the screen at your desk, or get a new one there." };
    const pairingId = r.json?.["pairingId"];
    if (r.status !== 201 || typeof pairingId !== "string") {
      const said = (r.json?.["error"] as { message?: unknown } | undefined)?.message;
      return { at: "hub", words: typeof said === "string" ? `The hub said: ${said}` : OFFLINE };
    }
    k.pairingId = pairingId;
    this.#kept = k;
    try {
      await this.#keys.set(k);
    } catch {
      // It goes on while the app stays open; `check` keeps it again.
    }
    this.#set({ is: "waiting", name, number: await numberOf(k.publicKey) });
    return null;
  }

  /** Whether the owner has confirmed this phone. Asked every two seconds while it waits. */
  check = async (): Promise<void> => {
    clearTimeout(this.#timer);
    const k = this.#kept;
    if (this.#state.is !== "waiting" || k?.pairingId === undefined) return;
    const path = "/api/device/pairing";
    const r = await this.#ask("GET", path, undefined, await this.#authorization(k, `pairing:${k.pairingId}`, "GET", path, ""));
    if (this.#kept !== k) return;
    const refusal = r?.status === 401 ? (r.json?.["refusal"] as { reason?: string; hubTime?: string } | undefined) : undefined;
    if (refusal?.reason === "unknown-device") return this.#forget("ended");
    if (refusal?.reason) this.refused({ ...refusal, reason: refusal.reason }, "");
    const state = r?.status === 200 ? r.json?.["state"] : undefined;
    const deviceId = r?.json?.["deviceId"];
    if (state === "cancelled") return this.#forget("declined");
    if (state === "expired") return this.#forget("ended");
    if (state === "confirmed" && typeof deviceId === "string") {
      k.deviceId = deviceId;
      try {
        await this.#keys.set(k);
      } catch {
        // Signed in while the app stays open; opened again, it asks from where it was.
      }
      void navigator.storage?.persist?.().catch(() => {});
      return this.#set({ is: "paired", name: k.name });
    }
    this.#timer = setTimeout(() => void this.check(), POLL_MS);
  };

  /** Stops waiting. A phone confirmed after all has no key any more. */
  cancel = (): void => void this.#forget("left");

  /** Takes this phone off the hub, and forgets its key whatever the hub says. */
  leave = async (): Promise<void> => {
    const path = "/api/device/unpair";
    const authorization = await this.sign("POST", path, "");
    await this.#forget("left");
    if (authorization) await this.#ask("POST", path, undefined, authorization);
  };
}
