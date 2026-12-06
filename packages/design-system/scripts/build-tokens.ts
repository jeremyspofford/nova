// Writes src/styles/tokens.css from the typed tokens in src/tokens/.
// Usage (from the repo root): npm run tokens -w @nova/design-system
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateCss } from "../src/tokens/css.ts";

const out = fileURLToPath(new URL("../src/styles/tokens.css", import.meta.url));
writeFileSync(out, generateCss());
console.log(`wrote ${out}`);
