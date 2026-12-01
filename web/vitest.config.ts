import { defineConfig } from "vitest/config"
import { withSolid } from "./tooling/vitest-solid"

export default defineConfig(
  withSolid({
    // Views' tests run without the StyleX compiler: tooling/stylex-test-stub.ts.
    resolve: { alias: { "@stylexjs/stylex": new URL("./tooling/stylex-test-stub.ts", import.meta.url).pathname } },
    test: {
      environment: "node",
      include: ["src/**/*.test.ts", "src/**/*.test.tsx", "tooling/**/*.test.ts"],
    },
  }),
)
