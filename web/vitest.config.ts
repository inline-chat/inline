import { defineConfig } from "vitest/config"
import { withSolid } from "./tooling/vitest-solid"

export default defineConfig(
  withSolid({
    // Views' tests run without the StyleX compiler: tooling/stylex-test-stub.ts.
    resolve: { alias: { "@stylexjs/stylex": new URL("./tooling/stylex-test-stub.ts", import.meta.url).pathname } },
    test: {
      environment: "node",
      // A guard against hanging, not a time to meet: a busy machine takes several times as long.
      testTimeout: 30_000,
      hookTimeout: 30_000,
      include: ["src/**/*.test.ts", "src/**/*.test.tsx", "tooling/**/*.test.ts"],
    },
  }),
)
