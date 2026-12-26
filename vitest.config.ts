import { configDefaults, defineConfig } from "vitest/config";

// Tests on real agents spend the person's own plan, so they run alone: pnpm test:real.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "**/*.real.test.ts"] },
});
