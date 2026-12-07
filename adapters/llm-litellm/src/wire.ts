// Reading a streamed reply.

const MAX_LINE = 1024 * 1024;

/** The data of each server-sent event, as it arrives. `alive` is called for every piece of the body. Throws when the connection breaks or a line has no end. */
export async function* sseData(res: Response, alive: () => void): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const piece of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    alive();
    buf += decoder.decode(piece, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at).replace(/\r$/, "");
      buf = buf.slice(at + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
    if (buf.length > MAX_LINE) throw new Error("a line without an end");
  }
}

const OPEN = "<think>";
const CLOSE = "</think>";

/**
 * Takes a thinking block written into the reply itself out of its start. The
 * gateway already sends thinking apart; this is for a model or a version
 * that does not. Tags may be split over pieces.
 */
export function withoutThinking(): (piece: string) => string {
  let state: "start" | "thinking" | "reply" = "start";
  let held = "";
  return (piece) => {
    if (state === "reply") return piece;
    held += piece;
    if (state === "start") {
      const t = held.trimStart();
      if (t.startsWith(OPEN)) state = "thinking";
      else if (OPEN.startsWith(t)) return ""; // may still become the tag
      else {
        state = "reply";
        return held;
      }
    }
    const end = held.indexOf(CLOSE);
    if (end < 0) {
      held = `${OPEN}${held.slice(-CLOSE.length)}`;
      return "";
    }
    state = "reply";
    return held.slice(end + CLOSE.length).trimStart();
  };
}
