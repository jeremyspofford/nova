// Context assembly (#18): what a model sees for one reply.
//
//   working context = SOUL/rules + small recent window + retrieved slices
//
// Old conversation beyond the recent window is not carried raw (it is
// compacted into memory files by a later step and comes back, if relevant,
// as a retrieved slice). Everything is fitted to a token budget, and the
// result says exactly what was included and what was left out and why, so
// the owner can see why Nova knew (or did not know) something.
//
// Priority when the budget is tight: the new message (always), then SOUL,
// then retrieved slices (up to sliceShare of the budget), then the recent
// window, newest first. Tokens are estimated (about 4 characters a token);
// the provider's own count comes back in the reply's usage.

import { ok, type Result } from "@nova/contracts/errors/result";
import type { ChatMessage } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort, MemoryScope } from "@nova/contracts/ports/memory.port";
import type { Namespace } from "@nova/contracts/schemas/common";
import { retrieve, type RetrievedSlice } from "./retrieve.ts";

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export interface HistoryMessage {
  id: string;
  role: "owner" | "agent";
  text: string;
  /** For agent turns: where the seat that wrote it ran. */
  from?: "local" | "cloud";
}

/**
 * What must not reach the model: set for a cloud seat, so nothing from a
 * local-only namespace is sent (#12). A MemoryScope reaches a namespace and
 * everything below it, so a scope of "personal" reaches "personal/health"
 * too; this takes those back out.
 */
export interface Withhold {
  /** True when content from the namespace may go to the model. */
  admit: (namespace: Namespace) => boolean;
  /** The withheld namespaces inside the scope, named in the report (namespaces only, never what is in them). */
  namespaces: Namespace[];
  /** Withhold every agent turn a local seat wrote (or whose seat location is unknown): it may hold local-only content. */
  localTurns?: boolean;
}

export interface AssembleInput {
  /**
   * The SOUL/rules file, if one is set. `namespace`: the memory namespace it is kept in, if any. `localOnly`: withheld
   * like local-only content whatever the namespace (it has other hard links, so where else it is kept is unknown).
   * Reported by the fixed id "soul", never its path.
   */
  soul?: { text: string; namespace?: Namespace; localOnly?: boolean };
  /** The conversation so far, oldest first, without the new message. */
  history: HistoryMessage[];
  message: { id: string; text: string };
  /** Memory to retrieve slices from; absent means no retrieval. */
  memory?: MemoryPort;
  /** The namespaces retrieval may reach (the session's namespace). */
  scope: MemoryScope;
  /** Content that must not reach the model (a cloud seat and local-only namespaces). */
  withhold?: Withhold;
  /** Default 8000. */
  budgetTokens?: number;
  /** Most recent messages carried raw. Default 12. */
  recentMessages?: number;
  /** Most slices asked for. Default 5. */
  sliceLimit?: number;
  /** Largest share of the budget slices may take. Default 0.3. */
  sliceShare?: number;
}

export interface ContextItem {
  kind: "soul" | "message" | "slice";
  /** Message id, memory record id, or "soul" for the SOUL/rules file. */
  id: string;
  tokens: number;
  /** Plain words: why it is in, or why it was left out. */
  reason: string;
  /** For slices: where it came from. */
  namespace?: Namespace;
  path?: string;
  score?: number;
}

export interface ContextReport {
  budgetTokens: number;
  usedTokens: number;
  included: ContextItem[];
  left: ContextItem[];
  notes: string[];
}

export interface AssembledContext {
  messages: ChatMessage[];
  report: ContextReport;
}

function sliceBlock(s: RetrievedSlice): string {
  return `[memory ${s.recordId}, ${s.namespace}/${s.path}${s.title ? `, "${s.title}"` : ""}]\n${s.text}`;
}

