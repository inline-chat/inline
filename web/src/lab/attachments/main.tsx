/**
 * Attachments lab: the composer with its attachment strip and the drop
 * overlay, and a small timeline of media rows, over a scripted core
 * (`LabCore`) that plays the `media` and attachment resources. Images are
 * drawn on a canvas; nothing is fetched. The panel counts live object URLs
 * (media, attachment thumbnails and blurred previews); after "Remove all"
 * and the grace period it must read zero.
 *
 *   lab-attachments.html?appearance=dark&dir=rtl&auto=0
 *
 * Automation: `globalThis.__attachmentsLab` (state) and
 * `globalThis.__attachmentsLabControl` (controls). See
 * `web/src/features/media/README.md`.
 */

import { attach, createModel } from "@inline/reactive/solid"
import type { MediaRef, MediaResource, MessageRow, UploadProgress } from "@inline/core-protocol"
import type { Appearance } from "@inline/ui/theme"
import { startDocumentAppearance } from "@inline/ui/theme/stylex"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { For, Show } from "solid-js"
import { DropOverlay } from "../../features/composer/AttachmentStrip"
import { attachmentStripChunk } from "../../features/composer/strip-chunk"
import { pictureBlob } from "../content/pictures"
import { ComposerView } from "../../features/composer/ComposerView"
import { MessageContent } from "../../features/content/MessageContent"
import { AttachmentsLab, generatedFile, generatedImage } from "./lab"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const appearance = startDocumentAppearance()
const params = new URLSearchParams(location.search)
const startAppearance = params.get("appearance")
if (startAppearance === "light" || startAppearance === "dark" || startAppearance === "system") appearance.setAppearance(startAppearance)
document.documentElement.dir = params.get("dir") === "rtl" ? "rtl" : "ltr"

const lab = new AttachmentsLab()
if (params.get("auto") === "0") lab.core.auto.set(false)
void lab.seed()

/** A file that claims a size over the server's limit, without holding the bytes. */
const oversized = (): File => {
  const file = generatedFile("huge-video.mov", "video/quicktime", 16)
  Object.defineProperty(file, "size", { value: 600_000_000 })
  return file
}

// ---------------------------------------------------------------------------
// Automation surface

const control = {
  setAppearance: (value: Appearance) => appearance.setAppearance(value),
  setDirection: (value: "ltr" | "rtl") => {
    document.documentElement.dir = value
  },
  /** Downloads and uploads advance on timers (default) or only by these controls. */
  setAuto: (value: boolean) => lab.core.auto.set(value),
  pauseUploads: (paused: boolean) => lab.core.uploading.set(!paused),
  addImages: async (count = 1) => {
    const files = await Promise.all(Array.from({ length: count }, () => generatedImage()))
    lab.attachments.add(files)
  },
  addFile: (name = "notes.pdf", type = "application/pdf", bytes = 48_000) => lab.attachments.add([generatedFile(name, type, bytes)]),
  addOversized: () => lab.attachments.add([oversized()]),
  addEmpty: () => lab.attachments.add([new File([], "empty.txt", { type: "text/plain" })]),
  /** Drop files on the pane, as a drag from the desktop would. */
  dropImages: async (count = 1) => {
    const files = await Promise.all(Array.from({ length: count }, () => generatedImage()))
    lab.attachments.add(files)
  },
  removeAttachment: (index = 0) => {
    const item = lab.attachments.items.peek()[index]
    if (item) lab.attachments.remove(item.id)
  },
  retryAttachment: (index = 0) => {
    const item = lab.attachments.items.peek()[index]
    if (item) lab.attachments.retry(item.id)
  },
  /** Type a caption and send what the strip holds. Resolves with whether the composer cleared. */
  send: async (text = "") => {
    if (text) lab.composer.composer.insertText(text)
    return await lab.composer.composer.send()
  },
  /** A message's media: `queued`, `downloading` (with progress 0 to 1), `ready`, `failed`, `absent`. */
  setMedia: (messageId: string, state: MediaResource["state"], progress?: number) => lab.core.setMedia(messageId, state, progress),
  /** An attachment's upload (by attachment ID, or by index in the strip or among sending rows). */
  setUpload: (target: string | number, state: UploadProgress["state"], fraction?: number) => {
    const id = typeof target === "string" ? target : uploadIds()[target]
    if (id) lab.core.setUpload(id, state, fraction)
  },
  cancelSend: (rowIndex = 0) => sendingUpload(rowIndex)?.cancel(),
  resendSend: (rowIndex = 0) => sendingUpload(rowIndex)?.resend(),
  removeAll: () => lab.removeAll(),
  skipGrace: () => lab.skipGrace(),
  /** Start editing a message, so files pasted or dropped then can be checked (they join the strip, as on the Mac). */
  setEditing: (on: boolean) => {
    if (on) lab.composer.composer.startEdit({ messageId: "1" as never }, { text: "Editing a message" })
    else lab.composer.composer.cancelEdit()
  },
  /** Paste a file on the editor (what the binding does with a clipboard file). */
  pasteFile: async () => lab.composer.composer.pasteFiles([await generatedImage()]),
  /** Tiny and very wide images: both must go as files (`attachHints[].as`). */
  addOddImages: async () => {
    const tiny = await pictureBlob({ width: 40, height: 30, hue: 10, label: "" })
    const wide = await pictureBlob({ width: 2100, height: 100, hue: 90, label: "" })
    lab.attachments.add([new File([tiny], "icon.jpg", { type: tiny.type }), new File([wide], "banner.jpg", { type: wide.type })])
  },
  scrollTimeline: (to: "top" | "bottom" | number) => {
    const element = document.querySelector("[data-lab-timeline]")
    if (!element) return
    element.scrollTop = to === "top" ? 0 : to === "bottom" ? element.scrollHeight : to
  },
}

