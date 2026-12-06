// Nova contracts: ports, schemas, events and errors. The law every core
// module and adapter is built against. No implementations live here.
//
// Each module's public API is snapshotted in contracts/api/ and versioned in
// contracts/versions.json. CI fails when a module's API changes without a
// matching version bump; a breaking change needs a major bump and an ADR in
// docs/adr/ (rule 4, docs/architecture/14-repo-structure-and-contracts.md).
//
// How to add a port: contracts/README.md.
export * from "./errors/index.ts";
export * from "./events/index.ts";
export * from "./schemas/index.ts";
