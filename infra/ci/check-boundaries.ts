// CI entry point: fails when any import crosses a forbidden boundary.
// Usage: node infra/ci/check-boundaries.ts [repo-root]
import { resolve } from "node:path";
import { checkRepo } from "./boundaries.ts";

const root = resolve(process.argv[2] ?? ".");
const violations = checkRepo(root);
if (violations.length === 0) {
  console.log("import boundaries: ok");
} else {
  for (const v of violations) {
    console.error(`${v.file}:${v.line}  import "${v.specifier}" -> ${v.target}\n  ${v.reason}`);
  }
  console.error(`\nimport boundaries: ${violations.length} violation(s)`);
  process.exit(1);
}
