/**
 * The window-level status surfaces (`status.ts` decides which): the
 * full-pane screens for outdated, superseded, failed and signed out; the
 * quiet banners for storage; the update affordance in the title strip.
 * Connection states are not here: they replace the chat header's subtitle.
 */

import { userGesture } from "@inline/platform"
import { Button, CloseIcon, IconButton } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import { createSignal, Show } from "solid-js"
import { UpdateIcon } from "./icons"
import type { PermissionPrompt } from "../features/notifications"
import type { AppServices } from "./services"
import { statusBannerText, statusScreenText, type StatusBannerKind, type StatusScreenKind } from "./status"

export function StatusScreen(props: { services: AppServices; screen: StatusScreenKind; failure?: string | undefined }) {
  const text = () => statusScreenText[props.screen]
  const [copied, setCopied] = createSignal<"idle" | "copied" | "failed">("idle")
  return (
    <div role="alert" {...stylex.attrs(styles.screen)}>
      <h2 {...stylex.attrs(styles.title)}>{text().title}</h2>
      <p {...stylex.attrs(styles.body)}>{text().body}</p>
      <Show when={props.screen === "failed" && props.failure}>
        <p {...stylex.attrs(styles.detail)}>{props.failure}</p>
      </Show>
      <div {...stylex.attrs(styles.actions)}>
        <Show when={text().action}>
          {(action) => (
            <Button variant="primary" onClick={() => props.services.reload()}>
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

/** Words of the update affordance. */
export const updateText = { label: "Update ready: Reload", tooltip: "A new version of Inline is ready. Reload to use it." } as const

/**
 * "Update ready: Reload". Shown only when the platform has a new build
 * waiting; never reloads by itself. The strip's title keeps priority: in a
 * strip narrower than 320 px (the default sidebar is 240 px) it is an icon
 * button with the words as its name and tooltip (`TitleStrip` is a size
 * container).
 */
export function UpdateButton(props: { services: AppServices }) {
  const apply = () => props.services.applyUpdate()
  return (
    <Show when={props.services.update.get().status === "ready"}>
      <Button size="small" variant="plain" icon={<UpdateIcon />} title={updateText.tooltip} onClick={apply} style={styles.updateWide}>
        {updateText.label}
      </Button>
      <IconButton size="small" label={updateText.label} icon={<UpdateIcon />} onClick={apply} style={styles.updateNarrow} />
    </Show>
  )
}

/** Narrower strips show the update control as an icon (the title would otherwise shrink to a letter). */
const NARROW_STRIP = "@container (max-width: 319px)"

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
  updateWide: {
    display: { default: "inline-flex", [NARROW_STRIP]: "none" },
  },
  updateNarrow: {
    display: { default: "none", [NARROW_STRIP]: "inline-flex" },
  },
})
