/**
 * The layers message actions open, rendered once in the shell: the reaction
 * picker (a popover anchored at the Add Reaction button or the row), the
 * confirmation alert (a delete, a bot button with a confirm step), whose
 * words come from what it asks, and the Forward picker. All are the kit's
 * top-layer primitives, driven by `MessageLayers`.
 */

import type { ReadSignal } from "@inline/reactive"
import { createModel } from "@inline/reactive/solid"
import { Avatar, Button, Dialog, PopoverContent, sx, TextField, ThreadAvatar } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import type { MessageTarget } from "@inline/view/features"
import type { ChatCandidate } from "@inline/view/quick-search"
import { createUniqueId, For, Show } from "solid-js"
import type { EmojiServices } from "../emoji"
import { ReactionPickerController } from "../emoji/reaction-picker"
import { reactionPickerPopoverStyle, ReactionPickerView } from "../emoji/ReactionPicker"
import { ForwardList, forwardTitle } from "./forward-list"
import { deleteConfirmText, reactionTarget, type MessageLayers } from "./message-layers"

export function MessageActionLayers(props: {
  layers: MessageLayers
  emoji: EmojiServices
  /** Chats to forward to, in sidebar order (Quick Search's local list once it is loaded). */
  chats?: ReadSignal<readonly ChatCandidate[] | undefined>
}) {
  return (
    <>
      <ReactionPicker layers={props.layers} emoji={props.emoji} />
      <Confirmation layers={props.layers} />
      <ForwardPicker layers={props.layers} chats={props.chats} />
    </>
  )
}

const noChats = { get: () => undefined, peek: () => undefined }

/** Forward: a filter and the chats in sidebar order. Return forwards to the chat drawn as chosen, a click to the one clicked. */
function ForwardPicker(props: {
  layers: MessageLayers
  chats?: ReadSignal<readonly ChatCandidate[] | undefined> | undefined
}) {
  // `chats` and `layers` are the session's, fixed for the shell.
  const list = createModel(() => new ForwardList(props.chats ?? noChats, props.layers.forwardTargets))
  const listId = createUniqueId()
  const pick = (chat: ChatCandidate) => props.layers.forwardTo(chat.chatId, chat.title)
  const description = () => {
    const targets = props.layers.forwardTargets.get()
    if (!targets) return undefined
    return targets.length > 1 ? `Choose a chat to forward ${targets.length} messages to.` : "Choose a chat to forward the message to."
  }
  const chosenId = () => list.chosen.get()?.chatId
  return (
    <Dialog controller={props.layers.forward} title="Forward" description={description()}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const chosen = list.chosen.peek()
          if (chosen) pick(chosen)
        }}
      >
        <TextField
          data-forward-search=""
          label="Search chats"
          hideLabel
          placeholder="Search chats"
          value={list.query.get()}
          autocomplete="off"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={chosenId() === undefined ? undefined : `${listId}-${chosenId()}`}
          onInput={(event) => list.setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
            event.preventDefault()
            list.move(event.key === "ArrowDown" ? 1 : -1)
            event.currentTarget.ownerDocument.getElementById(`${listId}-${list.chosen.peek()?.chatId}`)?.scrollIntoView({ block: "nearest" })
          }}
        />
      </form>
      <div role="listbox" id={listId} aria-label="Chats" {...stylex.attrs(styles.chatList)}>
        <For each={list.shown.get()}>
          {(chat) => (
            <div
              role="option"
              id={`${listId}-${chat.chatId}`}
              aria-selected={chosenId() === chat.chatId ? "true" : "false"}
              // Focus stays in the field, so Return and the arrows go on working.
              onMouseDown={(event) => event.preventDefault()}
              onPointerMove={() => list.choose(chat.chatId)}
              onClick={() => pick(chat)}
              {...sx(styles.chatRow, chosenId() === chat.chatId && styles.chatChosen)}
            >
              <Show when={chat.avatar} fallback={<ThreadAvatar size={20} emoji={chat.emoji} reply={chat.reply} bare />}>
                {(person) => <Avatar name={chat.title} seed={person().seed} src={person().photoUrl} transparent={person().photoTransparent} size="small" />}
              </Show>
              <span dir="auto" {...stylex.attrs(styles.chatTitle)}>
                {forwardTitle(chat)}
              </span>
            </div>
          )}
        </For>
        <Show when={list.shown.get().length === 0}>
          <p {...stylex.attrs(styles.detail)}>{props.layers.forwardTargets.get() && (props.chats ?? noChats).get()?.length ? "No chats match." : "Loading chats…"}</p>
        </Show>
      </div>
    </Dialog>
  )
}

/**
 * The emoji feature's reaction picker (the Mac's quick row from the message's
 * own emoji, learned picks and the default set, expanding to the full picker
 * in the same popover).
 */
function ReactionPicker(props: { layers: MessageLayers; emoji: EmojiServices }) {
  // `layers` and `emoji` are the session's, fixed for the shell.
  const picker = createModel(
    () =>
      new ReactionPickerController({
        services: props.emoji,
        popover: props.layers.picker,
        target: props.layers.pickerTarget,
        describe: (value) => ({ ...reactionTarget(value as MessageTarget), full: props.layers.pickerFull }),
        // Toggles; runs while the popover is still open, so `choose` still sees its target.
        onChoose: (emoji) => props.layers.choose(emoji),
      }),
  )
  return (
    <PopoverContent controller={props.layers.picker} style={reactionPickerPopoverStyle}>
      <ReactionPickerView controller={picker} />
    </PopoverContent>
  )
}

function Confirmation(props: { layers: MessageLayers }) {
  const pending = () => props.layers.pendingConfirm.get()
  return (
    <Dialog
      controller={props.layers.confirm}
      title={pending()?.title ?? deleteConfirmText.title}
      description={pending()?.description || undefined}
      closeButton={false}
      footer={
        <>
          <Button variant="secondary" onClick={() => props.layers.cancelPending()}>
            Cancel
          </Button>
          <Button variant={pending()?.destructive === false ? "primary" : "destructive"} onClick={() => props.layers.confirmPending()}>
            {pending()?.confirmLabel ?? deleteConfirmText.confirmLabel}
          </Button>
        </>
      }
    >
      <Show when={pending()?.detail}>
        {(detail) => (
          <p dir="auto" {...stylex.attrs(styles.detail)}>
            {detail()}
          </p>
        )}
      </Show>
    </Dialog>
  )
}

const styles = stylex.create({
  chatList: {
    marginBlockStart: space.sm,
    // One height however many chats match: the dialog stays where it is while you type.
    // It goes to the dialog's edge, so a row is cut there and not above it.
    blockSize: `calc(320px + ${space.xl})`,
    marginBlockEnd: `calc(-1 * ${space.xl})`,
    paddingBlockEnd: space.sm,
    overflowY: "auto",
    minInlineSize: 320,
  },
  chatRow: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    paddingBlock: space.xs,
    paddingInline: space.sm,
    borderRadius: radius.control,
    fontSize: font.sizeBody,
    cursor: "pointer",
  },
  chatChosen: {
    backgroundColor: color.controlPressed,
    outlineWidth: { default: 0, "@media (forced-colors: active)": "2px" },
    outlineStyle: "solid",
    outlineColor: { default: "transparent", "@media (forced-colors: active)": "Highlight" },
    outlineOffset: "-2px",
  },
  chatTitle: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  detail: {
    margin: 0,
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
    overflowWrap: "anywhere",
  },
})
