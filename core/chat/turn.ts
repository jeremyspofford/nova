// One running turn (the owner's message and the reply to it) that more than
// one request can listen to. A repeat of the same Send joins the running turn
// instead of starting another: it hears every event from the start.
//
// A turn nobody listens to any more is stopped, but not at once: when a
// connection breaks, the browser's repeat of the same POST arrives a moment
// later, and it should find the reply still running.
// A newer message of the same author in the session stops it earlier
// (ChatService): the owner reloaded the page and asked again.

import { NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import type { ChatEvent } from "./service.ts";

export class Turn {
  /** The message's text as posted: a repeat with other text is refused. */
  readonly text: string;
  readonly messageId: string;
  readonly #graceMs: number;
  readonly #stop = new AbortController();
  readonly #events: ChatEvent[] = [];
  #wake = new Set<() => void>();
  #listeners = 0;
  #done = false;
  /** Set from when the last listener left until another comes. */
  #leaving: NodeJS.Timeout | undefined;
  #stopped: NovaError | undefined;
  #end: () => void = () => {};
  /** Resolves when the last event is in. */
  readonly ended = new Promise<void>((r) => (this.#end = r));

  constructor(text: string, messageId: string, graceMs: number) {
    this.text = text;
    this.messageId = messageId;
    this.#graceMs = graceMs;
  }

  /** Aborted once nobody has listened for the grace time. */
  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  /** Still running, and everyone who listened has left. (One that nobody has listened to yet is not.) */
  get abandoned(): boolean {
    return !this.#done && this.#leaving !== undefined;
  }

  /** Why it was stopped, if it was. */
  get stopped(): NovaError | undefined {
    return this.#stopped;
  }

  stop(why: NovaError): void {
    if (this.#done || this.#stopped) return;
    this.#stopped = why;
    this.#stop.abort();
  }

  /** Runs to the end, whoever listens. Resolves when the last event is in. */
  async run(events: AsyncIterable<ChatEvent>): Promise<void> {
    try {
      for await (const e of events) {
        this.#events.push(e);
        this.#wakeAll();
      }
    } finally {
      this.#done = true;
      clearTimeout(this.#leaving);
      this.#wakeAll();
      this.#end();
    }
  }

  /** Every event from the start, until the end or until `signal` aborts (that listener is gone). Listening starts now, not at the first read. */
  listen(signal?: AbortSignal): AsyncIterable<ChatEvent> {
    let here = signal?.aborted !== true;
    const leave = () => {
      if (!here) return;
      here = false;
      this.#listeners--;
      this.#wakeAll();
      this.#checkLeft();
    };
    if (here) {
      this.#listeners++;
      clearTimeout(this.#leaving);
      this.#leaving = undefined;
      signal?.addEventListener("abort", leave, { once: true });
    } else this.#checkLeft();
    const turn = this;
    return (async function* () {
      try {
        for (let i = 0; here; ) {
          if (i < turn.#events.length) yield turn.#events[i++]!;
          else if (turn.#done) return;
          else await new Promise<void>((r) => turn.#wake.add(r));
        }
      } finally {
        signal?.removeEventListener("abort", leave);
        leave();
      }
    })();
  }

  #checkLeft(): void {
    if (this.#done || this.#listeners > 0) return;
    clearTimeout(this.#leaving);
    this.#leaving = setTimeout(() => this.stop(new NovaUnavailableError("The connection closed before the reply finished, so the reply was stopped and not saved. Your message is saved.")), this.#graceMs);
    this.#leaving.unref();
  }

  #wakeAll(): void {
    const w = this.#wake;
    this.#wake = new Set();
    for (const r of w) r();
  }
}
