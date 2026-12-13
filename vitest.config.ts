import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/fixtures/**", ".worktrees/**"],
    setupFiles: ["tests/support/temp-setup.ts"],
  },
});
