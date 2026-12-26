/**
 * The gate: one switch on the app model's phase.
 *
 * - `booting`: a neutral frame in the window color while the auth store is
 *   read (local and fast), so a signed-in user never sees sign-in flash.
 * - `signedOut`: the sign-in screen over the model, full window, with a
 *   notice when the account ended elsewhere (another tab, revocation).
 * - `signedIn`: the shell, keyed by the session.
 * - `signingOut`: a neutral frame that says so (silent when the session
 *   being torn down was only painted from the boot snapshot and the auth
 *   store did not confirm it).
 *
 * With a boot snapshot the first phase is `signedIn` (runtime.ts): the shell
 * renders in the first frame from the snapshot, marked
 * `inline.boot.snapshot-paint` once painted.
 *
 * The sign-in screen and the shell are separate chunks (`views.ts`), and the
 * sign-in model's flows are a chunk too (`signin-loader.ts`); until the ones
 * needed have loaded, the neutral frame stands in.
 *
 * A new account's setup step stays on screen after the account signed in
 * (`runtime.heldSignIn`): the session starts behind it, and the shell
 * replaces it when the user continues.
 */

import { attach, Contained } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { AccountSession } from "@inline/view/features"
import { Dynamic, type JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Match, Show, Switch } from "solid-js"
import { Problem } from "./Problem"
import type { AppServices } from "./services"
import type { LazySignIn } from "./signin-loader"

/** The gate, and in its place a way to start again if it, the sidebar or a layer over the panes throws. */
export function App(props: { services: AppServices }) {
  return (
    <Contained fallback={<Problem text="Something went wrong." action="Reload" onAction={() => props.services.reload()} />}>
      <Gate services={props.services} />
    </Contained>
  )
}

function Gate(props: { services: AppServices }) {
  const phase = () => props.services.runtime.app.phase.get()
  /** The sign-in model on screen: signed out, or a new account's setup step held after it signed in. */
  const signIn = (): LazySignIn | undefined => {
    const current = phase()
    if (current.kind === "signedOut") return current.signIn
    if (current.kind === "signedIn") return props.services.runtime.heldSignIn.get()
    return undefined
  }
  /** The session the shell shows, once nothing holds the sign-in screen. */
  const session = (): AccountSession | undefined => {
    const current = phase()
    return current.kind === "signedIn" && !props.services.runtime.heldSignIn.get() ? current.session : undefined
  }
  return (
    <Switch>
      <Match when={phase().kind === "booting"}>
        <NeutralFrame label="Opening Inline" />
      </Match>
      <Match when={phase().kind === "signingOut"}>
        <SigningOutFrame services={props.services} />
      </Match>
      {/* Not keyed: the gate stays (and its screen with it) from signed out to the held setup step. */}
      <Match when={signIn()}>{(current) => <SignInGate services={props.services} signIn={current()} />}</Match>
      {/* Keyed by the session: another account is another shell, its models disposed with the old one. */}
      <Match when={session()} keyed>
        {(current) => <ShellGate services={props.services} session={current} />}
      </Match>
    </Switch>
  )
}

/** The window color and, when asked, one quiet line. The label is always there for assistive technology. */
export function NeutralFrame(props: { label: string; visible?: boolean }) {
  return (
    <div role="status" aria-live="polite" {...stylex.attrs(styles.frame)}>
      <span {...stylex.attrs(props.visible ? styles.frameText : styles.visuallyHidden)}>{props.label}</span>
    </div>
  )
}

/** "Signing out…", except when the account ending was only painted from the boot snapshot. */
function SigningOutFrame(props: { services: AppServices }) {
  return (
    <Show
      when={props.services.runtime.bootSnapshot.get() !== "discarded"}
      fallback={<NeutralFrame label="Opening Inline" />}
    >
      <NeutralFrame label="Signing out…" visible />
    </Show>
  )
}

function LoadFailed(props: { services: AppServices; failed: () => boolean; load: () => Promise<unknown> }) {
  const again = async () => {
    await props.load()
    // After a deploy the host has only the new build's files, and nothing here is lost with a reload.
    if (props.failed() && navigator.onLine) props.services.reload()
  }
  return (
    <Problem text="Inline couldn't load. Check your connection and try again." action="Try Again" onAction={() => void again()} />
  )
}

function SignInGate(props: { services: AppServices; signIn: LazySignIn }) {
  const Page = () => props.services.views.signIn.value.get()
  const model = () => props.signIn.model.get()
  const failed = () => !!props.services.views.signIn.error.get() || !!props.signIn.error.get()
  const load = () => Promise.all([props.services.views.signIn.load(), props.signIn.retry()])
  return (
    <Show
      when={Page() && model() ? { Page: Page()!, model: model()! } : undefined}
      fallback={
        <Show when={failed()} fallback={<NeutralFrame label="Opening Inline" />}>
          <LoadFailed services={props.services} failed={failed} load={load} />
        </Show>
      }
    >
      {(loaded) => <Dynamic component={loaded().Page} services={props.services} model={loaded().model} />}
    </Show>
  )
}

function ShellGate(props: { services: AppServices; session: AccountSession }) {
  const Shell = () => props.services.views.shell.value.get()
  const failed = () => !!props.services.views.shell.error.get()
  return (
    <Show
      when={Shell()}
      fallback={
        <Show when={failed()} fallback={<NeutralFrame label="Opening Inline" />}>
          <LoadFailed services={props.services} failed={failed} load={() => props.services.views.shell.load()} />
        </Show>
      }
    >
      {(Loaded) => (
        <Show
          when={props.session.restoredFromSnapshot}
          fallback={<Dynamic component={Loaded()} services={props.services} session={props.session} />}
        >
          <SnapshotPaint services={props.services}>
            <Dynamic component={Loaded()} services={props.services} session={props.session} />
          </SnapshotPaint>
        </Show>
      )}
    </Show>
  )
}

/** Marks the first paint of a shell restored from the boot snapshot. Adds no box (`display: contents`). */
function SnapshotPaint(props: { services: AppServices; children: JSX.Element }) {
  const marker = (_element: HTMLElement) => {
    props.services.runtime.metrics.markAfterPaint("snapshotPaint")
    props.services.warmup.painted()
  }
  return (
    <div ref={attach(marker)} {...stylex.attrs(styles.contents)}>
      {props.children}
    </div>
  )
}

const styles = stylex.create({
  frame: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.lg,
    blockSize: "100%",
    backgroundColor: color.windowBackground,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  contents: {
    display: "contents",
  },
  frameText: {
    margin: 0,
  },
  visuallyHidden: {
    position: "absolute",
    inlineSize: 1,
    blockSize: 1,
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
})
