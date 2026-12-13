import { vi } from "vitest";
import { resticFixture } from "./restic-fixture.ts";
import { backupContract } from "./suite.ts";

vi.setConfig({ testTimeout: 180_000 });
backupContract("restic", resticFixture);