export async function assembleContext(input: AssembleInput): Promise<Result<AssembledContext>> {
  const budget = input.budgetTokens ?? 8000;
  const recentMax = input.recentMessages ?? 12;
  const included: ContextItem[] = [];
  const left: ContextItem[] = [];
  const notes: string[] = [];
  let used = 0;

  const msgTokens = estimateTokens(input.message.text);
  used += msgTokens;
  included.push({ kind: "message", id: input.message.id, tokens: msgTokens, reason: "the new message" });
  if (used > budget) notes.push("The new message alone is over the context budget; it is sent whole anyway.");

  let soulText = "";
  const admit = input.withhold?.admit ?? (() => true);
  if (input.soul && input.soul.namespace !== undefined && !admit(input.soul.namespace)) {
    notes.push(`SOUL/rules was left out: it is kept in ${input.soul.namespace}, which is local-only, and this seat runs in the cloud.`);
  } else if (input.soul && input.soul.localOnly === true && input.withhold !== undefined) {
    notes.push("SOUL/rules was left out: the file has other hard links, so it may be kept in a local-only namespace, and this seat runs in the cloud.");
  } else if (input.soul) {
    const t = estimateTokens(input.soul.text);
    if (used + t <= budget) {
      soulText = input.soul.text;
      used += t;
      included.push({ kind: "soul", id: "soul", tokens: t, reason: "SOUL/rules: always first" });
    } else {
      left.push({ kind: "soul", id: "soul", tokens: t, reason: "the SOUL/rules file does not fit the context budget next to the new message" });
      notes.push("SOUL/rules was left out: it does not fit the budget. Raise the budget or shorten the file.");
    }
  } else {
    notes.push("No SOUL/rules file is set.");
  }

  const slices: RetrievedSlice[] = [];
  if (input.memory) {
    const r = await retrieve(input.memory, input.scope, input.message.text, { limit: input.sliceLimit ?? 5, ...(input.withhold ? { admit } : {}) });
    if (!r.ok) return r;
    for (const ns of input.withhold?.namespaces ?? []) notes.push(`Memory in ${ns} was left out of this reply: ${ns} is local-only and this seat runs in the cloud.`);
    const cap = Math.floor(budget * (input.sliceShare ?? 0.3));
    let sliceUsed = 0;
    for (const s of r.value) {
      // Checked again here, by the slice's own namespace: nothing withheld goes into the prompt, whatever retrieval returned.
      if (!admit(s.namespace)) continue;
      const t = estimateTokens(sliceBlock(s));
      const base = { kind: "slice" as const, id: s.recordId, tokens: t, namespace: s.namespace, path: s.path, score: s.score };
      if (sliceUsed + t <= cap && used + t <= budget) {
        slices.push(s);
        sliceUsed += t;
        used += t;
        included.push({ ...base, reason: `memory relevant to the new message (score ${s.score.toFixed(3)})` });
      } else {
        left.push({ ...base, reason: "relevant, but over the share of the budget kept for memory" });
      }
    }
    if (r.value.length === 0) notes.push(`No memory in ${input.scope.namespaces.join(", ") || "no namespace"} matched the new message.`);
  } else {
    notes.push("Memory is not connected; no slices were retrieved.");
  }

  // Recent window, newest first, then put back in order. The window has no
  // holes: once one message is out (window size or budget), every older one is too.
  const recent: HistoryMessage[] = [];
  // Turns a cloud seat must not get are taken out first (and reported); the window is built from the rest.
  const history: HistoryMessage[] = [];
  let withheldTurns = 0;
  for (const m of input.history) {
    if (input.withhold?.localTurns && m.role === "agent" && m.from !== "cloud") {
      withheldTurns++;
      left.push({ kind: "message", id: m.id, tokens: estimateTokens(m.text), reason: "written by a local seat; withheld from a cloud seat (it may hold local-only content)" });
    } else {
      history.push(m);
    }
  }
  if (withheldTurns > 0) notes.push(`${withheldTurns} earlier ${withheldTurns === 1 ? "reply" : "replies"} by a local seat ${withheldTurns === 1 ? "was" : "were"} left out: this seat runs in the cloud.`);
  let cut: string | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    const t = estimateTokens(m.text);
    if (cut === undefined && history.length - i > recentMax) {
      cut = `older than the recent window (last ${recentMax} messages); old conversation reaches the model only through memory`;
    } else if (cut === undefined && used + t > budget) {
      cut = "over the context budget (the window is kept without holes, so older messages are out too)";
    }
    if (cut !== undefined) {
      left.push({ kind: "message", id: m.id, tokens: t, reason: cut });
      continue;
    }
    used += t;
    recent.unshift(m);
    included.push({ kind: "message", id: m.id, tokens: t, reason: "recent conversation" });
  }

  const system = [soulText, slices.length > 0 ? `Relevant memory (cite the memory id when you use it):\n\n${slices.map(sliceBlock).join("\n\n")}` : ""].filter(Boolean).join("\n\n");
  const messages: ChatMessage[] = [
    ...(system ? [{ role: "system" as const, content: system }] : []),
    ...recent.map((m) => ({ role: m.role === "owner" ? ("user" as const) : ("assistant" as const), content: m.text })),
    { role: "user", content: input.message.text },
  ];
  return ok({ messages, report: { budgetTokens: budget, usedTokens: used, included, left, notes } });
}
