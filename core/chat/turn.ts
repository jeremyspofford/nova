// One running turn (the owner's message and the reply to it) that more than
// one request can listen to. A repeat of the same Send joins the running turn
// instead of starting another: it hears every event from the start.
//
// A turn nobody listens to any more is stopped, but not at once: when a
// connection breaks, the browser's repeat of the same POST arrives a moment
// later, and it should find the reply still running.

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
  #leaving: NodeJS.Timeout | undefined;

  constructor(text: string, messageId: string, graceMs: number) {
    this.text = text;
    this.messageId = messageId;
    this.#graceMs = graceMs;
  }

  /** Aborted once nobody has listened for the grace time. */
  get signal(): AbortSignal {
    return this.#stop.signal;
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
    this.#leaving = setTimeout(() => this.#stop.abort(), this.#graceMs);
    this.#leaving.unref();
  }

  #wakeAll(): void {
    const w = this.#wake;
    this.#wake = new Set();
    for (const r of w) r();
  }
}
