import { playwright } from "@vitest/browser-playwright"
import { defineConfig } from "vitest/config"
import { withSolid } from "../../tooling/vitest-solid"

/**
 * The Solid binding tests again in the installed Google Chrome (headless),
 * not happy-dom: ref timing, insertion and cleanup order are what the
 * bindings depend on, and a DOM shim can get them subtly wrong. Runs in CI
 * and in the Solid upgrade gate (`bun run solid-gate` in web/).
 */
export default defineConfig(
  withSolid({
    test: {
      name: "chrome",
      include: ["src/solid/**/*.test.tsx"],
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({ launchOptions: { channel: "chrome" } }),
        instances: [{ browser: "chromium" }],
        screenshotFailures: false,
      },
    },
  }),
)
