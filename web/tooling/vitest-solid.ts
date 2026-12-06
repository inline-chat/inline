/**
 * Vitest settings for packages with Solid views: compile `.tsx` with Solid's
 * plugin and resolve Solid's browser build (its default in Node is the
 * server renderer, which cannot mount). Component tests still pick a DOM per
 * file (`// @vitest-environment happy-dom`).
 */
import solid from "@solidjs/vite-plugin"
import { mergeConfig } from "vitest/config"
import type { ViteUserConfig } from "vitest/config"

export const withSolid = (config: ViteUserConfig): ViteUserConfig =>
  mergeConfig(
    {
      // Vitest's types are on Vite 7, the plugin's on Vite 8; the runtime accepts it.
      plugins: [solid({ dev: true }) as never],
      resolve: { conditions: ["browser", "development"] },
      test: {
        setupFiles: [new URL("./vitest-dom-setup.ts", import.meta.url).pathname],
        server: { deps: { inline: [/solid-js/, /@solidjs\//] } },
      },
    },
    config,
  )
