// Workspace provider port: an isolated place for one background agent to
// write files (#48 Isolation, #38 sandboxes). Coding agents each get their own
// worktree or sandbox, so parallel agents never write the same files.
//
// The background-agent runtime asks this port before it starts a worker that
// declares requires.workspace, and refuses to start that worker when no
// provider is configured. Implementations (a git-worktree adapter, an E2B or
// microsandbox adapter) live in adapters/.
//
// Guarantees every implementation keeps:
// - acquire() is idempotent per runId: asking again for the same run returns
//   the same lease (a resumed run keeps its files).
// - Two different runs never get the same path.
// - release() is idempotent; releasing an unknown ref is Ok. The runtime
//   calls it after the run has finished and its last worker call has ended,
//   AT LEAST ONCE: a crash (or a close() whose bounded wait ran out) between
//   a release and the runtime recording it means the same ref is released
//   again after the next open, so a second release of a ref must be a no-op;
//   it ends the run's hold on the workspace. It never throws away work the
//   run left there that nobody took: a provider keeps such changes (a
//   worktree's branch, a sandbox snapshot) for the owner to accept or
//   discard, and acquiring the same run's workspace again after a release
//   gives a workspace holding them.
// - A lease belongs to the machine it was acquired on (its path means
//   nothing elsewhere). The runtime keeps a run that holds a workspace on
//   that machine: it moves such a run only between seats on the same
//   machine, and waits rather than start it on another one, until the
//   workspace is released. A provider never has to move a workspace between
//   machines.
// - Errors are the shared taxonomy; NovaUnavailableError when the backing
//   service (git, the sandbox host) cannot be reached.
//
// Contract suite: tests/contract/workspace-provider/.

import type { Namespace, Result, ServiceHealth } from "./primitives.ts";

export interface WorkspaceRequest {
  runId: string;
  namespace: Namespace;
  /**
   * A label shown wherever the workspace is listed (a branch name, a sandbox
   * label). The runtime passes a fixed label naming the run ("agent run
   * <runId>"), never the owner's goal: owner text does not leave the hub's
   * run records for another service.
   */
  purpose: string;
}

export interface WorkspaceLease {
  /** Opaque; pass back to release(). Stored in the run's file, so plain text. */
  ref: string;
  /** Where the worker may write (a worktree path, a sandbox mount). */
  path: string;
}

export interface WorkspaceProviderPort {
  acquire(request: WorkspaceRequest): Promise<Result<WorkspaceLease>>;
  release(ref: string): Promise<Result<void>>;
  health(): Promise<ServiceHealth>;
}
