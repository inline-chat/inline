/**
 * The window-level status surfaces (`status.ts` decides which): the quiet
 * banners for storage and notifications. The full-pane screens
 * (`StatusScreen.tsx`) and the update affordance (`UpdateButton.tsx`) are
 * chunks of their own.
 * Connection states are not here: they replace the chat header's subtitle.
 */

import { userGesture } from "@inline/platform"
import { Button, CloseIcon, IconButton } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import type { PermissionPrompt } from "../features/notifications"
import type { AppServices } from "./services"
import { statusBannerText, type StatusBannerKind } from "./status"

export function StatusBanner(props: { banner: StatusBannerKind }) {
  return (
    <div role="status" {...stylex.attrs(styles.banner, props.banner === "storageFull" && styles.bannerWarning)}>
      {statusBannerText[props.banner]}
    </div>
  )
}

/** "Turn on notifications": a quiet, dismissible banner while the browser has not been asked. Asks only from the click. */
export function NotificationPromptBanner(props: { services: AppServices }) {
  return <Show when={props.services.notificationPrompt.get()}>{(prompt) => <PromptBanner prompt={prompt()} />}</Show>
}

function PromptBanner(props: { prompt: PermissionPrompt }) {
  return (
    <Show when={props.prompt.showPrompt.get()}>
      <div role="region" aria-label="Notifications" {...stylex.attrs(styles.banner, styles.prompt)}>
        <span {...stylex.attrs(styles.promptText)}>Get notified about new messages.</span>
        <Button size="small" variant="primary" onClick={(event) => void props.prompt.requestPermission(userGesture(event))}>
          Turn On Notifications
        </Button>
        <IconButton size="small" label="Not Now" icon={<CloseIcon />} onClick={() => props.prompt.dismiss()} />
      </div>
    </Show>
  )
}

const styles = stylex.create({
  banner: {
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.lg,
    borderBlockEndWidth: 1,
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
    backgroundColor: color.controlHover,
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
  },
  prompt: {
    display: "flex",
    alignItems: "center",
    gap: space.md,
    paddingBlock: space.xs,
  },
  promptText: {
    flexGrow: 1,
    minInlineSize: 0,
  },
  bannerWarning: {
    color: color.label,
  },
})
