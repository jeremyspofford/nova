// Seat driver port: running one turn of an agent seat (#10) on the machine
// that holds it (#13b), and streaming its reply back. A subscription seat
// (Claude Code, Codex, Gemini CLI signed in to the owner's account on one of
// his machines) is an agent, not a model API: Nova never builds an agent and
// never holds the seat's login. The machine's novad runs the agent's own CLI
// in headless mode, in a project folder the owner allowed there, and reports
// what it says. API and local models go through llm-provider.port instead.
//
// The first implementation is the hub's relay (core/seats/relay.ts): novad
// pulls commands over its signed device routes
// (contracts/schemas/seat-drive.schema.json; docs/plans/phase1-seat-driving.md).
// Core (chat, later the agent runtime's seat client) sees only this
// interface.
//
// Guarantees every implementation keeps:
//
// What may run
// - A turn names a seat and a project by id, never a program, an argument or
//   a path. Only a seat and project the machine's own allow-list offers can
//   run; anything else is refused before anything runs
//   (NovaPermissionDeniedError, reason "permission").
// - No credential crosses: the seat's login stays on its machine. Nothing a
//   driver returns, reports or logs holds a credential.
// - The prompt is the owner's content: it never appears in an error, a
//   status, health() or a log line, and it is never put on a command line.
//
// Status
// - seats() reports every seat the driver knows, as its machine last said:
//   available, usage-limited (until when), unavailable (a problem code), or
//   not-connected (a problem code: no machine drives it now). Codes, never
//   the CLI's own words.
//
// Streaming (the same shape as llm-provider.port)
// - turn() reports failures before the first word as an Err result, so a
//   caller can try another seat without having shown anything:
//   - an unknown seat: NovaNotFoundError;
//   - a seat no machine drives now, a machine gone quiet, a seat that is
//     unavailable or busy with another turn: NovaUnavailableError;
//   - a seat or project the machine does not allow: NovaPermissionDeniedError;
//   - a seat at its usage limit (known before, or reported as the turn
//     starts): NovaRateLimitedError, with retryAfterMs whenever the agent said
//     when the limit lifts;
//   - no first event in time: NovaTimeoutError (and the turn is stopped).
// - Once it returns Ok, iterating never throws. It yields zero or more
//   "text" pieces, then exactly one terminal event: "done" (with usage) or
//   "error" (a taxonomy error; a usage limit part-way is NovaRateLimitedError).
//   Nothing follows the terminal event.
// - Aborting the request's signal stops the turn on its machine and ends the
//   stream with an "error" event (NovaUnavailableError).
// - A usage limit, however reported, leaves the seat usage-limited in
//   seats() until it lifts, and a turn() before then is NovaRateLimitedError.
//
// Contract suite: tests/contract/seat-driver/.

import type { NovaError, Result, ServiceHealth } from "./primitives.ts";
import type { SeatTurnUsage } from "../schemas/seat-drive.ts";

export type { SeatTurnUsage } from "../schemas/seat-drive.ts";

/**
 * Why a seat cannot take a turn now, as a code:
 * - cli-missing, not-signed-in, cli-failed, unsupported-agent,
 *   cli-unsupported, cli-unsafe: what its machine reports (SeatOffer.problem);
 * - machine-offline: the machine that drives it has gone quiet;
 * - not-offered: no paired machine with the seat's machine name offers it;
 * - agent-mismatch: the machine offers the seat id for another agent kind;
 * - machine-ambiguous: more than one paired machine has that name.
 */
export type SeatProblem =
  | "cli-missing"
  | "not-signed-in"
  | "cli-failed"
  | "unsupported-agent"
  | "cli-unsupported"
  | "cli-unsafe"
  | "machine-offline"
  | "not-offered"
  | "agent-mismatch"
  | "machine-ambiguous";

export type DrivenSeatStatus =
  | { seatId: string; state: "available"; projects: string[] }
  | { seatId: string; state: "usage-limited"; until: string; projects: string[] }
  | { seatId: string; state: "unavailable" | "not-connected"; problem: SeatProblem; projects: string[] };

export interface SeatTurnRequest {
  /** A seat id the driver knows. */
  seatId: string;
  /** A project id the seat's machine allows for it. */
  project: string;
  /** The whole working context of the turn: the owner's content. */
  prompt: string;
  /** Stops the turn (and the stream). */
  signal?: AbortSignal;
}

/** One event of a turn's reply. */
export type SeatTurnStreamEvent =
  | { type: "text"; text: string }
  | { type: "done"; usage: SeatTurnUsage }
  | { type: "error"; error: NovaError };

export interface SeatDriverPort {
  /** Every seat the driver knows, as its machine last reported it. */
  seats(): Promise<Result<DrivenSeatStatus[]>>;
  /** One turn, as it is written. See "Streaming" above. */
  turn(request: SeatTurnRequest): Promise<Result<AsyncIterable<SeatTurnStreamEvent>>>;
  health(): Promise<ServiceHealth>;
}
