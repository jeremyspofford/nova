// Every session this console has opened, kept for as long as the app runs,
// whatever is on screen: its messages, the replies coming in and what became
// of the last Send. Events go to their session by id, on screen or not, and
// the hub's list is merged in (conversation.ts), so no change of view,
// connection or sign-in takes away what is known.
//
// The hub is the truth. The open session's list is asked for again at every
// refresh the hub answers (`ask`), and more often while a reply is being
// written that no stream here brings; what is kept here only is what the hub
// cannot know or has not said yet (a Send or a delete whose answer was lost, a
// reply streaming in), and it ends with the hub's answer.
//
// A Send that may have been stored (send.ts) is settled before anything else
// is sent in that session: the hub is asked for the messages, and the Send's
// id says exactly whether it is there. Until then nothing more goes out. The
// last Send of each session is also kept in sessionStorage, next to the
// Composer's draft, so a reload of the tab doesn't forget to ask.

import { settleSend } from "@nova/design-system";
import type { SendResult } from "@nova/design-system";
import type { HubClient, HubProblem } from "./api.ts";
import { problemOf } from "./api.ts";
import { conversationOf, emptySession, mergeList, removeFrom, repliesOpen, turnEvent } from "./conversation.ts";
import type { Conversation, SessionState } from "./conversation.ts";
import { draftKeyOf } from "./screens.tsx";
import type { ActionProblem } from "./screens.tsx";
import { busyCause, EARLIER_SAVED, EARLIER_UNSETTLED, newSendId, notAmongSaved, replyEvent, SAVED_AFTER_ALL, sendMessage, STILL_UNCONFIRMED, storedSend } from "./send.ts";
import type { ChatMessage, ChatStreamEvent, Seat } from "./wire.ts";

/** A session's last Send, until the hub is known to have stored it. */
interface Attempt {
  sendId: string;
  text: string;
  state: "sending" | "unsettled" | "absent";
}

interface Kept {
  state: SessionState;
  /** The hub's list came at least once. */
  loaded: boolean;
  loading: boolean;
  /** Why the last fetch of the list failed. */
  loadProblem: HubProblem | null;
  /** A delete that was refused, or whose answer was lost, until the hub's list says what happened. */
  actionProblem: ActionProblem | null;
}
const nothing: Kept = { state: emptySession, loaded: false, loading: false, loadProblem: null, actionProblem: null };

export interface SessionView {
  conv: Conversation;
  loading: boolean;
  loadProblem: HubProblem | null;
  actionProblem: ActionProblem | null;
  unconfirmedSend: boolean;
}

const STORED = "nova-sends";
/** How long a Send waits for the hub to say whether its seat is busy. */
const ASK_MS = 3000;

function storedAttempts(): Map<string, Attempt> {
  try {
    const all = Object.entries(JSON.parse(sessionStorage.getItem(STORED) ?? "{}") as Record<string, Attempt>);
    // A Send in flight when the tab was reloaded: the hub may have it.
    return new Map(all.map(([id, a]) => [id, a.state === "sending" ? { ...a, state: "unsettled" } : a]));
  } catch {
    return new Map();
  }
}

export class ChatSessions {
  /** The stream of a send ended, however it ended. */
  afterSend: () => void = () => {};
  onProblem: (p: HubProblem) => void = () => {};
  /** The sessions with a reply coming in. A new set at each change. */
  live: ReadonlySet<string> = new Set();

  readonly #client: HubClient;
  #kept = new Map<string, Kept>();
  readonly #attempts = storedAttempts();
  /** One number per list asked for; by session, the latest that answered and how many are out. */
  #asked = 0;
  readonly #merged = new Map<string, number>();
  readonly #out = new Map<string, number>();
  /** Who is signed in, counted: what was asked for before a sign-out is not kept after it. */
  #reader = 0;
  readonly #streams = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  #version = 0;

