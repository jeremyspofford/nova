// Service runtime port: how the Service Manager runs one service instance.
//
// A runtime knows how to install, start, stop and health-check a service
// version described by a manifest (a local child process, later a container,
// ...). It knows nothing about version history, health policy, events or
// promotion decisions: those belong to the Service Manager
// (services/service-manager/), which composes the calls below into
// install / update / rollback (#42, docs/spec/13-build-vs-integrate-map-v3.md).
//
// An instance is one (serviceId, version) pair. Several versions of one
// service may be installed at once; at most one of them is meant to run.
//
// Every method returns a Result with the shared error taxonomy and never
// throws. Every method is idempotent: repeating a call that already took
// effect returns success with the current state and changes nothing.
//
// Contract suite: tests/contract/service-runtime/. An adapter that fails it
// is not a Nova runtime.

import type { Identifier, Semver } from "../schemas/common.ts";
import type { ServiceManifest } from "../schemas/service-manifest.ts";
import type { Result, ServiceHealth, Timestamp } from "./primitives.ts";

/** Names one installed version of one service. */
export interface InstanceRef {
  serviceId: Identifier;
  version: Semver;
}

/**
 * installed: known to the runtime, not running.
 * running: started and not known to have exited (it may still be unhealthy).
 * exited: it was running and stopped on its own (crashed or quit); `exitCode`/`exitSignal` say how.
 */
export type InstanceState = "installed" | "running" | "exited";

export interface InstanceInfo extends InstanceRef {
  state: InstanceState;
  /** Where the running service listens, e.g. "http://127.0.0.1:41234". Present while running. */
  baseUrl?: string;
  startedAt?: Timestamp;
  exitCode?: number;
  exitSignal?: string;
}

export interface ServiceRuntimePort {
  /**
   * Makes a version runnable without starting it. Validating the manifest
   * against its schema is the caller's job; the runtime rejects a manifest
   * it cannot run (e.g. no `run` section it understands) with
   * NovaInvalidInputError. Installing the same (id, version) again with the
   * same manifest is a no-op; with a different manifest it is
   * NovaConflictError (a version's manifest never changes once installed).
   */
  install(manifest: ServiceManifest): Promise<Result<InstanceInfo>>;

  /**
   * Starts an installed version. Already running: returns its info unchanged.
   * Not installed: NovaNotFoundError. Could not start (e.g. the command does
   * not exist): NovaUnavailableError, and the instance stays "installed".
   * Starting does not wait for the service to become healthy.
   */
  start(ref: InstanceRef): Promise<Result<InstanceInfo>>;

  /**
   * Stops a version (graceful first, forced after the runtime's grace
   * period). Not running: returns its info unchanged. Not installed:
   * NovaNotFoundError. The version stays installed.
   *
   * Everything the version started goes with it: helper processes, even
   * ones that ignore the graceful signal or outlive the main process, and
   * even when the main process had already exited on its own. The same
   * holds wherever a runtime stops a version (update, rollback, remove,
   * starting an exited version again, the runtime shutting down).
   */
  stop(ref: InstanceRef): Promise<Result<InstanceInfo>>;

  /** Current state of a version. Not installed: NovaNotFoundError. */
  inspect(ref: InstanceRef): Promise<Result<InstanceInfo>>;

  /**
   * Probes the version's health endpoint (manifest `health`) once.
   * The check itself failing is not an error: an instance that is not
   * running, unreachable, slow past the timeout or answering non-2xx is
   * Ok({ status: "unhealthy", message }). Only an unknown version is an error
   * (NovaNotFoundError).
   */
  checkHealth(ref: InstanceRef): Promise<Result<ServiceHealth>>;

  /**
   * Replaces the running `from` version with `to`: installs `to` (as
   * install()), stops `from`, starts `to`. Returns `to`'s info.
   *
   * Guarantees:
   * - `from` stays installed, so a later rollback() can return to it.
   * - If `to` cannot be installed or started, `from` is started again before
   *   the error is returned: a failed update leaves the old version running.
   * - It does not judge health. Deciding whether `to` is good (and rolling
   *   back if not) is the caller's job.
   * Repeating it once `to` runs and `from` is stopped returns `to`'s info.
   */
  update(from: InstanceRef, to: ServiceManifest): Promise<Result<InstanceInfo>>;

  /**
   * Returns to an earlier installed version: stops `from`, starts `to`.
   * Returns `to`'s info.
   *
   * Guarantees:
   * - `to` runs with exactly the manifest it was installed with.
   * - `to` not installed: NovaNotFoundError, and nothing is stopped.
   * - If `to` cannot be started, the runtime tries to start `from` again and
   *   returns the error (NovaUnavailableError).
   * - The runtime holds no service data, so a rollback never touches data;
   *   a service whose new version migrated its data must handle that itself.
   */
  rollback(from: InstanceRef, to: InstanceRef): Promise<Result<InstanceInfo>>;

  /** Stops (if running) and forgets a version. Not installed: Ok, nothing to do. */
  remove(ref: InstanceRef): Promise<Result<void>>;

  /** Health of the runtime itself, not of any service it runs. */
  health(): Promise<ServiceHealth>;
}
