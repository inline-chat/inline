/**
 * Composer lab: `ComposerView` over a real composer model whose `send` and
 * `saveDraft` are fakes (lab.ts). The strip chooses the send outcome, the
 * mention source, reply and edit state, the send key, appearance, direction
 * and width; the panel prints the document, the last send request and the
 * saved draft, which are also on `globalThis.__composerLab` as plain data
 * (`globalThis.__composerLabControls` drives the strip from automation:
 * also `payloadForSelection`, `pasteInternal(raw, text)` (cross-tab rich
 * paste: copy a payload in one tab, paste it in another), `forgedPayload`,
 * `pasteHtml`, `selectAll`).
 *
 * Query parameters set the starting state for screenshots:
 *   lab-composer.html?theme=dark&dir=rtl&width=narrow&sendKey=modEnter
 */

import { attach } from "@inline/reactive/solid"
import type { SendKey } from "@inline/composer"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { render } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { sx } from "@inline/ui/solid"
import { createMemo, For } from "solid-js"
import { ComposerView } from "../../features/composer"
import {
  applyDir,
  applyTheme,
  ComposerLab,
  SEND_MODE_LABELS,
  type LabDir,
  type LabTheme,
  type LabWidth,
  type MentionSource,
  type SendMode,
} from "./lab"

if (import.meta.env.DEV) {
  void import("virtual:stylex:runtime")
}

const lab = new ComposerLab()
lab.expose()
lab.installTypeAnywhere(document)

const params = new URLSearchParams(location.search)
const initialTheme: LabTheme = params.get("theme") === "dark" ? "dark" : params.get("theme") === "light" ? "light" : "system"
const initialDir: LabDir = params.get("dir") === "rtl" ? "rtl" : "ltr"
lab.theme.set(initialTheme)
lab.dir.set(initialDir)
lab.width.set(params.get("width") === "narrow" ? "narrow" : "wide")
lab.sendKey.set(params.get("sendKey") === "modEnter" ? "modEnter" : "enter")
applyTheme(initialTheme)
applyDir(initialDir)

function Lab() {
  return (
    <div {...stylex.attrs(styles.page)}>
      <ControlStrip />
      <main {...stylex.attrs(styles.main)}>
        <section aria-label="Chat" {...sx(styles.stage, lab.width.get() === "narrow" && styles.stageNarrow)}>
          <div ref={attach(lab.messageList)} tabindex={-1} aria-label="Messages (stand-in)" {...stylex.attrs(styles.messages)}>
            <p {...stylex.attrs(styles.message)}>Ada Lovelace: The engine might compose elaborate pieces of music.</p>
            <p {...stylex.attrs(styles.message)}>You: Shipping the composer lab today</p>
            <p dir="auto" {...stylex.attrs(styles.message)}>مریم میرزاخانی: سلام، فردا جلسه داریم؟</p>
            <p {...stylex.attrs(styles.note)}>
              Focus lands here on Escape in an empty composer. Type anywhere outside a field to focus the composer.
            </p>
          </div>
          <div {...stylex.attrs(styles.composerSlot)}>
            <ComposerView model={lab.model} placeholder={lab.placeholder.get()} spellcheck={lab.spellcheck.get()} />
          </div>
        </section>
        <StatePanel />
      </main>
    </div>
  )
}

function ControlStrip() {
  const held = () => lab.held.get() !== null
  return (
    <header {...stylex.attrs(styles.strip)}>
      <h1 {...stylex.attrs(styles.title)}>Composer lab</h1>
      <Segmented<LabTheme>
        label="Appearance"
        value={lab.theme.get()}
        options={["system", "light", "dark"]}
        onChange={(next) => {
          applyTheme(next)
          lab.theme.set(next)
        }}
      />
      <Segmented<LabDir>
        label="Direction"
        value={lab.dir.get()}
        options={["ltr", "rtl"]}
        onChange={(next) => {
          applyDir(next)
          lab.dir.set(next)
        }}
      />
      <Segmented<LabWidth> label="Width" value={lab.width.get()} options={["wide", "narrow"]} onChange={(next) => lab.width.set(next)} />
      <Segmented<SendKey>
        label="Send key"
        value={lab.sendKey.get()}
        options={["enter", "modEnter"]}
        onChange={(next) => lab.sendKey.set(next)}
      />
      <Segmented<SendMode>
        label="Send outcome"
        value={lab.sendMode.get()}
        options={["accept", "reject-storage", "uncertain", "hold"]}
        labels={SEND_MODE_LABELS}
        onChange={(next) => lab.sendMode.set(next)}
      />
      <label {...stylex.attrs(styles.field)}>
        Delay (ms)
        <input
          type="number"
          min={0}
          step={100}
          value={lab.delayMs.get()}
          onInput={(event) => lab.delayMs.set(Math.max(0, Number(event.currentTarget.value) || 0))}
          {...stylex.attrs(styles.number)}
        />
      </label>
      <button type="button" disabled={!held()} onClick={() => lab.settleHeld({ status: "accepted" })}>
        Accept held send
      </button>
      <button type="button" disabled={!held()} onClick={() => lab.settleHeld({ status: "rejected", reason: "storageFull" })}>
        Reject held send
      </button>
      <Segmented<MentionSource>
        label="Mentions"
        value={lab.mentionSource.get()}
        options={["instant", "delayed", "none"]}
        onChange={(next) => lab.mentionSource.set(next)}
      />
      <Check label="Emoji and commands" checked={lab.otherSources.get()} onChange={(next) => lab.otherSources.set(next)} />
      <Check label="Replying" checked={lab.model.composer.reply.get() !== null} onChange={(next) => lab.setReply(next)} />
      <Check label="Editing" checked={lab.model.composer.editing.get() !== null} onChange={(next) => lab.setEditing(next)} />
      <Check label="Spell check" checked={lab.spellcheck.get()} onChange={(next) => lab.spellcheck.set(next)} />
      <label {...stylex.attrs(styles.field)}>
        Placeholder
        <input
          value={lab.placeholder.get()}
          onInput={(event) => lab.placeholder.set(event.currentTarget.value)}
          {...stylex.attrs(styles.text)}
        />
      </label>
      <button type="button" onClick={() => lab.loadSampleDraft()}>
        Restore sample draft
      </button>
      <button type="button" onClick={() => lab.model.focus()}>
        Focus composer
      </button>
      <button type="button" onClick={() => lab.pasteInternal(lab.forgedPayload(), "@Ada Lovelace")}>
        Paste forged mention
      </button>
      <button type="button" onClick={() => lab.pasteHtml()}>
        Paste HTML (late if not loaded)
      </button>
    </header>
  )
}

