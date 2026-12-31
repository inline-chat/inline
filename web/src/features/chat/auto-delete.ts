/**
 * "Auto-Delete" in the chat's menu (Mac `ChatAutoDelete`,
 * `ChatToolbarMenuButton.autoDeleteMenu`): how long a chat keeps its
 * messages, for everyone. Turning it on or shortening it deletes what is
 * older, so it is asked about first and then waits for an Undo; turning it
 * off or making it longer applies at once.
 *
 * Who may: `canClearHistory` (`clear-history-rule.ts`), as for Delete History.
 */

import { autoDeletePeriodLabel } from "@inline/chat-ui"
import type { ChatID } from "@inline/ids"
import type { MenuEntry } from "@inline/ui"
import type { AccountSession } from "@inline/view/features"
import type { ContentToast } from "./chat-content"
import type { ConfirmRequest } from "./message-actions"

const DAY = 86_400

/** The Mac's: a day, a week, a month. */
const PRESETS = [DAY, 7 * DAY, 30 * DAY]

/** How long Undo is offered before anything is deleted, as on the Mac. */
export const AUTO_DELETE_UNDO_MS = 5_000

/** "1d", "1w", "1m", "45d", for the badge on the chat's picture. */
export const autoDeleteShortLabel = (seconds: number): string => {
  const days = Math.max(1, Math.floor(seconds / DAY))
  if (days === 30) return "1m"
  return days % 7 === 0 && days < 30 ? `${days / 7}w` : `${days}d`
}

const needsConfirmation = (current: number, next: number): boolean => next > 0 && (current === 0 || next < current)

type Timer = ReturnType<typeof setTimeout>

/** What waits for its Undo to pass: one for a chat, whichever of its menus started it. */
const waiting = new WeakMap<AccountSession, Map<ChatID, Timer>>()

export type AutoDeleteOptions = {
  readonly session: AccountSession
  readonly chatId: ChatID
  /** The chat's period now, in seconds; 0 when off. */
  readonly current: () => number
  readonly ask: (request: ConfirmRequest) => void
  readonly toast: (toast: ContentToast) => void
}

export const autoDeleteEntry = (options: AutoDeleteOptions): MenuEntry => {
  const current = options.current()
  // One that another app set is listed too.
  const periods = [0, ...PRESETS, ...(current > 0 && !PRESETS.includes(current) ? [current] : [])]
  return {
    type: "submenu",
    id: "autoDelete",
    label: current > 0 ? `Auto-Delete: ${autoDeletePeriodLabel(current)}` : "Auto-Delete",
    items: [
      ...periods.map(
        (period): MenuEntry => ({
          type: "radio",
          id: `period:${period}`,
          label: period > 0 ? autoDeletePeriodLabel(period) : "Off",
          checked: period === current,
          onSelect: () => chooseAutoDelete(options, period),
        }),
      ),
      { type: "note", id: "explanation", label: "Deletes older messages for everyone in this chat." },
    ],
  }
}

const chooseAutoDelete = (options: AutoDeleteOptions, period: number): void => {
  const current = options.current()
  if (needsConfirmation(current, period)) {
    const label = autoDeletePeriodLabel(period)
    options.ask({
      title: `Auto-delete messages after ${label}?`,
      description: `Messages older than ${label} will be deleted for everyone, now and from then on. This can't be undone.`,
      confirmLabel: "Turn On",
      destructive: true,
      run: () => turnOn(options, period),
    })
    return
  }
  // The later choice counts: what is still waiting is not to follow it.
  const stopped = stopWaiting(options)
  if (period !== current) void send(options, period)
  else if (stopped) canceled(options)
}

const toastId = ({ chatId }: AutoDeleteOptions) => `auto-delete:${chatId}`

const canceled = (options: AutoDeleteOptions): void =>
  options.toast({ id: toastId(options), title: "Auto-delete canceled", tone: "success" })

const stopWaiting = ({ session, chatId }: AutoDeleteOptions): boolean => {
  const chats = waiting.get(session)
  const timer = chats?.get(chatId)
  if (timer === undefined) return false
  clearTimeout(timer)
  return chats!.delete(chatId)
}

const turnOn = (options: AutoDeleteOptions, period: number): void => {
  const { chatId, session } = options
  stopWaiting(options)
  const chats = waiting.get(session) ?? new Map<ChatID, Timer>()
  waiting.set(session, chats)
  chats.set(
    chatId,
    setTimeout(() => {
      chats.delete(chatId)
      void send(options, period).then((done) => {
        if (done) options.toast({ id: toastId(options), title: `Messages auto-delete after ${autoDeletePeriodLabel(period)}`, tone: "success" })
      })
    }, AUTO_DELETE_UNDO_MS),
  )
  options.toast({
    id: toastId(options),
    title: "Turning on auto-delete",
    duration: AUTO_DELETE_UNDO_MS,
    action: { label: "Undo", onAction: () => stopWaiting(options) && canceled(options) },
  })
}

/** Resolves true once the server has it. A refusal says why. */
const send = async ({ session, chatId }: AutoDeleteOptions, period: number): Promise<boolean> => {
  const { outcome } = session.actions.lists.intent({ kind: "setChatAutoDelete", chatId, period }, "change auto-delete")
  return (await outcome).status === "confirmed"
}
