// First: Solid tracking for our signals (a `get()` in a view subscribes it), before any view module runs.
import "@inline/reactive/solid"
// Next: errors from here on are logged and reported.
import "./app/page-log"
import { startDocumentAppearance } from "@inline/ui/theme/stylex"
import { render, setTrustedTypesPolicy } from "@solidjs/web"
import "./app/global.css"
import { App } from "./app/App"
import { boot } from "./app/boot"
import { showBootFailure } from "./app/boot-failure"
import { createBootMetrics } from "./app/perf"
import { templatePolicy, type TemplatePolicyFactory } from "./app/trusted-templates"

// Before anything renders: Solid's templates go through a named Trusted Types policy.
setTrustedTypesPolicy(templatePolicy((globalThis as { trustedTypes?: TemplatePolicyFactory }).trustedTypes))

// First: the appearance on <html> (the pre-paint script set the canvas; this
// applies the classes and removes its stand-ins), then the boot mark.
const appearance = startDocumentAppearance()
const metrics = createBootMetrics({ performance: globalThis.performance })
metrics.mark("bootStart")

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root")

/** There is something to see: the line shown while the app's files were missing goes (boot-guard.js). */
const shown = () => window.dispatchEvent(new Event("inline-shown"))

const services = await boot({ appearance, metrics }).catch((error: unknown) => {
  showBootFailure(root)
  shown()
  throw error
})
render(() => <App services={services} />, root)
shown()
