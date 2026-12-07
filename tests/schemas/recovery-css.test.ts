// novad's recovery page inlines the design system's styles from copies next
// to its Go code (go:embed cannot reach outside the Go module). The copies
// must stay identical to packages/design-system, or the page drifts from
// the approved tokens and components. After a design-system change:
//   npm run sync:recovery-css

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repo = join(import.meta.dirname, "../..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");

describe("the recovery page's design-system styles", () => {
  for (const name of ["tokens.css", "components.css"]) {
    it(`apps/novad/internal/recovery/${name} is packages/design-system/src/styles/${name}`, () => {
      expect(read(`apps/novad/internal/recovery/${name}`), "run: npm run sync:recovery-css").toBe(read(`packages/design-system/src/styles/${name}`));
    });
  }
});
