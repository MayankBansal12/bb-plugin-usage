import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "**/.worktrees/**"],
    reporters: process.env.CI || !process.stdout.isTTY ? ["dot"] : ["default"],
  },
});
