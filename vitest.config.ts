import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"], testTimeout: 10_000 } },
      { test: { name: "service", include: ["test/service/**/*.test.ts", "test/connector-cli.test.mjs"], testTimeout: 45_000, hookTimeout: 30_000,
        globalSetup: ["test/fixtures/cli-build.ts"] } },
      { test: { name: "browser", include: ["test/browser/**/*.test.ts"], testTimeout: 90_000, hookTimeout: 30_000,
        expect: { poll: { timeout: 5_000 } }, setupFiles: ["test/fixtures/browser-ready.ts"] } },
    ],
  },
});
