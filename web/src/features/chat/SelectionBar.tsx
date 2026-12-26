/**
 * Several messages to forward or delete (Mac `MessageSelectionCoordinator`):
 * the selection of one chat's list and the bar that takes the composer's
 * place while it is on. Part of the content chunk: Select is in a message's
 * menu.
 */

import type { MessageID } from "@inline/ids"
import { rowKey, type MessageRow, type MessageRowId } from "@inline/core-protocol"
import { effect, untracked, type Dispose } from "@inline/reactive"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import type { PaneId } from "@inline/view"
import type { ChatModel } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { createMemo } from "solid-js"
import type { ShellModel } from "../../app/shell-model"
import { albumOf } from "./albums"
import type { MessageActionsController } from "../message"
import { isDeleted, MessageSelection } from "./message-selection"

/** A chat's selection, over its message area, where Select in a message's menu finds it. */
export const attachSelection = (
  area: HTMLElement,
  shell: ShellModel,
  chat: ChatModel,
  paneId: PaneId,
  actions: MessageActionsController,
): { readonly selection: MessageSelection; readonly detach: Dispose } => {
  const store = shell.session.client.store
  const selection = new MessageSelection({
    selectable: (rowId) => {
      const row = store.peekRow(rowKey("message", rowId)) as MessageRow | undefined
      return !!row && row.messageId !== undefined && row.state === "sent" && row.service === undefined
    },
    group: (rowId) => albumOf(rowId)?.map((row) => row.id),
    order: () => chat.rowKeys.peek().flatMap((key) => (store.peekRow(key) as MessageRow | undefined)?.id ?? []),
    paint: { background: `color-mix(in srgb, ${color.accent} 12%, transparent)`, edge: color.accent },
  })
  const unregister = shell.messageActions.registerSelection(chat.chatId, selection, paneId)
  const detach = selection.attach(area)
  const stopQuick = effect(() => actions.setSelecting(selection.active.get()))
  // Known while it is there: a deleted message's row no longer says which it was.
  const messageIds = new Map<MessageRowId, MessageID>()
  const stopDeleted = effect(() => {
    const missing: MessageRowId[] = []
    for (const rowId of selection.selected.get()) {
      const row = store.row("message", rowId).get() as MessageRow | undefined
      if (row?.messageId !== undefined) messageIds.set(rowId, row.messageId)
      else if (!row) missing.push(rowId)
    }
    const { hasOlder, hasNewer, loading } = chat.window.get()
    if (missing.length === 0 || loading === "initial") return
    const loaded = { messageIds: chat.rowKeys.get().flatMap((key) => (store.peekRow(key) as MessageRow | undefined)?.messageId ?? []), hasOlder, hasNewer }
    const gone = missing.filter((rowId) => messageIds.has(rowId) && isDeleted(messageIds.get(rowId)!, loaded))
    untracked(() => selection.drop(gone))
  })
  return {
    selection,
    detach: () => {
      stopQuick()
      stopDeleted()
      unregister()
      detach()
    },
  }
}

/** The count, Forward and Delete. */
export function SelectionBar(props: { selection: MessageSelection; shell: ShellModel }) {
  const session = () => props.shell.session
  // Tracks each selected row, so a message deleted or arriving while selected updates the count and the buttons.
  const targets = createMemo(() =>
    [...props.selection.selected.get()].flatMap((rowId) => {
      if (!session().client.store.row("message", rowId).get()) return []
      const target = session().actions.target(rowId)
      return target ? [target] : []
    }),
  )
  return (
    <div role="toolbar" aria-label="Selected messages" {...stylex.attrs(styles.bar)}>
      <Button variant="plain" onClick={() => props.selection.clear()}>
        Cancel
      </Button>
      <span aria-live="polite" {...stylex.attrs(styles.count)}>
        {targets().length === 1 ? "1 message selected" : `${targets().length} messages selected`}
      </span>
      <Button
        variant="destructive"
        disabled={!session().actions.canDeleteAll(targets())}
        onClick={() => props.shell.messageActions.deleteMany(targets(), () => props.selection.clear())}
      >
        Delete
      </Button>
      <Button
        variant="primary"
        disabled={targets().length === 0}
        onClick={() => props.shell.messageActions.startForward(targets(), () => props.selection.clear())}
      >
        Forward
      </Button>
    </div>
  )
}

const styles = stylex.create({
  bar: {
    display: "flex",
    alignItems: "center",
    gap: space.sm,
    paddingInline: space.lg,
    paddingBlock: space.md,
    borderBlockStart: `1px solid ${color.separator}`,
  },
  count: {
    flexGrow: 1,
    textAlign: "center",
    color: color.secondaryLabel,
    fontSize: font.sizeCallout,
  },
})