function StatePanel() {
  const parts = createMemo(() => {
    const { doc, lastSend, savedDraft, events, ...state } = lab.snapshot.get()
    return { doc, lastSend, savedDraft, events, state }
  })
  return (
    <aside aria-label="Composer state" {...stylex.attrs(styles.panel)}>
      <h2 {...stylex.attrs(styles.panelTitle)}>Document</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(parts().doc, null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>State</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(parts().state, null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Last send request</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(parts().lastSend, null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Saved draft</h2>
      <pre {...stylex.attrs(styles.pre)}>{JSON.stringify(parts().savedDraft, null, 2)}</pre>
      <h2 {...stylex.attrs(styles.panelTitle)}>Events</h2>
      <pre {...stylex.attrs(styles.pre)}>{parts().events.join("\n")}</pre>
    </aside>
  )
}

/** The lab's own switchers: plain radios and checkboxes, so the lab does not depend on the kit it shows. */
function Segmented<T extends string>(props: {
  label: string
  value: T
  options: readonly T[]
  labels?: Partial<Record<T, string>>
  onChange: (value: T) => void
}) {
  return (
    <fieldset {...stylex.attrs(styles.segmented)}>
      <legend {...stylex.attrs(styles.legend)}>{props.label}</legend>
      <For each={props.options}>
        {(option) => (
          <label {...stylex.attrs(styles.segment)}>
            <input type="radio" name={props.label} value={option} checked={props.value === option} onChange={() => props.onChange(option)} />
            {props.labels?.[option] ?? option}
          </label>
        )}
      </For>
    </fieldset>
  )
}

function Check(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label {...stylex.attrs(styles.segment)}>
      <input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.currentTarget.checked)} />
      {props.label}
    </label>
  )
}

const styles = stylex.create({
  page: {
    position: "fixed",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    backgroundColor: color.windowBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    lineHeight: font.lineHeightBody,
  },
  strip: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xl,
    backgroundColor: color.sidebarBackground,
    borderBlockEndWidth: "1px",
    borderBlockEndStyle: "solid",
    borderBlockEndColor: color.separator,
  },
  title: { margin: 0, fontSize: font.sizeTitle3, fontWeight: font.weightSemibold },
  main: {
    flexGrow: 1,
    minBlockSize: 0,
    display: "flex",
    gap: space.xl,
    padding: space.xl,
  },
  stage: {
    flexGrow: 1,
    minInlineSize: 0,
    display: "flex",
    flexDirection: "column",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.content,
    overflow: "hidden",
  },
  stageNarrow: { flexGrow: 0, inlineSize: "360px" },
  messages: {
    flexGrow: 1,
    minBlockSize: 0,
    overflowY: "auto",
    padding: space.xl,
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  message: { margin: 0, marginBlockEnd: space.md },
  note: { margin: 0, marginBlockStart: space.xl, color: color.secondaryLabel, fontSize: font.sizeCallout },
  composerSlot: { paddingInline: space.lg, paddingBlockEnd: space.lg },
  panel: {
    flexBasis: "380px",
    flexShrink: 0,
    overflowY: "auto",
    padding: space.md,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.content,
  },
  panelTitle: { margin: 0, marginBlock: space.sm, fontSize: font.sizeCallout, fontWeight: font.weightSemibold },
  pre: {
    margin: 0,
    padding: space.sm,
    fontFamily: font.familyMono,
    fontSize: font.sizeSubheadline,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    backgroundColor: color.textBackground,
    borderRadius: radius.control,
  },
  segmented: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.sm,
    margin: 0,
    paddingBlock: space.xxs,
    paddingInline: space.md,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.separator,
    borderRadius: radius.control,
  },
  legend: { float: "inline-start", marginInlineEnd: space.sm, color: color.secondaryLabel },
  segment: { display: "inline-flex", alignItems: "center", gap: space.xxs },
  field: { display: "inline-flex", alignItems: "center", gap: space.sm, color: color.secondaryLabel },
  number: { inlineSize: "72px" },
  text: { inlineSize: "140px" },
})

const root = document.getElementById("root")
if (root) render(() => <Lab />, root)
