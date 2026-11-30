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
import { useModel, useSignal } from "@inline/reactive/react"
import { Avatar, Button, Dialog, PopoverContent, TextField } from "@inline/ui/react"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import * as stylex from "@stylexjs/stylex"
import type { MessageTarget } from "@inline/view/features"
import type { ChatCandidate } from "@inline/view/quick-search"
import { useState } from "react"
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
      {props.layers.forward ? <ForwardPicker actions={props.actions} layers={props.layers} chats={props.chats} /> : null}
    </>
  )
}

const noChats = { get: () => undefined, peek: () => undefined }

/** Forward: a filter and the chats in sidebar order; Return or a click forwards to the first or chosen chat. */
function ForwardPicker(props: { actions: MessageActions; layers: MessageLayers; chats?: ReadSignal<readonly ChatCandidate[] | undefined> }) {
  const targets = useSignal(props.actions.forwardTargets)
  const chats = useSignal(props.chats ?? noChats) ?? []
  // View-local: the filter text.
  const [query, setQuery] = useState("")
  const needle = query.trim().toLowerCase()
  const shown = (needle ? chats.filter((chat) => chat.title.toLowerCase().includes(needle)) : chats)
    .filter((chat) => !chat.archived)
    .slice(0, 50)
  const pick = (chat: ChatCandidate) => {
    setQuery("")
    props.actions.forwardTo(chat.chatId, chat.title)
  }
  return (
    <Dialog controller={props.layers.forward!} title="Forward" description={
        targets ? (targets.length > 1 ? `Choose a chat to forward ${targets.length} messages to.` : "Choose a chat to forward the message to.") : undefined
      }>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const first = shown[0]
          if (first) pick(first)
        }}
      >
        <TextField
          data-forward-search=""
          label="Search chats"
          hideLabel
          placeholder="Search chats"
          value={query}
          autoComplete="off"
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </form>
      <ul role="list" {...stylex.props(styles.chatList)}>
        {shown.map((chat) => (
          <li key={chat.key}>
            <button type="button" onClick={() => pick(chat)} {...stylex.props(styles.chatRow)}>
              <Avatar name={chat.title} seed={chat.chatId} size="small" />
              <span dir="auto" {...stylex.props(styles.chatTitle)}>
                {chat.emoji ? `${chat.emoji} ` : ""}
                {chat.title}
              </span>
            </button>
          </li>
        ))}
        {shown.length === 0 ? <li {...stylex.props(styles.detail)}>{chats.length === 0 ? "Loading chats…" : "No chats match."}</li> : null}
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
  const services = useSignal(props.emoji?.services ?? noValue)
  const pickers = useSignal(props.emoji?.pickers ?? noValue)
  if (services && pickers) return <EmojiReactionPicker actions={props.actions} layers={props.layers} services={services} pickers={pickers} />
  return <QuickReactionRow actions={props.actions} layers={props.layers} />
}

function EmojiReactionPicker(props: { actions: MessageActions; layers: MessageLayers; services: EmojiServices; pickers: EmojiChunk }) {
  const { actions, layers, services, pickers } = props
  const picker = useModel(
    () =>
      new pickers.ReactionPickerController({
        services,
        popover: layers.picker,
        target: actions.pickerTarget,
        describe: (value) => reactionTarget(value as MessageTarget),
        // Toggles; runs while the popover is still open, so `choose` still sees its target.
        onChoose: (emoji) => actions.choose(emoji),
      }),
    [actions, layers, services, pickers],
  )
  return (
    <PopoverContent controller={layers.picker} style={pickers.reactionPickerPopoverStyle}>
      <pickers.ReactionPickerView controller={picker} />
    </PopoverContent>
  )
}

function QuickReactionRow(props: { actions: MessageActions; layers: MessageLayers }) {
  const { actions } = props
  const target = useSignal(actions.pickerTarget)
  const mine = new Set(target?.row.reactions?.filter((reaction) => reaction.mine).map((reaction) => reaction.emoji) ?? [])
  return (
    <PopoverContent controller={props.layers.picker} style={styles.picker}>
      <div role="group" aria-label="Reactions" {...stylex.props(styles.row)}>
        {QUICK_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            aria-pressed={mine.has(emoji)}
            aria-label={mine.has(emoji) ? `Remove ${emoji}` : `React with ${emoji}`}
            onClick={() => actions.choose(emoji)}
            {...stylex.props(styles.emoji, mine.has(emoji) && styles.mine)}
          >
            {emoji}
          </button>
        ))}
      </div>
    </PopoverContent>
  )
}

function Confirmation(props: { actions: MessageActions; layers: MessageLayers }) {
  const { actions } = props
  const pending = useSignal(actions.pendingConfirm)
  return (
    <Dialog
      controller={props.layers.confirm}
      title={pending?.title ?? deleteConfirmText.title}
      {...(pending?.description ? { description: pending.description } : {})}
      closeButton={false}
      children={
        pending?.detail ? (
          <p dir="auto" {...stylex.props(styles.detail)}>
            {pending.detail}
          </p>
        ) : null
      }
      footer={
        <>
          <Button variant="secondary" onClick={() => actions.cancelPending()}>
            Cancel
          </Button>
          <Button variant={pending?.destructive === false ? "primary" : "destructive"} onClick={() => actions.confirmPending()}>
            {pending?.confirmLabel ?? deleteConfirmText.confirmLabel}
          </Button>
        </>
      }
    />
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
    fontSize: font.sizeBody,
    textAlign: "start",
    cursor: "pointer",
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
