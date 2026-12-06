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
export type SeatProblem = "cli-missing" | "not-signed-in" | "cli-failed" | "unsupported-agent" | "cli-unsupported" | "cli-unsafe" | "machine-offline" | "not-offered" | "agent-mismatch" | "machine-ambiguous";
export type DrivenSeatStatus = {
    seatId: string;
    state: "available";
    projects: string[];
} | {
    seatId: string;
    state: "usage-limited";
    until: string;
    projects: string[];
} | {
    seatId: string;
    state: "unavailable" | "not-connected";
    problem: SeatProblem;
    projects: string[];
};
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
export type SeatTurnStreamEvent = {
    type: "text";
    text: string;
} | {
    type: "done";
    usage: SeatTurnUsage;
} | {
    type: "error";
    error: NovaError;
};
export interface SeatDriverPort {
    /** Every seat the driver knows, as its machine last reported it. */
    seats(): Promise<Result<DrivenSeatStatus[]>>;
    /** One turn, as it is written. See "Streaming" above. */
    turn(request: SeatTurnRequest): Promise<Result<AsyncIterable<SeatTurnStreamEvent>>>;
    health(): Promise<ServiceHealth>;
}
