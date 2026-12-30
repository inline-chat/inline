/**
 * New Thread, as on the Mac: an empty page with the composer at its end. Above
 * the composer is who will see the thread: a space, or only the people added.
 */

import type { ChatID, SpaceID } from "@inline/ids"
import { createModel } from "@inline/reactive/solid"
import type { ReadSignal } from "@inline/reactive"
import { Button, ChevronDownIcon, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { For, Show } from "solid-js"
import { AddPeopleBody } from "../chat-info"
import { ComposerView } from "../composer/ComposerView"
import { createComposerModel, type ComposerModel, type ComposerModelOptions } from "../composer/model"
import type { NewThread } from "./new-thread"

export type NewThreadPaneProps = {
  readonly thread: NewThread
  readonly spaceId: SpaceID | undefined
  readonly options: Pick<ComposerModelOptions, "safeUrl" | "sendKey" | "suggest">
  readonly spellcheck: boolean
  /** The messages' column, as in a chat. */
  readonly centered: ReadSignal<boolean>
  /** The pane's composer, for the shell to focus and to type into. */
  readonly register: (composer: ComposerModel) => () => void
  /** The thread is there with its message, and this page still shows. */
  readonly onMade: (chatId: ChatID) => void
  /** The middle of the empty page. */
  readonly children?: JSX.Element
}

export function NewThreadPane(props: NewThreadPaneProps) {
  const composer = createModel(() => {
    const { thread, options, register, onMade, spaceId } = props
    thread.openedFor(spaceId)
    let here = true
    const model = createComposerModel({
      ...options,
      ...thread.composerOptions((chatId) => {
        if (here) onMade(chatId)
      }),
    })
    const unregister = register(model)
    const unfollow = thread.follow(model.composer)
    return {
      model,
      dispose: () => {
        here = false
        unregister()
        model.dispose()
        unfollow()
      },
    }
  })
  const adding = () => props.thread.adding.get()
  const picked = () => props.thread.people.pickedPeople.get()
  const home = () => props.thread.where.get() === undefined
  const names = () => {
    const people = picked()
    if (people.length === 0) return "Add People"
    return people.length <= 2 ? people.map((person) => person.name).join(", ") : `${people[0]!.name} and ${people.length - 1} more`
  }
  return (
    <div {...stylex.attrs(styles.page)}>
      <div {...stylex.attrs(styles.middle)}>{props.children}</div>
      <div {...sx(styles.end, props.centered.get() && styles.centered)}>
        <Show when={home() && adding()}>
          <div {...stylex.attrs(styles.people)}>
            <AddPeopleBody model={props.thread.people} embedded />
          </div>
        </Show>
        <div {...stylex.attrs(styles.who)}>
          <span {...stylex.attrs(styles.selectFrame)}>
            <select
              aria-label="Where"
              onChange={(event) => {
                const { value } = event.currentTarget
                props.thread.choose(value === "home" ? undefined : (value as SpaceID))
              }}
              {...stylex.attrs(styles.select)}
            >
              <option value="home" selected={home()}>
                Home (only people you add)
              </option>
              {/* The chosen space is selected once its option arrives with the list. */}
              <For each={props.thread.spaces.spaces.get()}>
                {(row) => (
                  <option value={String(row.id)} selected={row.id === props.thread.where.get()}>
                    {row.name} (everyone in the space)
                  </option>
                )}
              </For>
            </select>
            <span aria-hidden="true" {...stylex.attrs(styles.selectArrow)}>
              <ChevronDownIcon size={12} />
            </span>
          </span>
          <Show when={home()}>
            <Button size="small" aria-expanded={adding() ? "true" : "false"} onClick={() => props.thread.adding.set(!props.thread.adding.peek())}>
              {names()}
            </Button>
          </Show>
        </div>
        <ComposerView model={composer.model} spellcheck={props.spellcheck} placeholder="Write a message to start a thread" />
      </div>
    </div>
  )
}

const styles = stylex.create({
  page: { display: "flex", flexDirection: "column", blockSize: "100%", minBlockSize: 0, fontFamily: font.familySystem },
  middle: { display: "flex", flexGrow: 1, alignItems: "center", justifyContent: "center", minBlockSize: 0 },
  // The composer's place in a chat (`ChatPane`), so nothing moves when the thread opens.
  end: { flexShrink: 0, minBlockSize: 0, paddingInline: "15px", paddingBlockEnd: "14px" },
  centered: { boxSizing: "border-box", inlineSize: "100%", maxInlineSize: "850px", marginInline: "auto" },
  who: { display: "flex", flexWrap: "wrap", gap: space.sm, paddingBlockEnd: space.sm },
  people: { maxInlineSize: 440, paddingBlockEnd: space.md },
  selectFrame: { position: "relative", display: "flex", minInlineSize: 0 },
  select: {
    appearance: "none",
    minInlineSize: 0,
    blockSize: size.controlSmall,
    paddingInlineStart: space.md,
    paddingInlineEnd: space.xxl,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.controlBorder,
    backgroundColor: color.textBackground,
    color: color.label,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
    textOverflow: "ellipsis",
  },
  selectArrow: {
    position: "absolute",
    insetInlineEnd: space.sm,
    insetBlock: 0,
    display: "flex",
    alignItems: "center",
    color: color.secondaryLabel,
    pointerEvents: "none",
  },
})
