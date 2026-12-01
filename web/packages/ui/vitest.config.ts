import { defineConfig } from "vitest/config"
import { withSolid } from "../../tooling/vitest-solid"

export default defineConfig(
  withSolid({
    test: {
      environment: "node",
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    },
  }),
)
