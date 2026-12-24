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
import { size } from "@inline/ui/tokens/size.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import type { MessageTarget } from "@inline/view/features"
import type { ChatCandidate } from "@inline/view/quick-search"
import { createMemo, createSignal, For, Show } from "solid-js"
import type { SessionEmoji } from "../../app/emoji-session"
import type { EmojiChunk, EmojiServices } from "../emoji"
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

/** Forward: a filter and the chats in sidebar order; Return or a click forwards to the first or chosen chat. */
function ForwardPicker(props: {
  actions: MessageActions
  controller: NonNullable<MessageLayers["forward"]>
  chats?: ReadSignal<readonly ChatCandidate[] | undefined> | undefined
}) {
  const chats = () => (props.chats ?? noChats).get() ?? []
  // View-local: the filter text.
  const [query, setQuery] = createSignal("")
  const shown = createMemo(() => {
    const needle = query().trim().toLowerCase()
    const all = chats()
    return (needle ? all.filter((chat) => chat.title.toLowerCase().includes(needle)) : all).filter((chat) => !chat.archived).slice(0, 50)
  })
  const pick = (chat: ChatCandidate) => {
    setQuery("")
    props.actions.forwardTo(chat.chatId, chat.title)
  }
  const description = () => {
    const targets = props.actions.forwardTargets.get()
    if (!targets) return undefined
    return targets.length > 1 ? `Choose a chat to forward ${targets.length} messages to.` : "Choose a chat to forward the message to."
  }
  return (
    <Dialog controller={props.controller} title="Forward" description={description()}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const first = shown()[0]
          if (first) pick(first)
        }}
      >
        <TextField
          data-forward-search=""
          label="Search chats"
          hideLabel
          placeholder="Search chats"
          value={query()}
          autocomplete="off"
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </form>
      <ul role="list" {...stylex.attrs(styles.chatList)}>
        <For each={shown()}>
          {(chat) => (
            <li>
              <button type="button" onClick={() => pick(chat)} {...stylex.attrs(styles.chatRow)}>
                <Show when={chat.avatar} fallback={<ThreadAvatar size={20} emoji={chat.emoji} reply={chat.reply} bare />}>
                  {(person) => <Avatar name={chat.title} seed={person().seed} src={person().photoUrl} transparent={person().photoTransparent} size="small" />}
                </Show>
                <span dir="auto" {...stylex.attrs(styles.chatTitle)}>
                  {chat.title}
                </span>
              </button>
            </li>
          )}
        </For>
        <Show when={shown().length === 0}>
          <li {...stylex.attrs(styles.detail)}>{chats().length === 0 ? "Loading chats…" : "No chats match."}</li>
        </Show>
      </ul>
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
    listStyle: "none",
    margin: 0,
    marginBlockStart: space.sm,
    padding: 0,
    maxBlockSize: 320,
    overflowY: "auto",
    minInlineSize: 320,
  },
  chatRow: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    inlineSize: "100%",
    paddingBlock: space.xs,
    paddingInline: space.sm,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: {
      default: "transparent",
      ":hover": color.controlHover,
      ":focus-visible": color.controlHover,
    },
    color: color.label,
    // Buttons do not take the page's font by themselves.
    fontFamily: "inherit",
    fontSize: font.sizeBody,
    textAlign: "start",
    cursor: "pointer",
    // Inside the row: the list scrolls and would cut a ring around it.
    outline: { default: "none", ":focus-visible": `${size.focusRingWidth} solid ${color.focusRing}` },
    outlineOffset: `calc(-1 * ${size.focusRingWidth})`,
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
