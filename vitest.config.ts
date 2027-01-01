import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@pitchfork/core": path.resolve(import.meta.dirname, "packages/core/src/index.ts"),
      "@pitchfork/store": path.resolve(import.meta.dirname, "packages/store/src/index.ts"),
      "@pitchfork/wiki": path.resolve(import.meta.dirname, "packages/wiki/src/index.ts"),
      "@pitchfork/providers": path.resolve(import.meta.dirname, "packages/providers/src/index.ts"),
      "@pitchfork/runtime/testing": path.resolve(
        import.meta.dirname,
        "packages/runtime/src/testing.ts",
      ),
      "@pitchfork/runtime": path.resolve(import.meta.dirname, "packages/runtime/src/index.ts"),
      "@pitchfork/sdk/testing": path.resolve(import.meta.dirname, "packages/sdk/src/testing.ts"),
      "@pitchfork/sdk": path.resolve(import.meta.dirname, "packages/sdk/src/index.ts"),
      "@pitchfork/cli": path.resolve(import.meta.dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts"],
  },
});
