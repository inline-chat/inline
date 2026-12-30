/**
 * New Thread, as on the Mac: an empty page with the composer where a chat has
 * it, so nothing moves when the thread opens. Above the composer is who will
 * see the thread: its place, whether a space's is private, and the people in
 * a private one.
 */

import type { ChatID, SpaceID } from "@inline/ids"
import { attach, createModel } from "@inline/reactive/solid"
import type { ReadSignal } from "@inline/reactive"
import { ContextMenuController, PopoverController } from "@inline/ui"
import { keepFocus, MenuContent, PopoverContent, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { covered } from "@inline/ui/tokens/viewport.stylex"
import type { AccountSession } from "@inline/view/features"
import { isComposingEvent } from "@inline/view"
import type { JSX } from "@solidjs/web"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { FOCUS_REGION_ATTRIBUTE } from "../../app/focus"
import { spaceTitle } from "../../app/SpacePicture"
import { AddPeopleBody } from "../chat-info/AddPeople"
import { peopleList } from "../chat/mention-models"
import { ThreadLinks } from "../chat/thread-links"
import { newVoiceMessage } from "../chat/voice-message"
import { DropOverlay } from "../composer/AttachButton"
import type { ComposerAttachments } from "../composer/attachments"
import { ComposerView } from "../composer/ComposerView"
import { DropTarget } from "../composer/drop-target"
import { createComposerModel, type ComposerModel, type ComposerModelOptions } from "../composer/model"
import { composerSize } from "../composer/composer.stylex"
import type { EmojiServices, EmojiSuggest } from "../emoji"
import { ComposerEmojiPicker } from "../emoji/composer-picker"
import { ComposerEmojiButton } from "../emoji/ComposerEmojiButton"
import type { NewThread } from "./new-thread"

export type NewThreadPaneProps = {
  readonly session: AccountSession
  readonly thread: NewThread
  readonly spaceId: SpaceID | undefined
  readonly options: Pick<ComposerModelOptions, "safeUrl" | "sendKey">
  readonly emoji: Pick<EmojiSuggest, "suggest"> & { readonly services: EmojiServices }
  /** Its files, waiting with the session's. */
  readonly attachments: ComposerAttachments
  readonly spellcheck: boolean
  /** The messages' column, as in a chat. */
  readonly centered: ReadSignal<boolean>
  /** The microphone is about to listen: what plays should stop. */
  readonly onRecord: () => void
  /** The pane's composer, for the shell to focus and to type into. */
  readonly register: (composer: ComposerModel) => () => void
  /** The thread is there with its message, and this page still shows. */
  readonly onMade: (chatId: ChatID) => void
  /** The middle of the empty page. */
  readonly children?: JSX.Element
}

export function NewThreadPane(props: NewThreadPaneProps) {
  const composer = createModel(() => {
    const { session, thread, options, emoji, register, onMade, spaceId, onRecord } = props
    thread.openedFor(spaceId)
    let here = true
    const made = (chatId: ChatID) => {
      if (here) onMade(chatId)
    }
    const threadLinks = new ThreadLinks({ client: session.client })
    const voice = newVoiceMessage({
      client: session.client,
      userId: session.userId,
      chatId: thread.voiceChat(made),
      refusal: () => thread.voiceRefusal(),
      silent: () => thread.silent.peek(),
      onStart: onRecord,
    })
    const model = createComposerModel({
      ...options,
      ...thread.composerOptions(made),
      ...(voice ? { voice } : {}),
      // One `suggest` for every list: `@` people, `:` emoji and `[[` threads.
      suggest: (trigger) => {
        switch (trigger.kind) {
          case "mention":
            return thread.suggest(trigger)
          case "emoji":
            return emoji.suggest(trigger)
          case "command":
            // A bot's: there is none here yet.
            return []
          default:
            return threadLinks.suggest(trigger)
        }
      },
    })
    const unregister = register(model)
    const unfollow = thread.follow(model.composer)
    return {
      model,
      dispose: () => {
        here = false
        unregister()
        voice?.dispose()
        model.dispose()
        unfollow()
        threadLinks.dispose()
      },
    }
  })
  const emojiPicker = createModel(
    () =>
      new ComposerEmojiPicker({
        services: props.emoji.services,
        onInsert: (value) => {
          composer.model.composer.insertText(value)
          composer.model.focus()
        },
      }),
  )
  const drop = createModel(() => new DropTarget({ onFiles: (files) => props.attachments.add(files) }))
  return (
    <div ref={attach(drop)} {...stylex.attrs(styles.page)}>
      <div {...stylex.attrs(styles.middle)}>{props.children}</div>
      <div {...{ [FOCUS_REGION_ATTRIBUTE]: "composer" }} {...sx(styles.end, props.centered.get() && styles.centered)}>
        <Audience thread={props.thread} focusComposer={() => composer.model.focus()} />
        <ComposerView
          model={composer.model}
          spellcheck={props.spellcheck}
          placeholder="Write a message to start a thread"
          attachments={props.attachments}
          trailing={<ComposerEmojiButton controller={emojiPicker} style={styles.emojiButton} />}
        />
      </div>
      <DropOverlay target={drop} />
    </div>
  )
}

/** Who will see the thread. Quiet, as on the Mac: words that a press changes. */
function Audience(props: { thread: NewThread; focusComposer: () => void }) {
  const model = createModel(() => {
    const { thread } = props
    const place = new ContextMenuController({
      label: "Where",
      items: () => [
        { type: "radio", id: "home", label: "Home", checked: thread.where.get() === undefined, onSelect: () => thread.choose(undefined) },
        ...(thread.spaces.spaces.get().length > 0 ? [{ type: "separator" as const, id: "spaces" }] : []),
        ...thread.spaces.spaces.get().map((row) => ({
          type: "radio" as const,
          id: row.id,
          label: spaceTitle(row.name),
          checked: thread.where.get() === row.id,
          onSelect: () => thread.choose(row.id),
        })),
      ],
    })
    const people = new PopoverController({
      placement: "top-start",
      offset: 6,
      label: "Add people",
      onOpenChange: (open) => {
        if (open) thread.people.open()
        // Who was picked stays; the search starts over.
        else thread.people.setQuery("")
      },
    })
    return {
      place,
      people,
      dispose: () => {
        place.dispose()
        people.dispose()
      },
    }
  })
  const spaceName = () => {
    const name = props.thread.spaceName.get()
    return name === undefined ? "Space" : spaceTitle(name)
  }
  const home = () => props.thread.where.get() === undefined
  const isPublic = () => props.thread.isPublic.get()
  const names = () => props.thread.names.get()
  const access = () => {
    if (isPublic()) return `Members of ${spaceName()} can access this thread.`
    if (names().length === 0) return "Only you can access this thread. Mention people or groups to add them."
    return `${peopleList(["You", ...names()])} can access this thread. Mention more people or groups to add them.`
  }
  return (
    <div {...stylex.attrs(styles.who)}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-label={`Where: ${home() ? "Home" : spaceName()}`}
        title="Where the thread goes"
        onMouseDown={keepFocus}
        onClick={(event) => model.place.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
        {...stylex.attrs(styles.pill)}
      >
        <span dir="auto" {...stylex.attrs(styles.pillText)}>
          {home() ? "Home" : spaceName()}
        </span>
      </button>
      <MenuContent menu={model.place.menu} />
      <Show when={!home()}>
        <button
          type="button"
          aria-pressed={isPublic() ? "true" : "false"}
          aria-label="Public"
          title={access()}
          onMouseDown={keepFocus}
          onClick={() => props.thread.setPublic(!props.thread.isPublic.peek())}
          {...stylex.attrs(styles.pill)}
        >
          {isPublic() ? "Public" : "Private"}
        </button>
      </Show>
      <Show when={!isPublic()}>
        <button ref={attach(model.people.trigger)} type="button" title={access()} {...stylex.attrs(styles.pill, styles.people)}>
          <span dir="auto" {...stylex.attrs(styles.pillText)}>
            {names().length === 0 ? "Add People" : peopleList(names())}
          </span>
        </button>
      </Show>
      <PopoverContent controller={model.people} style={styles.popover}>
        <Show when={model.people.isOpen.get()}>
          <div
            onKeyDown={(event) => {
              // The search takes Enter while something is typed in it; with nothing left to pick, back to the message.
              if (event.key !== "Enter" || event.defaultPrevented || isComposingEvent(event) || !(event.target instanceof HTMLInputElement)) return
              event.preventDefault()
              model.people.close()
              props.focusComposer()
            }}
          >
            <AddPeopleBody model={props.thread.people} embedded />
          </div>
        </Show>
      </PopoverContent>
    </div>
  )
}

const TOUCH = "@media (pointer: coarse)"

const styles = stylex.create({
  // A containing block for what is dragged over it.
  page: { position: "relative", display: "flex", flexDirection: "column", flexGrow: 1, minBlockSize: 0, fontFamily: font.familySystem },
  middle: { display: "flex", flexGrow: 1, alignItems: "center", justifyContent: "center", minBlockSize: 0, overflowY: "auto" },
  // The composer's place in a chat (`ChatPane`), so nothing moves when the thread opens.
  end: { flexShrink: 0, minBlockSize: 0, paddingInline: "15px", paddingBlockEnd: `max(14px, ${covered.bottom})` },
  centered: { boxSizing: "border-box", inlineSize: "100%", maxInlineSize: "850px", marginInline: "auto" },
  // Its words begin where the message's do: after the attach button and its gap.
  who: { display: "flex", gap: space.xs, minInlineSize: 0, paddingInlineStart: "calc(34px + min(14px, 3%) + 5px)", paddingBlockEnd: "6px" },
  pill: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    minInlineSize: 0,
    maxInlineSize: "180px",
    blockSize: { default: "24px", [TOUCH]: "36px" },
    paddingBlock: 0,
    paddingInline: space.md,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed, ":is([aria-expanded=true])": color.controlHover },
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
    fontWeight: font.weightMedium,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
    outline: { default: "none", ":focus-visible": `2px solid ${color.focusRing}` },
    outlineOffset: "-2px",
  },
  people: { flexShrink: 1, maxInlineSize: "260px" },
  pillText: { overflow: "hidden", textOverflow: "ellipsis" },
  popover: { boxSizing: "border-box", inlineSize: "300px", maxInlineSize: "calc(100vw - 24px)", padding: space.md },
  emojiButton: {
    position: "relative",
    "::before": { content: "''", position: "absolute", inset: composerSize.sendReach },
    flexShrink: 0,
    inlineSize: "28px",
    blockSize: "28px",
    borderRadius: radius.pill,
    color: color.secondaryLabel,
  },
})
