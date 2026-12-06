// Primitives every port uses, in one import for port authors:
//
//   import type { Result, ServiceHealth, Namespace } from "../ports/primitives.ts";
//
//   export interface SearchPort {
//     search(query: string, opts?: SearchOptions): Promise<Result<SearchHit[]>>;
//     health(): Promise<ServiceHealth>;
//   }
//
// The data shapes come from contracts/schemas/common.schema.json (the
// cross-language truth); Result and the error taxonomy from contracts/errors/.

export type {
  ApprovalTier,
  BudgetEnvelope,
  HealthStatus,
  Namespace,
  NamespaceAccess,
  Permissions,
  Provenance,
  ServiceHealth,
  Timestamp,
} from "../schemas/common.ts";
export type { Err, Ok, Result } from "../errors/result.ts";
export { err, ok } from "../errors/result.ts";
export type { NovaErrorCode } from "../errors/errors.ts";
export { NovaError } from "../errors/errors.ts";
