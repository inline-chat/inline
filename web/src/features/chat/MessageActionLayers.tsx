/**
 * The layers message actions open, rendered once in the shell: the reaction
 * picker (a popover over a few common emoji, anchored at the Add Reaction
 * button or the row) and the confirmation alert (a delete, a bot button
 * with a confirm step), whose words come from what it asks. Both
 * are the kit's top-layer primitives, driven by `MessageActions`. In the
 * layers chunk (`src/app/layers-chunk.ts`); the shell renders it once the
 * chunk and the controllers are there.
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
import { createMemo, createUniqueId, For, Show } from "solid-js"
import type { SessionEmoji } from "../../app/emoji-session"
import type { EmojiChunk, EmojiServices } from "../emoji"
import { ForwardList, forwardTitle } from "./forward-list"
import { deleteConfirmText, QUICK_REACTIONS, reactionTarget, type MessageActions, type MessageLayers } from "./message-actions"

export function MessageActionLayers(props: {
  actions: MessageActions
  layers: MessageLayers
  emoji?: SessionEmoji | undefined
  /** Chats to forward to, in sidebar order (Quick Search's local list once it is loaded). */
  chats?: ReadSignal<readonly ChatCandidate[] | undefined>
}) {
  return (
    <>
      <ReactionPicker actions={props.actions} layers={props.layers} emoji={props.emoji} />
      <Confirmation actions={props.actions} layers={props.layers} />
      <Show when={props.layers.forward} keyed>
        {(forward) => <ForwardPicker actions={props.actions} controller={forward} chats={props.chats} />}
      </Show>
    </>
  )
}

const noChats = { get: () => undefined, peek: () => undefined }

/** Forward: a filter and the chats in sidebar order. Return forwards to the chat drawn as chosen, a click to the one clicked. */
function ForwardPicker(props: {
  actions: MessageActions
  controller: NonNullable<MessageLayers["forward"]>
  chats?: ReadSignal<readonly ChatCandidate[] | undefined> | undefined
}) {
  // `chats` and `actions` are the session's, fixed for the shell.
  const list = createModel(() => new ForwardList(props.chats ?? noChats, props.actions.forwardTargets))
  const listId = createUniqueId()
  const pick = (chat: ChatCandidate) => props.actions.forwardTo(chat.chatId, chat.title)
  const description = () => {
    const targets = props.actions.forwardTargets.get()
    if (!targets) return undefined
    return targets.length > 1 ? `Choose a chat to forward ${targets.length} messages to.` : "Choose a chat to forward the message to."
  }
  const chosenId = () => list.chosen.get()?.chatId
  return (
    <Dialog controller={props.controller} title="Forward" description={description()}>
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
          <p {...stylex.attrs(styles.detail)}>{(props.chats ?? noChats).get()?.length ? "No chats match." : "Loading chats…"}</p>
        </Show>
      </div>
    </Dialog>
  )
}

const noValue = { get: () => undefined, peek: () => undefined }

/**
 * The emoji feature's reaction picker (the Mac's quick row from the message's
 * own emoji, learned picks and the default set, expanding to the full picker
 * in the same popover) once its code is there; the few common emoji before.
 */
function ReactionPicker(props: { actions: MessageActions; layers: MessageLayers; emoji?: SessionEmoji | undefined }) {
  const ready = () => {
    const services = (props.emoji?.services ?? noValue).get()
    const pickers = (props.emoji?.pickers ?? noValue).get()
    return services && pickers ? { services, pickers } : undefined
  }
  return (
    <Show when={ready()} keyed fallback={<QuickReactionRow actions={props.actions} layers={props.layers} />}>
      {(loaded) => <EmojiReactionPicker actions={props.actions} layers={props.layers} services={loaded.services} pickers={loaded.pickers} />}
    </Show>
  )
}

function EmojiReactionPicker(props: { actions: MessageActions; layers: MessageLayers; services: EmojiServices; pickers: EmojiChunk }) {
  // Keyed on `services` and `pickers` above; `actions` and `layers` are the session's, fixed for the shell.
  const picker = createModel(
    () =>
      new props.pickers.ReactionPickerController({
        services: props.services,
        popover: props.layers.picker,
        target: props.actions.pickerTarget,
        describe: (value) => reactionTarget(value as MessageTarget),
        // Toggles; runs while the popover is still open, so `choose` still sees its target.
        onChoose: (emoji) => props.actions.choose(emoji),
      }),
  )
  return (
    <PopoverContent controller={props.layers.picker} style={props.pickers.reactionPickerPopoverStyle}>
      <props.pickers.ReactionPickerView controller={picker} />
    </PopoverContent>
  )
}

function QuickReactionRow(props: { actions: MessageActions; layers: MessageLayers }) {
  const mine = createMemo(
    () => new Set(props.actions.pickerTarget.get()?.row.reactions?.filter((reaction) => reaction.mine).map((reaction) => reaction.emoji) ?? []),
  )
  return (
    <PopoverContent controller={props.layers.picker} style={styles.picker}>
      <div role="group" aria-label="Reactions" {...stylex.attrs(styles.row)}>
        <For each={QUICK_REACTIONS}>
          {(emoji) => (
            <button
              type="button"
              aria-pressed={mine().has(emoji) ? "true" : "false"}
              aria-label={mine().has(emoji) ? `Remove ${emoji}` : `React with ${emoji}`}
              onClick={() => props.actions.choose(emoji)}
              {...sx(styles.emoji, mine().has(emoji) && styles.mine)}
            >
              {emoji}
            </button>
          )}
        </For>
      </div>
    </PopoverContent>
  )
}

function Confirmation(props: { actions: MessageActions; layers: MessageLayers }) {
  const pending = () => props.actions.pendingConfirm.get()
  return (
    <Dialog
      controller={props.layers.confirm}
      title={pending()?.title ?? deleteConfirmText.title}
      description={pending()?.description || undefined}
      closeButton={false}
      footer={
        <>
          <Button variant="secondary" onClick={() => props.actions.cancelPending()}>
            Cancel
          </Button>
          <Button variant={pending()?.destructive === false ? "primary" : "destructive"} onClick={() => props.actions.confirmPending()}>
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
    blockSize: 320,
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
  picker: {
    minWidth: 0,
    padding: space.xs,
  },
  row: {
    display: "flex",
    gap: space.xxs,
  },
  emoji: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    inlineSize: 32,
    blockSize: 32,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: {
      default: "transparent",
      ":hover": color.controlHover,
    },
    fontSize: 20,
    lineHeight: 1,
    cursor: "pointer",
    outlineOffset: 1,
  },
  mine: {
    backgroundColor: color.controlHover,
  },
})
