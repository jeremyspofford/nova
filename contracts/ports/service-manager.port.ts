// Service Manager port: what the hub (and later the console and the package
// installer) may ask of the Service Manager. The implementation lives in
// services/service-manager/; core reaches it only through this interface.
//
// The Service Manager installs, versions, health-checks, updates and rolls
// back every service (docs/spec/13-build-vs-integrate-map-v3.md, "Service
// Manager" and #42). Manifests are validated against
// contracts/schemas/service-manifest.schema.json before anything runs: no
// manifest, no install (rule 3).
//
// Update guarantee (#42): an update stages the new version, health-checks it,
// and promotes it only when it is healthy; otherwise it rolls back to the
// previous version automatically and says so in the outcome. One operation
// at a time per service: a second install/update/rollback on a service that
// is mid-change is NovaConflictError.
//
// Health changes of active versions are published on the event bus as
// `service.health-changed` (contracts/events/base-events.schema.json).
//
// Records tell the truth: a service whose process stopped on its own is
// "exited", never "running". Records handed out are copies.
//
// Contract suite: tests/contract/service-manager/. An implementation that
// fails it is not a Nova Service Manager.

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
