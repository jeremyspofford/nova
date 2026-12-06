// Background runs as the real dev hub sends them (GET /api/agents, from
// npm run hub:agents-demo and scripted dev workers on the real runtime).
import type { Run, RunView } from "../wire.ts";

export function runView(id: string, run: Partial<Run> = {}, view: Partial<RunView> = {}): RunView {
  const full: Run = {
    id,
    kind: "worker",
    status: "running",
    goal: `Goal of ${id}`,
    spawnedBy: { kind: "session", ref: "dev-demo" },
    namespace: "personal",
    budget: { limitCents: 50, spentCents: 3 },
    machine: "hub",
    createdAt: "2026-12-06T21:38:33.957Z",
    updatedAt: "2026-12-06T21:38:37.965Z",
    ...run,
  };
  return { run: full, worker: "count-files", doing: full.progress ?? full.goal, elapsedMs: 4_000, spentCents: full.budget.spentCents, ...view };
}

export const QUESTION = "docs/adr has four decision records and a README. Should the README count as one of them?";
export const parked = (id: string, run: Partial<Run> = {}): RunView => runView(id, { status: "parked", parkedQuestion: QUESTION, ...run }, { doing: `waiting for the owner: ${QUESTION}` });
