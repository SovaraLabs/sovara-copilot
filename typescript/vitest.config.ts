import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Tests never read the developer's `sovara login` session, Sovara settings or Copilot home.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    clearMocks: true,
    restoreMocks: true,
    env: {
      HOME: mkdtempSync(join(tmpdir(), "sovara-copilot-test-")),
      SOVARA_SERVER_URL: "",
      SOVARA_API_KEY: "",
      SOVARA_PROJECT: "",
      COPILOT_HOME: "",
      COPILOT_AGENT_SESSION_ID: "",
    },
  },
});
