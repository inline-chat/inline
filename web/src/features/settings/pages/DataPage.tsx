/** Data & Storage: how much Inline keeps on this device, and clearing cached media. */

import type { Platform } from "@inline/platform"
import { attach, createDerivedModel } from "@inline/reactive/solid"
import { Button } from "@inline/ui/solid"
import { createMemo, Show, untrack } from "solid-js"
import { ClearMediaAction, clearMediaStatusText, refreshEstimateOnShow } from "../controls"
import { formatBytes } from "../format"
import { Note, Row, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"

export function DataPage(props: {
  model: SettingsModel
  platform: Platform
  onClearCachedMedia?: (() => Promise<void> | void) | undefined
}) {
  const storage = () => props.platform.storage
  const estimate = () => {
    const available = storage()
    return available.available ? available.estimate.get() : null
  }
  // Rebuilt when the handler or the platform changes (the lab swaps the handler while the page shows).
  const clear = createMemo(() => props.onClearCachedMedia)
  const action = createDerivedModel(() => {
    const available = props.platform.storage
    const handler = clear()
    return new ClearMediaAction({
      ...(handler ? { clear: handler } : {}),
      ...(available.available ? { refresh: () => available.refreshEstimate() } : {}),
    })
  })
  const status = () => action().status.get()
  const statusText = () => clearMediaStatusText(status())
  const usage = () => {
    if (!storage().available) return "Not available in this browser"
    const value = estimate()
    return value ? formatBytes(value.usage) : "Measuring…"
  }

  return (
    // The platform is fixed for the page's life, so this part is made once.
    <div ref={attach(untrack(() => refreshEstimateOnShow(props.platform.storage)))}>
      <Section>
        <Row model={props.model} item="storageUsage" control={() => <Note live>{usage()}</Note>} />
        {/* Not shown until the core can clear its cache: a row that never works says nothing useful. */}
        <Show when={action().available}>
          <Row
            model={props.model}
            item="clearCachedMedia"
            description="Photos, videos and files downloaded to this device. They stay in your chats and download again when you open them."
            control={(ids) => (
              <>
                <Show when={statusText()}>
                  <Note tone={status() === "failed" ? "warning" : "normal"} live>
                    {statusText()}
                  </Note>
                </Show>
                <Button
                  aria-describedby={ids.descriptionId}
                  busy={status() === "clearing"}
                  onClick={() => void action().run()}
                >
                  Clear Cached Media
                </Button>
              </>
            )}
          />
        </Show>
      </Section>
    </div>
  )
}
