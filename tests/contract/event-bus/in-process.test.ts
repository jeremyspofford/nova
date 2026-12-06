import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { eventBusContract } from "./suite.ts";

eventBusContract("in-process (core/hub)", () => new InProcessEventBus({ onHandlerError: () => {} }));
