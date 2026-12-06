// The test fake used by the agent runtime tests must keep the port's contract
// too, or those tests prove nothing about real providers.
import { FakeWorkspaces } from "../../agents/support.ts";
import { workspaceProviderContract } from "./suite.ts";

workspaceProviderContract("test fake (tests/agents/support.ts)", () => new FakeWorkspaces());
