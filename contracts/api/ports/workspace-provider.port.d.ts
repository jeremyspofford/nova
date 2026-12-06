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
