import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import stylex from "@stylexjs/unplugin"
import solid from "@solidjs/vite-plugin"
import { defineConfig, type HtmlTagDescriptor, type Plugin } from "vite"
import { contentSecurityPolicy as hostingPolicy, headersFile } from "./tooling/hosting-headers"
import { hoverRules } from "./tooling/hover-rules"
import { serviceWorkerPlugin } from "./tooling/service-worker-plugin"

// The production document policy, from the hosting headers
// (tooling/hosting-headers.ts). A meta tag cannot carry `frame-ancestors`;
// the hosting header does.
const contentSecurityPolicy = hostingPolicy()
  .split("; ")
  .filter((directive) => !directive.startsWith("frame-ancestors"))
  .join("; ")

const sourceDirectory = new URL("./src", import.meta.url).pathname
const packagesDirectory = new URL("./packages", import.meta.url).pathname
const protocolSourceDirectory = new URL("../packages/protocol/src", import.meta.url).pathname

/**
 * Scripts that must run before the first paint, and the content policy forbids
 * inline ones. So tiny same-origin classic scripts in <head>: the saved
 * appearance, and what stands in for the app when its files are missing.
 */
const headScripts = [
  { fileName: "appearance-boot.js", source: "packages/ui/src/theme/boot.js" },
  { fileName: "boot-guard.js", source: "src/app/boot-guard.js" },
]

function headScriptsPlugin(): Plugin {
  return {
    name: "inline-head-scripts",
    buildStart() {
      if (this.meta.watchMode) return
      for (const { fileName, source } of headScripts) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(new URL(source, import.meta.url), "utf8") })
      }
    },
    transformIndexHtml(_html, context): HtmlTagDescriptor[] {
      return headScripts.map(({ fileName, source }) => ({
        tag: "script",
        attrs: { src: `/${context.server ? source : fileName}` },
        injectTo: "head-prepend",
      }))
    },
  }
}

function documentPolicy(): Plugin {
  return {
    name: "inline-document-policy",
    generateBundle() {
      // Static hosts that read `_headers` (Cloudflare, Netlify) send the full policy, the worker's included.
      this.emitFile({ type: "asset", fileName: "_headers", source: headersFile() })
    },
    transformIndexHtml(_html, context): HtmlTagDescriptor[] {
      if (context.server) {
        // StyleX serves its dev stylesheet from a virtual endpoint.
        return [{ tag: "link", attrs: { rel: "stylesheet", href: "/virtual:stylex.css" }, injectTo: "head" }]
      }
      return [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy },
          injectTo: "head-prepend",
        },
      ]
    },
  }
}

// Build IDs sort lexically, newest last: the newest build leads when two
// builds of the app meet.
const buildId = new Date().toISOString()
// The release this build belongs to: package.json's version.
const appVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version

// The sources that shape the boot snapshot: its format, the lists it exports,
// and the row types with the types they import.
const snapshotSources = ["packages/core-protocol/src", "packages/ids/src", "packages/reactive/src/store"]
  .flatMap((directory) => readdirSync(new URL(directory, import.meta.url)).sort().map((name) => `${directory}/${name}`))
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
  .concat("src/app/boot-snapshot/capture.ts", "src/app/boot-snapshot/format.ts")
const snapshotShape = snapshotSources
  .reduce((hash, file) => hash.update(readFileSync(new URL(file, import.meta.url))), createHash("sha256"))
  .digest("hex")

// The demo (a fake signed-in account against a simulated server, plus the
// `__inlineApp` automation hook) is compiled in only by the dev server
// (`import.meta.env.DEV`) and the labs build, which defines `__INLINE_DEMO__`
// as true (tooling/vite.labs.config.ts). It used to be switched on by an
// environment variable, which a stray CI variable could have turned on in a
// production build; that variable is refused outright now.
if (process.env.VITE_ENABLE_DEMO !== undefined) {
  throw new Error(
    "VITE_ENABLE_DEMO is set in the environment. The demo is no longer an environment switch: it is compiled in only by the dev server and the labs build (tooling/vite.labs.config.ts). Unset it.",
  )
}

export default defineConfig({
  define: {
    __INLINE_BUILD_ID__: JSON.stringify(buildId),
    __INLINE_VERSION__: JSON.stringify(appVersion),
    __INLINE_SNAPSHOT_SHAPE__: JSON.stringify(snapshotShape),
    // Never true here: only the labs build overrides it.
    __INLINE_DEMO__: "false",
  },
  plugins: [
    stylex.vite({
      devMode: "full",
      useCSSLayers: true,
      // The types want whole Lightning CSS rules; the visitor names the parts it reads.
      lightningcssOptions: { visitor: hoverRules as never },
      // StyleX resolves token imports itself, so it needs the alias too.
      aliases: {
        "~/*": [`${sourceDirectory}/*`],
        "@inline/ui/tokens/*": [`${packagesDirectory}/ui/src/tokens/*`],
      },
    }),
    solid(),
    headScriptsPlugin(),
    documentPolicy(),
    serviceWorkerPlugin({ buildId, killSwitch: process.env.INLINE_SW_KILL === "1" }),
  ],
  resolve: {
    alias: [
      { find: /^~(?=\/)/, replacement: sourceDirectory },
      // The published protocol package resolves to its built `dist`; the app
      // compiles its sources directly so no prebuild step is needed.
      { find: /^@inline-chat\/protocol$/, replacement: `${protocolSourceDirectory}/index.ts` },
      { find: /^@inline-chat\/protocol\/(.*)$/, replacement: `${protocolSourceDirectory}/$1` },
    ],
    dedupe: ["solid-js", "@solidjs/web", "@solidjs/signals"],
  },
  optimizeDeps: {
    // sqlite-wasm locates its .wasm file relative to its own module; pre-bundling
    // moves the module and breaks that.
    exclude: ["@sqlite.org/sqlite-wasm"],
    // The scan at the start does not follow a page into its workers. What only
    // they import would be found when one runs, and Vite then reloads the page.
    entries: ["**/*.html", "src/**/*worker.ts"],
    // By default Vite holds the bundled dependencies back until every module
    // asked for is done. StyleX's plugin is done with a file only after loading
    // its imports, `@stylexjs/stylex` too, so the two wait for each other: a page
    // asked for in the first 50 ms of a first start would never load.
    holdUntilCrawlEnd: false,
  },
  build: {
    // Served with the build, so Sentry can show our source for a reported position. The source is public.
    sourcemap: true,
    // Every supported browser preloads modules itself.
    modulePreload: { polyfill: false },
    rolldownOptions: {
      // A page runs the files its entry shares with others before the entry itself.
      // In a file of its own the log runs before those, so it hears one that breaks.
      output: { codeSplitting: { groups: [{ name: "page-log", test: /\/src\/app\/page-log\.ts$/ }] } },
    },
  },
  worker: {
    format: "es",
  },
  server: {
    port: 8001,
    strictPort: true,
  },
  preview: {
    port: 8001,
    strictPort: true,
  },
})