/** Attachments with an upload: the strip's, then sends still in flight. */
const uploadIds = (): string[] => [...lab.core.attachments.keys()]

const sendingRows = (): MessageRow[] => lab.core.rows.peek().filter((row) => row.upload !== undefined)

const sendingUpload = (index: number) => {
  const row = sendingRows()[index]
  if (!row?.upload) return undefined
  return lab.sources.upload({
    chatId: row.chatId,
    messageId: row.messageId,
    attachmentId: row.upload.attachmentId,
    clientKey: row.clientKey,
    state: row.state,
  })
}

const refText = (ref: MediaRef) => (ref.kind === "attachment" ? `attachment ${ref.attachmentId.slice(0, 6)}` : `message ${ref.messageId}`)

Object.assign(globalThis, {
  __attachmentsLab: {
    get urls() {
      return {
        live: lab.liveUrls(),
        media: lab.urls.live(),
        previews: lab.previewUrls.live(),
        created: lab.urls.created() + lab.previewUrls.created(),
        revoked: lab.urls.revoked() + lab.previewUrls.revoked(),
      }
    },
    get sources() {
      return lab.sources.stats()
    },
    get rows() {
      return lab.core.rows.peek().map((row) => ({
        id: row.id,
        messageId: row.messageId,
        state: row.state,
        media: row.media?.kind,
        uploading: row.upload !== undefined,
      }))
    },
    get attachments() {
      return lab.attachments.items.peek().map((item) => ({
        id: item.id,
        fileName: item.fileName,
        kind: item.kind,
        status: item.status.peek(),
      }))
    },
    get notice() {
      return lab.attachments.notice.peek()
    },
    get composerError() {
      return lab.composer.errorText.peek()
    },
    get hints() {
      return lab.core.hints.peek().map(refText)
    },
    get subscriptions() {
      return [...lab.core.subs.entries()].map(([sub, { ref, priority }]) => ({ sub, ref: refText(ref), priority }))
    },
    get heightChanges() {
      return lab.heightChanges.peek()
    },
    /** What the composer's probe added to each attachFile: size, length, preview bytes, `as: "document"` (the Mac's small or wide rule). */
    get attachHints() {
      return lab.core.attachHints.peek()
    },
    /** The upload activity the chat pane would report (`ComposerAttachments.activity`). */
    get activity() {
      return lab.attachments.activity?.peek() ?? null
    },
    /** The strip's view chunk is loaded (it loads on the first file). */
    get stripLoaded() {
      return attachmentStripChunk.value.peek() !== undefined
    },
    get editing() {
      return lab.composer.composer.editing.peek() !== null
    },
    /** Each own photo row's image URL now: it must stay the local one until the server copy is ready. */
    get ownPhotoUrls() {
      return lab.core.rows
        .peek()
        .filter((row) => row.out && row.media?.kind === "photo")
        .map((row) => {
          const media = row.media
          if (media?.kind !== "photo") return null
          const state = lab.sources
            .photo(media.photo, { width: 320, height: 240 }, { chatId: row.chatId, messageId: row.messageId, attachmentId: row.upload?.attachmentId, clientKey: row.clientKey, state: row.state })
            .state.peek()
          return { id: row.id, sending: row.upload !== undefined, url: state.status === "ready" ? state.url : state.status }
        })
    },
    get log() {
      return lab.core.log.peek()
    },
  },
  __attachmentsLabControl: control,
})

