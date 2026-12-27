import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@embabel/realm-types": fileURLToPath(new URL("./tests/realm-types.ts", import.meta.url)) },
  },
  // Compiles the `@Reads()` decorator, which Node cannot run.
  esbuild: { target: "es2022" },
  test: { globals: true, include: ["tests/**/*.test.ts"] },
});
