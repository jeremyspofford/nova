import type { Namespace, Result, ServiceHealth } from "./primitives.ts";
export interface WorkspaceRequest {
    runId: string;
    namespace: Namespace;
    /** Plain words, e.g. the run's goal. Shown wherever the workspace is listed. */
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
