import type { Identifier, Timestamp } from "./common.ts";
/** One turn (one prompt, one reply) on a driven seat, made by the hub: 'turn-' and 10 to 40 lower-case letters or digits. */
export type TurnId = string;
/** A seat novad's allow-list lets the hub drive on this machine, and its state. available: it can take a turn. usage-limited: the agent reported its usage limit; free again at until. unavailable: it cannot run now, problem says why as a code (cli-missing: the CLI is not at the allowed path or not executable; not-signed-in: the CLI says it is not signed in; cli-failed: its last run failed in a way that is not a usage limit; unsupported-agent: this novad has no driver for the agent kind; cli-unsupported: the CLI's version is below the oldest that honours novad's fixed read-only arguments, or could not be read; cli-unsafe: the CLI file or a folder holding it is not owned by the machine's user or root, or can be written by group or others). Ids and codes only, never a path or the CLI's own words. */
export type SeatOffer = {
    seatId: Identifier;
    /** The agent kind, e.g. 'claude-code'. The hub uses the offer only when it matches the seat's configured agent. */
    agent: Identifier;
    /** The project ids this seat may work in on this machine. */
    projects: Identifier[];
    state: "available";
    until?: never;
    problem?: never;
} | {
    seatId: Identifier;
    /** The agent kind, e.g. 'claude-code'. The hub uses the offer only when it matches the seat's configured agent. */
    agent: Identifier;
    /** The project ids this seat may work in on this machine. */
    projects: Identifier[];
    state: "usage-limited";
    until: Timestamp;
    problem?: never;
} | {
    seatId: Identifier;
    /** The agent kind, e.g. 'claude-code'. The hub uses the offer only when it matches the seat's configured agent. */
    agent: Identifier;
    /** The project ids this seat may work in on this machine. */
    projects: Identifier[];
    state: "unavailable";
    until?: never;
    problem: "cli-missing" | "not-signed-in" | "cli-failed" | "unsupported-agent" | "cli-unsupported" | "cli-unsafe";
};
/** novad's poll (POST /api/device/seats/poll, signed): the seats it offers and the turns it is running now. */
export interface SeatPollRequest {
    offers: SeatOffer[];
    running: TurnId[];
    /** An id novad makes when it starts. A new one tells the hub novad was restarted: the turns of the one before are gone, with any event it had not posted. */
    instance?: string;
}
/** What the hub asks of novad. start-turn: run one turn of the seat in the project, with the prompt on the CLI's standard input. A start is sent again until novad lists the turn as running or sends an event for it; novad ignores a turn id it has seen. stop-turn: stop that turn if it runs. */
export type SeatCommand = {
    kind: "start-turn";
    turnId: TurnId;
    seatId: Identifier;
    project: Identifier;
    /** The owner's content: the whole working context of the turn. Never logged by either side. */
    prompt: string;
} | {
    kind: "stop-turn";
    turnId: TurnId;
    seatId?: never;
    project?: never;
    prompt?: never;
};
/** The hub's answer to a poll: commands, oldest first (empty when the poll waited and nothing came). */
export interface SeatPollResponse {
    commands: SeatCommand[];
}
/** What the turn used, as the agent counted it. model: the model that answered, as the agent names it, when it says. */
export interface SeatTurnUsage {
    model?: string;
    inputTokens: number;
    outputTokens: number;
}
/** One event of a turn, numbered from 0 per turn (seq); the hub ignores a seq it has seen, and ends the turn with an error on a gap (a seq past the next one it expects: part of the reply was lost). started: novad spawned the CLI (the first event of a turn that runs). text: a piece of the reply. done: the reply is complete. usage-limited: the agent reported its usage limit (until: when it lifts, when the agent says). failed: the turn ended without a reply; code says why (cli-missing, not-signed-in, cli-failed, bad-output: the CLI's output could not be read, refused: the seat or project is not in the allow-list, busy: the seat is running another turn, stopped: the hub or novad stopped it, timeout, cli-unsupported, cli-unsafe: as in SeatOffer.problem, output-too-long: a line of the CLI's output or the turn's event count passed novad's bound). done, usage-limited and failed end the turn: nothing follows them. */
export type SeatTurnEvent = {
    turnId: TurnId;
    seq: number;
    type: "started";
    text?: never;
    usage?: never;
    until?: never;
    code?: never;
} | {
    turnId: TurnId;
    seq: number;
    type: "text";
    text: string;
    usage?: never;
    until?: never;
    code?: never;
} | {
    turnId: TurnId;
    seq: number;
    type: "done";
    text?: never;
    usage: SeatTurnUsage;
    until?: never;
    code?: never;
} | {
    turnId: TurnId;
    seq: number;
    type: "usage-limited";
    text?: never;
    usage?: never;
    until?: Timestamp;
    code?: never;
} | {
    turnId: TurnId;
    seq: number;
    type: "failed";
    text?: never;
    usage?: never;
    until?: never;
    code: "cli-missing" | "not-signed-in" | "cli-failed" | "bad-output" | "refused" | "busy" | "stopped" | "timeout" | "cli-unsupported" | "cli-unsafe" | "output-too-long";
};
/** novad posting turn events (POST /api/device/seats/events, signed), in order. */
export interface SeatEventsRequest {
    events: [SeatTurnEvent, ...SeatTurnEvent[]];
}
/** The hub's answer to posted events: the turns it no longer wants (stopped, or unknown to it), which novad stops. */
export interface SeatEventsResponse {
    stop: TurnId[];
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const seatDriveSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/seat-drive.schema.json";
    readonly title: "SeatDrive";
    readonly description: "What crosses between the hub and a machine's novad when the machine drives an agent seat (#10, #13b; docs/plans/phase1-seat-driving.md). novad pulls: it polls the hub with the seats it offers and gets commands back, and posts the turns' events. Every request is signed with the device key and every answer with the hub key (contracts/ports/device-registry.port.ts). A command names a seat and a project by id, never a program, an argument or a path: novad maps them through the allow-list the owner wrote on that machine. Not a document type on its own.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly $defs: {
        readonly TurnId: {
            readonly title: "TurnId";
            readonly description: "One turn (one prompt, one reply) on a driven seat, made by the hub: 'turn-' and 10 to 40 lower-case letters or digits.";
            readonly type: "string";
            readonly minLength: 15;
            readonly maxLength: 45;
            readonly pattern: "^turn-[a-z0-9]{10,40}$";
        };
        readonly SeatOffer: {
            readonly title: "SeatOffer";
            readonly description: "A seat novad's allow-list lets the hub drive on this machine, and its state. available: it can take a turn. usage-limited: the agent reported its usage limit; free again at until. unavailable: it cannot run now, problem says why as a code (cli-missing: the CLI is not at the allowed path or not executable; not-signed-in: the CLI says it is not signed in; cli-failed: its last run failed in a way that is not a usage limit; unsupported-agent: this novad has no driver for the agent kind; cli-unsupported: the CLI's version is below the oldest that honours novad's fixed read-only arguments, or could not be read; cli-unsafe: the CLI file or a folder holding it is not owned by the machine's user or root, or can be written by group or others). Ids and codes only, never a path or the CLI's own words.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["seatId", "agent", "projects", "state"];
            readonly properties: {
                readonly seatId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly agent: {
                    readonly description: "The agent kind, e.g. 'claude-code'. The hub uses the offer only when it matches the seat's configured agent.";
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly projects: {
                    readonly description: "The project ids this seat may work in on this machine.";
                    readonly type: "array";
                    readonly maxItems: 64;
                    readonly items: {
                        readonly $ref: "common.schema.json#/$defs/Identifier";
                    };
                };
                readonly state: {
                    readonly type: "string";
                    readonly enum: readonly ["available", "usage-limited", "unavailable"];
                };
                readonly until: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly problem: {
                    readonly type: "string";
                    readonly enum: readonly ["cli-missing", "not-signed-in", "cli-failed", "unsupported-agent", "cli-unsupported", "cli-unsafe"];
                };
            };
            readonly oneOf: readonly [{
                readonly description: "Can take a turn.";
                readonly properties: {
                    readonly state: {
                        readonly const: "available";
                    };
                    readonly until: false;
                    readonly problem: false;
                };
            }, {
                readonly description: "Hit its usage limit.";
                readonly required: readonly ["until"];
                readonly properties: {
                    readonly state: {
                        readonly const: "usage-limited";
                    };
                    readonly problem: false;
                };
            }, {
                readonly description: "Cannot run now.";
                readonly required: readonly ["problem"];
                readonly properties: {
                    readonly state: {
                        readonly const: "unavailable";
                    };
                    readonly until: false;
                };
            }];
        };
        readonly SeatPollRequest: {
            readonly title: "SeatPollRequest";
            readonly description: "novad's poll (POST /api/device/seats/poll, signed): the seats it offers and the turns it is running now.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["offers", "running"];
            readonly properties: {
                readonly offers: {
                    readonly type: "array";
                    readonly maxItems: 32;
                    readonly items: {
                        readonly $ref: "#/$defs/SeatOffer";
                    };
                };
                readonly running: {
                    readonly type: "array";
                    readonly maxItems: 64;
                    readonly items: {
                        readonly $ref: "#/$defs/TurnId";
                    };
                };
                readonly instance: {
                    readonly description: "An id novad makes when it starts. A new one tells the hub novad was restarted: the turns of the one before are gone, with any event it had not posted.";
                    readonly type: "string";
                    readonly minLength: 16;
                    readonly maxLength: 64;
                    readonly pattern: "^[A-Za-z0-9_-]+$";
                };
            };
        };
        readonly SeatCommand: {
            readonly title: "SeatCommand";
            readonly description: "What the hub asks of novad. start-turn: run one turn of the seat in the project, with the prompt on the CLI's standard input. A start is sent again until novad lists the turn as running or sends an event for it; novad ignores a turn id it has seen. stop-turn: stop that turn if it runs.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["kind", "turnId"];
            readonly properties: {
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["start-turn", "stop-turn"];
                };
                readonly turnId: {
                    readonly $ref: "#/$defs/TurnId";
                };
                readonly seatId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly project: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly prompt: {
                    readonly description: "The owner's content: the whole working context of the turn. Never logged by either side.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 400000;
                };
            };
            readonly oneOf: readonly [{
                readonly description: "Run a turn.";
                readonly required: readonly ["seatId", "project", "prompt"];
                readonly properties: {
                    readonly kind: {
                        readonly const: "start-turn";
                    };
                };
            }, {
                readonly description: "Stop a turn.";
                readonly properties: {
                    readonly kind: {
                        readonly const: "stop-turn";
                    };
                    readonly seatId: false;
                    readonly project: false;
                    readonly prompt: false;
                };
            }];
        };
        readonly SeatPollResponse: {
            readonly title: "SeatPollResponse";
            readonly description: "The hub's answer to a poll: commands, oldest first (empty when the poll waited and nothing came).";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["commands"];
            readonly properties: {
                readonly commands: {
                    readonly type: "array";
                    readonly maxItems: 64;
                    readonly items: {
                        readonly $ref: "#/$defs/SeatCommand";
                    };
                };
            };
        };
        readonly SeatTurnUsage: {
            readonly title: "SeatTurnUsage";
            readonly description: "What the turn used, as the agent counted it. model: the model that answered, as the agent names it, when it says.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["inputTokens", "outputTokens"];
            readonly properties: {
                readonly model: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9._:/@-]+$";
                };
                readonly inputTokens: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly outputTokens: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
            };
        };
        readonly SeatTurnEvent: {
            readonly title: "SeatTurnEvent";
            readonly description: "One event of a turn, numbered from 0 per turn (seq); the hub ignores a seq it has seen, and ends the turn with an error on a gap (a seq past the next one it expects: part of the reply was lost). started: novad spawned the CLI (the first event of a turn that runs). text: a piece of the reply. done: the reply is complete. usage-limited: the agent reported its usage limit (until: when it lifts, when the agent says). failed: the turn ended without a reply; code says why (cli-missing, not-signed-in, cli-failed, bad-output: the CLI's output could not be read, refused: the seat or project is not in the allow-list, busy: the seat is running another turn, stopped: the hub or novad stopped it, timeout, cli-unsupported, cli-unsafe: as in SeatOffer.problem, output-too-long: a line of the CLI's output or the turn's event count passed novad's bound). done, usage-limited and failed end the turn: nothing follows them.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["turnId", "seq", "type"];
            readonly properties: {
                readonly turnId: {
                    readonly $ref: "#/$defs/TurnId";
                };
                readonly seq: {
                    readonly type: "integer";
                    readonly minimum: 0;
                    readonly maximum: 1000000;
                };
                readonly type: {
                    readonly type: "string";
                    readonly enum: readonly ["started", "text", "done", "usage-limited", "failed"];
                };
                readonly text: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 65536;
                };
                readonly usage: {
                    readonly $ref: "#/$defs/SeatTurnUsage";
                };
                readonly until: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly code: {
                    readonly type: "string";
                    readonly enum: readonly ["cli-missing", "not-signed-in", "cli-failed", "bad-output", "refused", "busy", "stopped", "timeout", "cli-unsupported", "cli-unsafe", "output-too-long"];
                };
            };
            readonly oneOf: readonly [{
                readonly description: "The CLI was spawned.";
                readonly properties: {
                    readonly type: {
                        readonly const: "started";
                    };
                    readonly text: false;
                    readonly usage: false;
                    readonly until: false;
                    readonly code: false;
                };
            }, {
                readonly description: "A piece of the reply.";
                readonly required: readonly ["text"];
                readonly properties: {
                    readonly type: {
                        readonly const: "text";
                    };
                    readonly usage: false;
                    readonly until: false;
                    readonly code: false;
                };
            }, {
                readonly description: "The reply is complete.";
                readonly required: readonly ["usage"];
                readonly properties: {
                    readonly type: {
                        readonly const: "done";
                    };
                    readonly text: false;
                    readonly until: false;
                    readonly code: false;
                };
            }, {
                readonly description: "The agent hit its usage limit.";
                readonly properties: {
                    readonly type: {
                        readonly const: "usage-limited";
                    };
                    readonly text: false;
                    readonly usage: false;
                    readonly code: false;
                };
            }, {
                readonly description: "Ended without a reply.";
                readonly required: readonly ["code"];
                readonly properties: {
                    readonly type: {
                        readonly const: "failed";
                    };
                    readonly text: false;
                    readonly usage: false;
                    readonly until: false;
                };
            }];
        };
        readonly SeatEventsRequest: {
            readonly title: "SeatEventsRequest";
            readonly description: "novad posting turn events (POST /api/device/seats/events, signed), in order.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["events"];
            readonly properties: {
                readonly events: {
                    readonly type: "array";
                    readonly minItems: 1;
                    readonly maxItems: 256;
                    readonly items: {
                        readonly $ref: "#/$defs/SeatTurnEvent";
                    };
                };
            };
        };
        readonly SeatEventsResponse: {
            readonly title: "SeatEventsResponse";
            readonly description: "The hub's answer to posted events: the turns it no longer wants (stopped, or unknown to it), which novad stops.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["stop"];
            readonly properties: {
                readonly stop: {
                    readonly type: "array";
                    readonly maxItems: 64;
                    readonly items: {
                        readonly $ref: "#/$defs/TurnId";
                    };
                };
            };
        };
    };
};
