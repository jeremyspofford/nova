// The background agent runtime in core/agents keeps the agent-runtime port's contract.
import { openCoreRuntime } from "./core-runtime.ts";
import { agentRuntimeContract } from "./suite.ts";

agentRuntimeContract("core/agents AgentRuntime", async (c) => {
  const rt = await openCoreRuntime(c);
  return { runtime: rt, tick: () => rt.tick(), close: () => rt.close() };
});
