import { readFileSync } from "node:fs"
import stylex from "@stylexjs/unplugin"
import solid from "@solidjs/vite-plugin"
import { defineConfig, type HtmlTagDescriptor, type Plugin } from "vite"
import { contentSecurityPolicy as hostingPolicy, headersFile } from "./tooling/hosting-headers"
import { hoverRules } from "./tooling/hover-rules"
import { serviceWorkerPlugin } from "./tooling/service-worker-plugin"
import { shortClassNames } from "./tooling/short-class-names"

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

const appearanceBootPath = new URL("./packages/ui/src/theme/boot.js", import.meta.url)

/**
 * The saved appearance must be applied before first paint, and the content
 * policy forbids inline scripts. So a tiny same-origin classic script in
 * <head> does it (packages/ui/src/theme/README.md).
 */
function appearanceBoot(): Plugin {
  return {
    name: "inline-appearance-boot",
    buildStart() {
      if (this.meta.watchMode) return
      this.emitFile({
        type: "asset",
        fileName: "appearance-boot.js",
        source: readFileSync(appearanceBootPath, "utf8"),
      })
    },
    transformIndexHtml(_html, context): HtmlTagDescriptor[] {
      const src = context.server ? "/packages/ui/src/theme/boot.js" : "/appearance-boot.js"
      return [{ tag: "script", attrs: { src }, injectTo: "head-prepend" }]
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

/**
 * Chunking for the initial set (web/docs/performance.md, "Measuring the
 * initial JavaScript"). Rolldown's automatic chunking splits every module
 * the entry shares with a dynamic chunk into a small file of its own, so the
 * entry's closure was about 20 files, each gzipped alone. The `boot` group
 * puts that code back into one file without moving a module into or out of
 * any load path: it holds the modules Rolldown tags `$initial` (statically
 * imported by an entry, after tree shaking) that are also in the app entry's
 * import graph, which is always loaded first by every path.
 *
 * Never an entry module itself: an entry's top-level code (`main.tsx` boots
 * and renders the app) must run only for its own page, so it stays in its
 * own entry chunk and a page that shares the group's modules never runs it.
 * The labs build turns the group off (`tooling/vite.labs.config.ts`), and
 * `bun run size --entries` checks both builds for it.
 */
type ModuleGraph = {
  getModuleInfo(id: string): { readonly importedIds: readonly string[]; readonly isEntry: boolean } | null
}

const appEntry = new URL("./src/main.tsx", import.meta.url).pathname

/** The app entry's import graph (an over-approximation; `$initial` makes it exact), once per chunking pass. */
const appGraph = (() => {
  let cache: { key: object; ids: Set<string> } | undefined
  return (graph: ModuleGraph): Set<string> | undefined => {
    const key = graph.getModuleInfo(appEntry)
    if (!key) return undefined
    if (cache?.key !== key) {
      const ids = new Set<string>()
      const stack = [appEntry]
      while (stack.length > 0) {
        const id = stack.pop()
        if (id === undefined || ids.has(id)) continue
        ids.add(id)
        for (const next of graph.getModuleInfo(id)?.importedIds ?? []) stack.push(next)
      }
      cache = { key, ids }
    }
    return cache.ids
  }
})()

const bootGroup = (id: string, graph: ModuleGraph): string | null =>
  !graph.getModuleInfo(id)?.isEntry && !later.includes(id) && appGraph(graph)?.has(id) ? "boot" : null

/**
 * The `Shell` group: the signed-in shell's chunk together with every module
 * it statically imports that is not in `boot`. Automatic chunking split the
 * modules the shell shares with deferred chunks (settings, content, chat
 * info, ...) into a dozen small files, each gzipped alone; the signed-in set
 * then loaded all of them before its first paint anyway. One file holds them
 * now, and a deferred chunk that shares one imports the shell's file, which
 * is always there before it (every such chunk is requested by the signed-in
 * shell or after it).
 *
 * Never a module that can load without the shell: anything reachable from
 * the chunks requested while signed out or before any shell exists (the
 * sign-in screen, the auth flows, the boot's own warm-up: service worker,
 * storage sweep, notifications) stays where automatic chunking puts it, so
 * signing out never downloads or runs the shell. That set is closed under
 * imports, so the group never forms a cycle with it.
 *
 * Nor modules only a later screen runs (`later`, kept out of `boot` too): the
 * first paint reaches them through a package's index file and runs none of them.
 * Should it start to, the import stays static and `bun run size` counts it.
 */
const shellEntry = new URL("./src/app/Shell.tsx", import.meta.url).pathname
const withoutShell = [
  "./src/app/signin-chunk.ts",
  "./packages/auth/src/flows/index.ts",
  "./src/sw/register.ts",
  "./src/core/account-storage-sweep.ts",
  "./src/app/notifications-chunk.ts",
].map((path) => new URL(path, import.meta.url).pathname)

const later = [
  ...["dialog", "listbox", "popover", "tabs", "toggle"].map((name) => `ui/src/${name}/controller`),
  // The listbox's and menus' own parts.
  "ui/src/listbox/selection",
  "ui/src/foundations/collection",
  "ui/src/foundations/typeahead",
  // The focus trap of dialogs and popovers.
  "ui/src/foundations/focus",
  // The content chunk's, copying, and find's marks.
  "chat-ui/src/text/highlight",
  "chat-ui/src/service/headers",
  "chat-ui/src/text/document-text",
  "chat-ui/src/media/rich-layout",
  // Attachments and voice messages.
  "core-protocol/src/media-sends",
].map((path) => new URL(`./packages/${path}.ts`, import.meta.url).pathname)

/**
 * Modules the shell runs before its first paint that `withoutShell` reaches
 * only on paper: the sign-in screen and the notifications import the kit's,
 * chat-ui's and view's index files, and use none of these. Left to automatic
 * chunking they were eight small files, each gzipped alone and all loaded
 * before the shell's first paint anyway; in the shell's file they cost less.
 * Should a signed-out screen start to use one, it would load the shell:
 * the signed-out size (`bun run size`) nearly doubles. Take it off the list then.
 */
const shellOnly = [
  ...["solid/Controls.tsx", "solid/LazyMenu.tsx", "solid/ThreadAvatar.tsx", "solid/icons.tsx"].map((path) => `ui/src/${path}`),
  ...["context-menu/kit.ts", "context-menu/trigger.ts", "foundations/lazy.ts", "foundations/normalize-text.ts"].map((path) => `ui/src/${path}`),
  ...["direction", "local-time", "format/time", "service/replies", "service/via"].map((path) => `chat-ui/src/${path}.ts`),
  ...["build", "detect-links", "reuse", "types"].map((name) => `chat-ui/src/text/${name}.ts`),
  ...["files", "frame", "layout", "mosaic", "stripped", "variants"].map((name) => `chat-ui/src/media/${name}.ts`),
  "view/src/features/pinned-bar.ts",
  // The window's title names destinations too, in the notifications chunk, which only a session loads.
  "../src/app/pane-registry.ts",
].map((path) => new URL(`./packages/${path}`, import.meta.url).pathname)

type FullModuleGraph = {
  getModuleInfo(
    id: string,
  ): { readonly importedIds: readonly string[]; readonly dynamicallyImportedIds: readonly string[]; readonly isEntry: boolean } | null
}

const graphFrom = (graph: FullModuleGraph, starts: readonly string[], dynamic: boolean): Set<string> => {
  const ids = new Set<string>()
  const stack = [...starts]
  while (stack.length > 0) {
    const id = stack.pop()
    if (id === undefined || ids.has(id)) continue
    const info = graph.getModuleInfo(id)
    if (!info) continue
    ids.add(id)
    for (const next of info.importedIds) stack.push(next)
    if (dynamic) for (const next of info.dynamicallyImportedIds) stack.push(next)
  }
  return ids
}

const shellGraph = (() => {
  let cache: { key: object; ids: Set<string> } | undefined
  return (graph: FullModuleGraph): Set<string> | undefined => {
    const key = graph.getModuleInfo(shellEntry)
    if (!key) return undefined
    if (cache?.key !== key) {
      const outside = graphFrom(graph, withoutShell, true)
      const ids = graphFrom(graph, [shellEntry], false)
      for (const id of [...outside, ...later]) ids.delete(id)
      for (const id of shellOnly) ids.add(id)
      cache = { key, ids }
    }
    return cache.ids
  }
})()

/**
 * The chunks a first screen waits for, by file name: the shell and the message
 * content, the sign-in screen and its flows. Only these have their shared files
 * requested along with them. The table that does it names every file of every
 * later chunk by its hash, which hardly compresses, and it is in the first
 * download (2 kB). The others are loaded on the idle lane after the first
 * paint, where finding a shared file one step later costs nothing.
 */
const awaitedChunk = /^assets\/(?:Shell|content-chunk|signin|flows)-/

const shellGroup = (id: string, graph: FullModuleGraph): string | null => (shellGraph(graph)?.has(id) ? "Shell" : null)

// Build IDs sort lexically, newest last: the newest build leads when two
// builds of the app meet (see web/docs/architecture.md, "Version skew").
const buildId = new Date().toISOString()
// The release this build belongs to: package.json's version.
const appVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version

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

const classNames = shortClassNames()

export default defineConfig({
  define: {
    __INLINE_BUILD_ID__: JSON.stringify(buildId),
    __INLINE_VERSION__: JSON.stringify(appVersion),
    // Never true here: only the labs build overrides it.
    __INLINE_DEMO__: "false",
  },
  plugins: [
    stylex.vite({
      devMode: "full",
      useCSSLayers: true,
      // The types want whole Lightning CSS rules; the visitor names the parts it reads.
      lightningcssOptions: { visitor: { ...hoverRules, ...classNames.visitor } as never },
      // StyleX resolves token imports itself, so it needs the alias too.
      aliases: {
        "~/*": [`${sourceDirectory}/*`],
        "@inline/ui/tokens/*": [`${packagesDirectory}/ui/src/tokens/*`],
      },
    }),
    classNames.plugin,
    solid(),
    appearanceBoot(),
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
    // Every supported browser (`browserslist`) preloads modules itself; the polyfill would only check that and stop.
    modulePreload: {
      polyfill: false,
      resolveDependencies: (file, deps, { hostType }) => (hostType === "html" || awaitedChunk.test(file) ? deps : []),
    },
    rolldownOptions: {
      ...(process.env.SHELLENTRY ? { input: { index: new URL("./index.html", import.meta.url).pathname, Shell: shellEntry } } : {}),
      output: {
        codeSplitting: {
          groups: [
            { name: bootGroup, tags: ["$initial"] },
            // After `boot`, which keeps its modules; dependencies are not pulled in, so nothing outside the shell's own set joins it.
            { name: shellGroup, includeDependenciesRecursively: false },
          ],
        },
      },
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
