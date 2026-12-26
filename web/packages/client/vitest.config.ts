import path from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: {
    alias: {
      "@inline-chat/protocol": path.resolve(__dirname, "../../../packages/protocol/src"),
      "@inline/log": path.resolve(__dirname, "../log/src/index.ts"),
      "@inline/config": path.resolve(__dirname, "../config/src/index.ts"),
    },
  },
  test: {
    // A guard against hanging, not a time to meet: a busy machine takes several times as long.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
})
