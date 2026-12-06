// Fixture manifests for the process runtime: the fixture HTTP service
// (tests/fixtures/services/http-service.ts) run with this Node binary.
import { join } from "node:path";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import { baseManifest, type FixtureOptions, type RuntimeFixtures } from "./suite.ts";

const SERVICE = join(import.meta.dirname, "../../fixtures/services/http-service.ts");

export const processFixtures: RuntimeFixtures = {
  service: (o: FixtureOptions): ServiceManifest => ({
    ...baseManifest(o.id, o.version),
    run: {
      process: {
        command: process.execPath,
        args: [
          SERVICE,
          ...(o.unhealthy ? ["--unhealthy"] : []),
          ...(o.helper ? ["--helper"] : []),
          ...(o.exitAfterMs !== undefined ? ["--exit-after-ms", String(o.exitAfterMs)] : []),
        ],
        ...(o.env ? { env: o.env } : {}),
      },
    },
  }),
  unstartable: (o: FixtureOptions): ServiceManifest => ({
    ...baseManifest(o.id, o.version),
    run: { process: { command: "/nonexistent/nova-no-such-command" } },
  }),
  unrunnable: (o: FixtureOptions): ServiceManifest => baseManifest(o.id, o.version),
};