  constructor(client: HubClient) {
    this.#client = client;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  version = (): number => this.#version;

  /** What the session shows. */
  view(id: string | null): SessionView {
    const k = this.#get(id ?? "");
    return {
      conv: conversationOf(k.state),
      loading: k.loading && !k.loaded,
      // The hub being down hides nothing already here; an error about the session itself does.
      loadProblem: k.loaded && k.loadProblem?.kind !== "error" ? null : k.loadProblem,
      actionProblem: k.actionProblem,
      unconfirmedSend: id !== null && this.#attempts.get(id)?.state === "unsettled",
    };
  }

  /** The session is opened (or opened again). */
  async load(id: string): Promise<void> {
    this.#set(id, { loading: true, actionProblem: null, ...(this.#get(id).loaded ? {} : { loadProblem: null }) });
    try {
      await this.#fetch(id);
    } catch (e) {
      const p = problemOf(e);
      this.#set(id, { loadProblem: p });
      this.onProblem(p);
    } finally {
      this.#set(id, { loading: false });
    }
  }

  /** Asks the hub how the session is now. What is on screen stays until it answers; the next refresh asks again whatever comes of it. */
  async ask(id: string): Promise<void> {
    if ((this.#out.get(id) ?? 0) > 0) return;
    try {
      await this.#fetch(id);
    } catch (e) {
      const p = problemOf(e);
      // With messages to show, only the session being gone for this device takes them away.
      if (!this.#get(id).loaded || (p.kind === "error" && (p.status === 403 || p.status === 404))) this.#set(id, { loadProblem: p });
      this.onProblem(p);
    }
  }

  /** A reply is being written that no stream here brings: worth asking for soon. */
  waiting(id: string): boolean {
    return repliesOpen(this.#get(id).state);
  }

  /** A Send may not have been stored: signing out would lose its text. */
  unsent(): boolean {
    return [...this.#attempts.values()].some((a) => a.state !== "absent");
  }

  /** "sent" once the hub has stored the message; otherwise why not, and the Composer keeps the text. Nothing is queued (send.ts). */
  async send(id: string, text: string): Promise<SendResult> {
    const reader = this.#reader;
    const mine = () => reader === this.#reader;
    const earlier = this.#attempts.get(id);
    if (earlier?.state === "unsettled") {
      // White space at the ends is no other message.
      const same = earlier.text.trim() === text.trim();
      let saved: boolean;
      try {
        saved = storedSend(await this.#fetch(id), earlier.sendId) !== undefined;
      } catch (e) {
        this.onProblem(problemOf(e));
        return same ? { unconfirmed: STILL_UNCONFIRMED } : { notSent: EARLIER_UNSETTLED };
      }
      // Signed out meanwhile: the text is nobody's here any more.
      if (!mine()) return { notSent: "signed out." };
      // The hub answered: the rest of the app hears it now, not at the next refresh.
      if (saved) this.afterSend();
      if (saved) return same ? { saved: SAVED_AFTER_ALL } : { notSent: EARLIER_SAVED };
    }
    const busy = await this.#busySeat(id);
    if (!mine()) return { notSent: "signed out." };
    if (busy) {
      this.afterSend();
      return { notSent: `${busy.label} is busy answering a message. Send it when that's done.`, cause: busyCause(busy.id) };
    }
    const last = this.#attempts.get(id);
    const sendId = last?.state === "absent" && last.text === text ? last.sendId : newSendId();
    this.#attempt(id, { sendId, text, state: "sending" });
    return sendMessage(this.#client, id, text, {
      sendId,
      onEvent: (e) => mine() && this.#event(id, sendId, e),
      onFate: (fate) => {
        // Only while it is still this Send: a later one has its own fate.
        if (mine() && this.#attempts.get(id)?.sendId === sendId) this.#attempt(id, fate === "unsettled" || fate === "absent" ? { sendId, text, state: fate } : null);
      },
      onLive: (on) => mine() && this.#stream(id, on ? 1 : -1),
      onProblem: (p) => this.onProblem(p),
      afterSend: () => this.afterSend(),
    });
  }

  /**
   * The session's seat if it is on a turn: the hub would save a message sent
   * now, and nothing would answer it. Asked of the hub at each Send, as what
   * was known before may be out of date; null too when the hub doesn't say
   * (it then has the last word about the message), when the seat's usage limit
   * moves the session, and when the turn is this session's own that nobody
   * hears any more (the hub ends that one for the new message).
   */
  async #busySeat(id: string): Promise<Seat | null> {
    const ask = async () => {
      const [session, { seats }] = await Promise.all([this.#client.session(id), this.#client.seats()]);
      const seat = seats.find((s) => s.id === session.seatId);
      if (!seat?.busy || !seat.connected || seat.availability.state !== "available") return null;
      return (await this.#client.messages(id)).some((m) => m.reply?.state === "running" && m.reply.unheard) ? null : seat;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ASK_MS)));
    try {
      return await Promise.race([ask().catch(() => null), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async deleteMessage(id: string, messageId: string): Promise<void> {
    this.#set(id, { actionProblem: null });
    try {
      await this.#client.deleteMessage(id, messageId);
      this.#set(id, { state: removeFrom(this.#get(id).state, messageId) });
    } catch (e) {
      const p = problemOf(e);
      this.onProblem(p);
      const refused = p.kind === "signed-out" || (p.kind === "error" && p.status >= 400 && p.status < 500 && p.status !== 404 && p.error.code !== "upstream-error");
      if (refused) return this.#set(id, { actionProblem: { action: "delete", messageId, problem: p } });
      // The answer was lost, or it says there is no such message (already deleted: here, by the browser's own repeat, in another tab): the hub's list says whether it is gone.
      const reader = this.#reader;
      try {
        const there = (await this.#fetch(id)).some((m) => m.id === messageId);
        if (there && reader === this.#reader) this.#set(id, { actionProblem: { action: "delete", messageId, problem: p } });
      } catch {
        if (reader === this.#reader) this.#set(id, { actionProblem: { action: "delete", messageId, problem: p, unsure: true } });
      }
    }
  }

  /** The owner signed out: nothing read or written so far is kept for whoever signs in next. */
  forget = (): void => {
    this.#reader++;
    this.#kept = new Map();
    this.#attempts.clear();
    this.#streams.clear();
    this.live = new Set();
    try {
      sessionStorage.removeItem(STORED);
    } catch {
      // Nothing stored.
    }
    this.#changed();
  };

  /** Fetches the hub's list, merges it in, and settles the Send that was over but not known to be stored when it was asked for (also one that looked absent: a copy of it may land late). */
  async #fetch(id: string): Promise<ChatMessage[]> {
    const { state: before, actionProblem } = this.#get(id);
    const known = new Set(before.messages.map((m) => m.id));
    const asked = this.#attempts.get(id);
    const reader = this.#reader;
    const n = ++this.#asked;
    let messages: ChatMessage[];
    this.#out.set(id, (this.#out.get(id) ?? 0) + 1);
    try {
      messages = await this.#client.messages(id);
    } finally {
      this.#out.set(id, this.#out.get(id)! - 1);
    }
    if (reader !== this.#reader) return messages;
    // One that was asked for earlier and comes later is older news.
    if (n > (this.#merged.get(id) ?? 0)) {
      this.#merged.set(id, n);
      const k = this.#get(id);
      const state = mergeList(k.state, messages, known);
      // Nothing new: nothing is drawn again.
      if (!k.loaded || k.loadProblem || JSON.stringify([state.messages, state.turns]) !== JSON.stringify([k.state.messages, k.state.turns])) this.#set(id, { state, loaded: true, loadProblem: null });
    }
    // A delete that failed before this was asked: the message being gone ends it, the message being there says it was not deleted.
    if (actionProblem && this.#get(id).actionProblem === actionProblem) {
      if (!messages.some((m) => m.id === actionProblem.messageId)) this.#set(id, { actionProblem: null });
      else if (actionProblem.unsure) this.#set(id, { actionProblem: { ...actionProblem, unsure: false } });
    }
    // A list asked for before the Send ended says nothing about it.
    if (asked && asked.state !== "sending" && this.#attempts.get(id) === asked) this.#settle(id, asked, messages);
    return messages;
  }

  #settle(id: string, a: Attempt, messages: readonly ChatMessage[]): void {
    const mine = storedSend(messages, a.sendId);
    if (mine) {
      this.#attempt(id, null);
      this.#event(id, a.sendId, { type: "owner-message", message: mine });
      this.#event(id, a.sendId, replyEvent(messages, mine.id));
      settleSend(draftKeyOf(id), { saved: SAVED_AFTER_ALL }, a.text);
    } else if (a.state === "unsettled") {
      this.#attempt(id, { ...a, state: "absent" });
      settleSend(draftKeyOf(id), { notSent: notAmongSaved(null) }, a.text);
    }
  }

  #event(id: string, turn: string, e: ChatStreamEvent): void {
    this.#set(id, { state: turnEvent(this.#get(id).state, turn, e) });
  }

  #stream(id: string, by: 1 | -1): void {
    this.#streams.set(id, (this.#streams.get(id) ?? 0) + by);
    this.live = new Set([...this.#streams].filter(([, n]) => n > 0).map(([sid]) => sid));
    this.#changed();
  }

  #attempt(id: string, a: Attempt | null): void {
    if (a) this.#attempts.set(id, a);
    else this.#attempts.delete(id);
    try {
      sessionStorage.setItem(STORED, JSON.stringify(Object.fromEntries(this.#attempts)));
    } catch {
      // Storage blocked: it is still known until the tab reloads.
    }
    this.#changed();
  }

  #get(id: string): Kept {
    return this.#kept.get(id) ?? nothing;
  }

  #set(id: string, patch: Partial<Kept>): void {
    this.#kept.set(id, { ...this.#get(id), ...patch });
    this.#changed();
  }

  #changed(): void {
    this.#version++;
    for (const l of this.#listeners) l();
  }
}
