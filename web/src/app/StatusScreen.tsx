/**
 * The full-pane status screens (`status.ts` decides which): outdated,
 * superseded, failed, signed out and signing out. Rare, so a chunk of its
 * own (`Shell.tsx` loads it when one shows), out of the first paint's code.
 */

import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createSignal, Show } from "solid-js"
import type { AppServices } from "./services"
import type { StatusScreenKind } from "./status"

/** Words for each full-window status screen. A screen without `action` has no button (it ends by itself). */
export const statusScreenText: Record<StatusScreenKind, { title: string; body: string; action?: string }> = {
  outdated: {
    title: "Inline was updated",
    body: "The data on this device was written by a newer version of Inline. Reload to continue with it.",
    action: "Reload",
  },
  superseded: {
    title: "Inline was updated in another tab",
    body: "A newer version of Inline is running in another tab. Reload this tab to use it.",
    action: "Reload",
  },
  failed: {
    title: "Inline couldn't start",
    body: "Something stopped Inline from opening its data on this device. Try again, and if it keeps happening, copy the diagnostics and send them to us.",
    action: "Try Again",
  },
  signedOut: {
    title: "Signing out",
    body: "This session has ended.",
    action: "Reload",
  },
  signingOut: {
    title: "Signing out…",
    body: "Removing this account's messages and files from this device.",
  },
}

/** `failed`, when trying again cannot help. */
const damagedText = {
  title: "Inline can't read its data on this device",
  body: "Resetting removes the damaged data and loads your chats again. You stay signed in. Drafts and messages that weren't sent yet are lost.",
  action: "Try Again",
}

export function StatusScreen(props: {
  services: AppServices
  screen: StatusScreenKind
  failure?: string | undefined
  /** The data on this device is damaged: start over without it. */
  onReset?: (() => void) | undefined
}) {
  const text = () => (props.onReset ? damagedText : statusScreenText[props.screen])
  const [copied, setCopied] = createSignal<"idle" | "copied" | "failed">("idle")
  return (
    <div role="alert" {...stylex.attrs(styles.screen)}>
      <h2 {...stylex.attrs(styles.title)}>{text().title}</h2>
      <p {...stylex.attrs(styles.body)}>{text().body}</p>
      <Show when={props.screen === "failed" && !props.onReset && props.failure}>
        <p {...stylex.attrs(styles.detail)}>{props.failure}</p>
      </Show>
      <div {...stylex.attrs(styles.actions)}>
        <Show when={props.onReset}>
          {(reset) => (
            <Button variant="primary" onClick={() => reset()()}>
              Reset Data
            </Button>
          )}
        </Show>
        <Show when={text().action}>
          {(action) => (
            <Button variant={props.onReset ? "secondary" : "primary"} onClick={() => props.services.reload()}>
              {action()}
            </Button>
          )}
        </Show>
        <Show when={props.screen === "failed"}>
          <Button
            onClick={() => {
              void props.services.copyDiagnostics().then((ok) => setCopied(ok ? "copied" : "failed"))
            }}
          >
            Copy Diagnostics
          </Button>
        </Show>
      </div>
      <p role="status" {...stylex.attrs(styles.detail)}>
        {copied() === "copied" ? "Diagnostics copied." : copied() === "failed" ? "Couldn't copy the diagnostics." : ""}
      </p>
    </div>
  )
}

const styles = stylex.create({
  screen: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.md,
    blockSize: "100%",
    paddingInline: space.huge,
    textAlign: "center",
    backgroundColor: color.windowBackground,
    fontFamily: font.familySystem,
  },
  title: {
    margin: 0,
    color: color.label,
    fontSize: font.sizeTitle2,
    fontWeight: font.weightSemibold,
  },
  body: {
    margin: 0,
    maxInlineSize: "42ch",
    color: color.secondaryLabel,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  detail: {
    margin: 0,
    minBlockSize: "1lh",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
  actions: {
    display: "flex",
    gap: space.md,
    marginBlockStart: space.md,
  },
})
