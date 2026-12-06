import { validateEvent } from "@nova/shared/event-validator";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { eventBusContract } from "./suite.ts";

eventBusContract("in-process (core/hub)", () => new InProcessEventBus({ validate: validateEvent, onHandlerError: () => {} }));
