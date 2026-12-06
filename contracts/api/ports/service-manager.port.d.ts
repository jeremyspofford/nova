import type { ServiceRecord } from "../schemas/service-record.ts";
import type { Identifier } from "../schemas/common.ts";
import type { Result, ServiceHealth } from "./primitives.ts";
export interface UpdateOutcome {
    /** "promoted": the new version passed its health check and is active. "rolled-back": it failed and the previous version is active again. */
    outcome: "promoted" | "rolled-back";
    record: ServiceRecord;
}
export interface ServiceManagerPort {
    list(): Promise<Result<ServiceRecord[]>>;
    /** NovaNotFoundError when no such service is installed. */
    get(serviceId: Identifier): Promise<Result<ServiceRecord>>;
    /**
     * Validates the manifest, installs and starts the service. The record's
     * health starts "unknown" and follows the health checks. An already
     * installed service: Ok with the record if it is the same version and
     * manifest, NovaConflictError otherwise (use update).
     * NovaInvalidInputError for a manifest that fails validation. A service
     * that cannot start is an error (e.g. NovaUnavailableError) and nothing
     * of it is kept.
     */
    install(manifest: unknown): Promise<Result<ServiceRecord>>;
    /**
     * Stage, health-check, promote, or roll back automatically. A rolled-back
     * update is Ok with outcome "rolled-back"; an error means the update could
     * not be attempted or no version could be brought up. A version that
     * failed before may be tried again (e.g. with a corrected manifest); a
     * superseded earlier version is NovaConflictError (use rollback). Works on
     * a service that is running, exited or failed.
     */
    update(serviceId: Identifier, manifest: unknown): Promise<Result<UpdateOutcome>>;
    /** One-click rollback to the newest superseded version. NovaConflictError when there is none. */
    rollback(serviceId: Identifier): Promise<Result<ServiceRecord>>;
    /** Health of the Service Manager itself. */
    health(): Promise<ServiceHealth>;
}