// ---------------------------------------------------------------------------
// Views

function Lab() {
  return (
    <div {...stylex.attrs(styles.page)}>
      <Panel />
      <div ref={attach(lab.drop)} {...stylex.attrs(styles.pane)}>
        <Timeline />
        <div {...stylex.attrs(styles.composer)}>
          <ComposerView model={lab.composer} attachments={lab.attachments} placeholder="Message" />
        </div>
        <DropOverlay target={lab.drop} />
      </div>
      <Log />
    </div>
  )
}

function Timeline() {
  return (
    <div ref={attach(lab.visibility)} data-lab-timeline="" {...stylex.attrs(styles.timeline)}>
      {/* Rows are replaced on every change and keep their ID: one row per ID. */}
      <For each={lab.core.rows.get()} keyed={(row) => row.id}>
        {(row) => <TimelineRow row={row()} />}
      </For>
    </div>
  )
}

function TimelineRow(props: { row: MessageRow }) {
  // The list is keyed by row ID, so the ID is fixed for this component's life.
  const measure = createModel(() => lab.measureRow(props.row.id))
  return (
    <div ref={attach(measure)} data-row={props.row.id} {...stylex.attrs(styles.row, props.row.out && styles.rowOut)}>
      <div {...stylex.attrs(styles.bubble, props.row.out ? styles.bubbleOut : styles.bubbleIn)}>
        <MessageContent message={props.row} env={lab.env} />
        <Show when={props.row.text}>
          <div dir="auto" {...stylex.attrs(styles.text)}>
            {props.row.text}
          </div>
        </Show>
        <div {...stylex.attrs(styles.meta)}>
          {props.row.messageId ? `#${props.row.messageId}` : "local"} · {props.row.state}
        </div>
      </div>
      <Show when={!props.row.out && props.row.messageId}>{(messageId) => <MediaButtons messageId={messageId()} />}</Show>
    </div>
  )
}

function MediaButtons(props: { messageId: string }) {
  return (
    <div {...stylex.attrs(styles.buttons)}>
      <LabButton label="Queued" onClick={() => void control.setMedia(props.messageId, "queued")} />
      <LabButton label="30%" onClick={() => void control.setMedia(props.messageId, "downloading", 0.3)} />
      <LabButton label="70%" onClick={() => void control.setMedia(props.messageId, "downloading", 0.7)} />
      <LabButton label="Ready" onClick={() => void control.setMedia(props.messageId, "ready")} />
      <LabButton label="Failed" onClick={() => void control.setMedia(props.messageId, "failed")} />
      <LabButton label="Absent" onClick={() => void control.setMedia(props.messageId, "absent")} />
    </div>
  )
}

function LabButton(props: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={() => props.onClick()} {...stylex.attrs(styles.button)}>
      {props.label}
    </button>
  )
}

