import type { JSX } from "@solidjs/web"
import { createEffect, Errored, untrack } from "solid-js"

/**
 * Keeps an error in `children` where it happened. Solid stops every update
 * on the page when a computation throws and nothing above it catches, so one
 * row that cannot be drawn would freeze the window. Here only `fallback`
 * takes the place of the children, whether they threw when they were created
 * or on a later update.
 *
 * The error goes to `reportError`, the browser's own path for uncaught ones,
 * so one listener on the window records them all. Children come back by
 * themselves once what they read lets them render; `retryOn` also creates
 * them again when it changes (a component that threw while it was created has
 * nothing left that could notice the change).
 */
export function Contained(props: { fallback: JSX.Element; retryOn?: unknown; children: JSX.Element }) {
  return (
    <Errored
      fallback={(error, reset) => {
        reportError(untrack(error))
        createEffect(() => props.retryOn, () => reset(), { defer: true })
        return props.fallback
      }}
    >
      {props.children}
    </Errored>
  )
}
