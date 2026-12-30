/** Data & Storage: what is kept on this device, how much of it downloads may take, and clearing those. */

import type { Platform } from "@inline/platform"
import { attach } from "@inline/reactive/solid"
import { Button, SegmentedControl } from "@inline/ui/solid"
import { Show } from "solid-js"
import { MEDIA_LIMITS, type CachedMedia } from "../cached-media"
import { cachedMediaText, formatBytes } from "../format"
import { Note, Row, Section } from "../Rows"
import type { SettingsModel } from "../settings-model"

/** The choices, plus a limit that is not one of them. */
const limitOptions = (limit: number) =>
  MEDIA_LIMITS.some(({ value }) => value === limit)
    ? MEDIA_LIMITS
    : [...MEDIA_LIMITS, { value: limit, label: formatBytes(limit) }].sort((left, right) => left.value - right.value)

export function DataPage(props: { model: SettingsModel; platform: Platform; media: CachedMedia }) {
  const { storage } = props.platform
  const kept = () => (storage.available ? storage.persisted.get() : false)
  const measure = () => {
    if (storage.available) void storage.refreshEstimate().catch(() => undefined)
  }
  const media = () => props.media.usage.get()
  const missing = () => (props.media.unavailable.get() ? "Not available in this browser" : "")
  const total = () => {
    if (!storage.available) return "Not available in this browser"
    const estimate = storage.estimate.get()
    return estimate ? formatBytes(estimate.usage) : "Measuring…"
  }
  const clear = () => void props.media.clear().then(measure)
  // As of now, each time the page shows.
  const shown = () => {
    measure()
    if (storage.available) void storage.requestPersistence().catch(() => undefined)
    void props.media.refresh()
    return undefined
  }

  return (
    <div ref={attach(shown)} style={{ display: "contents" }}>
      <Section title="Downloads">
        <Row
          model={props.model}
          item="downloadedMedia"
          description="Photos, videos and files kept on this device. They stay in your chats and download again when you open them."
          control={(ids) => (
            <Show when={media()} fallback={<Note>{missing()}</Note>}>
              {(media) => (
                <>
                  <Note tone={props.media.state.get() === "failed" ? "warning" : "strong"} live>
                    {cachedMediaText(props.media.state.get(), media().bytes)}
                  </Note>
                  <Button aria-describedby={ids.titleId} busy={props.media.state.get() === "clearing" || media().bytes === 0} onClick={clear}>
                    Clear
                  </Button>
                </>
              )}
            </Show>
          )}
        />
        <Row
          model={props.model}
          item="maximumSize"
          description="Remove the oldest downloads above this size."
          control={() => (
            <Show when={media()} fallback={<Note>{missing()}</Note>}>
              {(media) => (
                <>
                  <Show when={props.media.state.get() === "limitFailed"}>
                    <Note tone="warning" live>
                      Couldn't change it. Try again.
                    </Note>
                  </Show>
                  <SegmentedControl
                    label="Maximum Size"
                    options={limitOptions(media().limitBytes)}
                    value={media().limitBytes}
                    onChange={(limit) => void props.media.setLimit(limit).then(measure)}
                  />
                </>
              )}
            </Show>
          )}
        />
      </Section>
      <Section title="Storage">
        <Row
          model={props.model}
          item="storageUsage"
          description="Messages, downloads and the app itself, as this browser counts them."
          control={() => (
            <Note tone="strong" live>
              {total()}
            </Note>
          )}
        />
        <Row
          model={props.model}
          item="keptOnDevice"
          description="Chats, drafts and unsent messages. Browsers make room when a device's storage runs low."
          control={(ids) => (
            <>
              <Note tone="strong" live>
                {kept() === null ? "" : kept() ? "Kept until you sign out" : "This browser may remove them"}
              </Note>
              <Show when={storage.available && storage.canPrompt.get() && storage}>
                {(storage) => (
                  // A real click or key press: Firefox asks only then.
                  <Button aria-describedby={ids.titleId} onClick={() => void storage().requestPersistence({ prompt: true }).catch(() => undefined)}>
                    Keep Them
                  </Button>
                )}
              </Show>
            </>
          )}
        />
      </Section>
    </div>
  )
}
