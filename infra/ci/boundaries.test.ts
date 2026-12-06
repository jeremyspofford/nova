import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkRepo, violation, zoneOf } from "./boundaries.ts";

const fixture = fileURLToPath(new URL("./test/fixtures/bad-repo", import.meta.url));

describe("zoneOf", () => {
  it("places files by path", () => {
    expect(zoneOf("contracts/ports/search.port.ts").kind).toBe("contracts");
    expect(zoneOf("core/memory/store.ts").kind).toBe("core");
    expect(zoneOf("core/hub/composition-root/wire.ts").kind).toBe("composition-root");
    expect(zoneOf("core/hub/server.ts").kind).toBe("core");
    expect(zoneOf("adapters/search-searxng/src/index.ts").id).toBe("adapter:search-searxng");
    expect(zoneOf("packages/shared/x.ts").kind).toBe("shared");
    expect(zoneOf("packages/design-system/x.ts").kind).toBe("package");
    expect(zoneOf("tests/contract/search.test.ts").kind).toBe("unrestricted");
  });
});

describe("violation", () => {
  const z = zoneOf;
  it("lets core use contracts but never an adapter", () => {
    expect(violation(z("core/a.ts"), z("contracts/ports/x.ts"))).toBeNull();
    expect(violation(z("core/a.ts"), z("adapters/x/src/a.ts"))).toMatch(/composition-root/);
  });
  it("keeps ordinary core off packages/shared (core -> contracts only)", () => {
    expect(violation(z("core/a.ts"), z("packages/shared/x.ts"))).toMatch(/rule 1/);
    expect(violation(z("core/a.ts"), z("core/b.ts"))).toBeNull();
  });
  it("lets only the composition root wire adapters and shared helpers", () => {
    expect(violation(z("core/hub/composition-root/w.ts"), z("adapters/x/src/a.ts"))).toBeNull();
    expect(violation(z("core/hub/composition-root/w.ts"), z("packages/shared/x.ts"))).toBeNull();
  });
  it("lets only the composition root wire a Nova service; the rest of core uses its port", () => {
    expect(violation(z("core/hub/composition-root/w.ts"), z("services/service-manager/src/a.ts"))).toBeNull();
    expect(violation(z("core/hub/server.ts"), z("services/service-manager/src/a.ts"))).toMatch(/inward only/);
  });
  it("forbids adapter -> adapter and service -> service", () => {
    expect(violation(z("adapters/a/i.ts"), z("adapters/b/i.ts"))).toMatch(/another adapter/);
    expect(violation(z("services/a/i.ts"), z("services/b/i.ts"))).toMatch(/never talk/);
  });
  it("forbids adapters reaching into core", () => {
    expect(violation(z("adapters/a/i.ts"), z("core/memory/x.ts"))).not.toBeNull();
  });
  it("keeps contracts free of internal dependencies", () => {
    expect(violation(z("contracts/a.ts"), z("core/x.ts"))).toMatch(/contracts/);
    expect(violation(z("contracts/a.ts"), z("contracts/b.ts"))).toBeNull();
  });
});

describe("checkRepo on a repo with planted violations", () => {
  const found = checkRepo(fixture).map((v) => `${v.file}:${v.line}`);

  it("reports every planted violation and nothing else", () => {
    expect(found.sort()).toEqual(
      [
        "adapters/search-a/src/index.ts:2", // adapter -> adapter (package name)
        "adapters/search-a/src/index.ts:3", // adapter -> core
        "adapters/search-b/src/index.ts:1", // escapes the repo
        "contracts/ports/bad.port.ts:1", // contracts -> core
        "core/memory/bad.ts:1", // core -> adapter (package name)
        "core/memory/bad.ts:2", // core -> adapter (relative, type-only)
        "core/memory/uses-shared.ts:1", // core -> packages/shared
        "services/svc-a/index.ts:1", // service -> service
      ].sort(),
    );
  });
});
