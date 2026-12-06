// Every session this console has opened, kept for as long as the app runs,
// whatever is on screen: its messages, the replies coming in and what became
// of the last Send. Events go to their session by id, on screen or not, and
// the hub's list is merged in (conversation.ts), so no change of view,
// connection or sign-in takes away what is known.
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
import { EARLIER_SAVED, EARLIER_UNSETTLED, newSendId, notAmongSaved, replyEvent, SAVED_AFTER_ALL, sendMessage, STILL_UNCONFIRMED, storedSend } from "./send.ts";
import type { ChatMessage, ChatStreamEvent } from "./wire.ts";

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

  /** The hub answers again: asks about what it couldn't be asked about. */
  async ask(id: string): Promise<void> {
    const k = this.#get(id);
    const behind = k.loaded && k.loadProblem?.kind === "offline";
    const attempt = this.#attempts.get(id);
    if (!behind && (!attempt || attempt.state === "sending") && !repliesOpen(k.state)) return;
    await this.#fetch(id).catch(() => undefined); // Still can't be asked: the next answer tries again.
  }

  /** "sent" once the hub has stored the message; otherwise why not, and the Composer keeps the text. Nothing is queued (send.ts). */
  async send(id: string, text: string): Promise<SendResult> {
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
      // The hub answered: the rest of the app hears it now, not at the next refresh.
      if (saved) this.afterSend();
      if (saved) return same ? { saved: SAVED_AFTER_ALL } : { notSent: EARLIER_SAVED };
    }
    const last = this.#attempts.get(id);
    const sendId = last?.state === "absent" && last.text === text ? last.sendId : newSendId();
    this.#attempt(id, { sendId, text, state: "sending" });
    return sendMessage(this.#client, id, text, {
      sendId,
      onEvent: (e) => this.#event(id, sendId, e),
      onFate: (fate) => {
        // Only while it is still this Send: a later one has its own fate.
        if (this.#attempts.get(id)?.sendId === sendId) this.#attempt(id, fate === "unsettled" || fate === "absent" ? { sendId, text, state: fate } : null);
      },
      onLive: (on) => this.#stream(id, on ? 1 : -1),
      onProblem: (p) => this.onProblem(p),
      afterSend: () => this.afterSend(),
    });
  }

  async deleteMessage(id: string, messageId: string): Promise<void> {
    this.#set(id, { actionProblem: null });
    try {
      await this.#client.deleteMessage(id, messageId);
      this.#set(id, { state: removeFrom(this.#get(id).state, messageId) });
    } catch (e) {
      const p = problemOf(e);
      this.#set(id, { actionProblem: { action: "delete", problem: p } });
      this.onProblem(p);
    }
  }

  /** The owner signed out: nothing read so far is kept for whoever signs in next. */
  forget = (): void => {
    this.#kept = new Map();
    this.#changed();
  };

  /** Fetches the hub's list, merges it in, and settles the Send that was over but not known to be stored when it was asked for (also one that looked absent: a copy of it may land late). */
  async #fetch(id: string): Promise<ChatMessage[]> {
    const known = new Set(this.#get(id).state.messages.map((m) => m.id));
    const asked = this.#attempts.get(id);
    const messages = await this.#client.messages(id);
    this.#set(id, { state: mergeList(this.#get(id).state, messages, known), loaded: true, loadProblem: null });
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
