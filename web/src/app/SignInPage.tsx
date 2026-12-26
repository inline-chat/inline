/**
 * The signed-out window: the sign-in screen, and above it a notice when the
 * account ended elsewhere or left something behind on this device. In the
 * sign-in chunk (`signin-chunk.ts`), so a signed-in start does not load it.
 */

import type { SignInModel } from "@inline/auth/flows"
import { attach } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { SignInScreen } from "../features/signin"
import type { AppServices } from "./services"

/** Google and Apple through the API's web hand-off (`return_to`, server `supportedWebReturnUrl`). */
const WEB_PROVIDERS = ["google", "apple"] as const

/**
 * Said on the sign-in screen when the last sign-out could not confirm the
 * erase (`AccountSession.end` resolved `eraseFailed` or `timedOut`). The boot
 * sweep and the account's next start remove what is left.
 */
const eraseIncompleteText = {
  title: "Some data from your last session may still be on this device.",
  body: "It will be removed the next time Inline starts.",
} as const

export function SignInPage(props: { services: AppServices; model: SignInModel }) {
  const reason = () => props.services.runtime.signedOutReason.get()
  const eraseIncomplete = () => props.services.runtime.eraseIncomplete.get()
  const marker = (_element: HTMLElement) => {
    props.services.runtime.metrics.markAfterPaint("signInPaint")
    props.services.warmup.painted()
  }
  return (
    <div ref={attach(marker)} {...stylex.attrs(styles.signIn)}>
      <Show when={reason() || eraseIncomplete()}>
        <div role="status" {...stylex.attrs(styles.notice)}>
          <span>
            {reason() === "revoked"
              ? "This session was ended. Sign in again to continue."
              : reason() === "elsewhere"
                ? "You were signed out in another tab or window."
                : reason() === "unreadable"
                  ? "Inline couldn't read your saved session. Reload to try again before signing in."
                  : null}
            {reason() && eraseIncomplete() ? " " : null}
            {eraseIncomplete() ? `${eraseIncompleteText.title} ${eraseIncompleteText.body}` : null}
          </span>
          <Show when={reason() === "unreadable"}>
            <Button size="small" onClick={() => props.services.reload()}>
              Reload
            </Button>
          </Show>
          <Button variant="plain" size="small" onClick={() => props.services.runtime.dismissSignedOutReason()}>
            Dismiss
          </Button>
        </div>
      </Show>
      <div {...stylex.attrs(styles.signInScreen)}>
        <SignInScreen
          model={props.model}
          codeLength={props.services.codeLength}
          enabledProviders={WEB_PROVIDERS}
        />
      </div>
    </div>
  )
}

const styles = stylex.create({
  signIn: {
    display: "flex",
    flexDirection: "column",
    blockSize: "100%",
    backgroundColor: color.windowBackground,
  },
  signInScreen: {
    flexGrow: 1,
    minBlockSize: 0,
    overflowY: "auto",
  },
  notice: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.xl,
    backgroundColor: color.controlHover,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
  },
})
