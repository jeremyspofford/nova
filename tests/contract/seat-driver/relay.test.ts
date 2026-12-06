// The hub's seat relay (core/seats/relay.ts) against the SeatDriverPort suite.
import { seatDriverContract } from "./suite.ts";
import { relayWithScriptedMachine } from "./relay-machine.ts";

seatDriverContract("hub relay (core/seats/relay.ts)", relayWithScriptedMachine);
