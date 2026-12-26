import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.real.test.ts"], testTimeout: 180_000, hookTimeout: 60_000 },
});