function Panel() {
  // The source and URL counts are not signals: they are read again on each tick and row change.
  const stats = () => {
    lab.tick.get()
    lab.core.rows.get()
    return lab.sources.stats()
  }
  const live = () => {
    lab.tick.get()
    lab.core.rows.get()
    return lab.liveUrls()
  }
  const urls = () => {
    lab.tick.get()
    lab.core.rows.get()
    return { media: lab.urls.live(), previews: lab.previewUrls.live() }
  }
  const auto = () => lab.core.auto.get()
  const uploading = () => lab.core.uploading.get()
  const changes = () => lab.heightChanges.get()
  return (
    <div {...stylex.attrs(styles.panel)}>
      <strong {...stylex.attrs(styles.title)}>Attachments lab</strong>
      <span data-lab-live-urls={live()} {...sx(styles.counter, live() === 0 && styles.counterZero)}>
        Live object URLs: {live()} (media and thumbnails {urls().media}, previews {urls().previews})
      </span>
      <span {...stylex.attrs(styles.stat)}>
        Entries {stats().entries} · held {stats().held} · subscribed {stats().subscribed} · idle {stats().idle} · nearby hints{" "}
        {lab.core.hints.get().length}
      </span>
      <span {...sx(styles.stat, changes().length > 0 && styles.bad)}>Row height changes: {changes().length}</span>
      <div {...stylex.attrs(styles.buttons)}>
        <LabButton label={auto() ? "Auto: on" : "Auto: off"} onClick={() => control.setAuto(!auto())} />
        <LabButton label={uploading() ? "Pause uploads" : "Resume uploads"} onClick={() => control.pauseUploads(uploading())} />
        <LabButton label="Add image" onClick={() => void control.addImages(1)} />
        <LabButton label="Add 3 images" onClick={() => void control.addImages(3)} />
        <LabButton label="Add PDF" onClick={() => control.addFile()} />
        <LabButton label="Add 600 MB file" onClick={() => control.addOversized()} />
        <LabButton label="Add empty file" onClick={() => control.addEmpty()} />
        <LabButton label="Upload 50%" onClick={() => control.setUpload(0, "uploading", 0.5)} />
        <LabButton label="Upload done" onClick={() => control.setUpload(0, "complete")} />
        <LabButton label="Upload fails" onClick={() => control.setUpload(0, "failed")} />
        <LabButton label="Cancel send" onClick={() => control.cancelSend(0)} />
        <LabButton label="Resend" onClick={() => control.resendSend(0)} />
        <LabButton label="Remove all" onClick={() => control.removeAll()} />
        <LabButton label="Skip grace" onClick={() => control.skipGrace()} />
      </div>
    </div>
  )
}

function Log() {
  return (
    <ol aria-label="Core log" {...stylex.attrs(styles.log)}>
      {/* Entries are appended objects: each keeps its item. */}
      <For each={lab.core.log.get().slice(-24)}>
        {(entry) => (
          <li>
            {entry.at} {entry.text}
          </li>
        )}
      </For>
    </ol>
  )
}

const styles = stylex.create({
  page: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: space.md,
    maxInlineSize: "760px",
    marginInline: "auto",
    padding: space.lg,
    minBlockSize: "100vh",
    boxSizing: "border-box",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
  },
  panel: { display: "flex", flexDirection: "column", gap: space.xs },
  title: { fontSize: font.sizeTitle3 },
  counter: { fontVariantNumeric: "tabular-nums", fontWeight: font.weightSemibold },
  counterZero: { color: color.green },
  stat: { fontSize: font.sizeCallout, color: color.secondaryLabel, fontVariantNumeric: "tabular-nums" },
  bad: { color: color.red },
  buttons: { display: "flex", flexWrap: "wrap", gap: space.xs },
  button: {
    paddingBlock: "2px",
    paddingInline: space.sm,
    fontSize: font.sizeCallout,
    borderRadius: radius.control,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.controlBorder,
    backgroundColor: color.control,
    color: color.controlText,
    cursor: "pointer",
  },
  pane: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    gap: space.sm,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.content,
    padding: space.sm,
  },
  timeline: {
    blockSize: "460px",
    overflowY: "auto",
    overflowAnchor: "none",
    display: "flex",
    flexDirection: "column",
    gap: space.md,
    paddingInline: space.sm,
  },
  row: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.xxs },
  rowOut: { alignItems: "flex-end" },
  bubble: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    maxInlineSize: "380px",
    padding: space.xs,
    borderRadius: radius.bubble,
  },
  bubbleIn: { backgroundColor: color.secondaryBubble, color: color.secondaryBubbleText },
  bubbleOut: { backgroundColor: color.bubble, color: color.onAccent },
  text: { paddingInline: space.xs },
  meta: { paddingInline: space.xs, fontSize: font.sizeFootnote, opacity: 0.7 },
  composer: { flexShrink: 0 },
  log: {
    margin: 0,
    paddingInlineStart: space.lg,
    fontFamily: font.familyMono,
    fontSize: font.sizeFootnote,
    color: color.secondaryLabel,
  },
})

const root = document.getElementById("root")
if (root) render(() => <Lab />, root)
