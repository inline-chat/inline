/** What a bot answered to a press, shown: its words as a toast, its page in a new tab. */
import { safeLink } from "@inline/chat-ui"
import type { ActionAnswer } from "@inline/core-protocol"
import type { ContentToast } from "./chat-content"

/** The agent's own machine (Mac `BotResponseURLResolver`). */
const OWN_MACHINE = /^(localhost|.+\.localhost|127\..+|\[::1\])$/

/** A page opens by itself this long after the press that asked for it. */
const OPEN_MS = 5_000

/**
 * The toast for an answer; undefined for one whose page opened. A page opens
 * by itself only right after its own press: later, somebody types or reads
 * elsewhere, and a tab that comes up takes the keys. That one waits for a
 * click on the toast, as does one the browser would not open, and one on the
 * bot's own machine, which may not be there from here. The address is never
 * shown, since it may sign its reader in.
 */
export const answerToast = (
  answer: ActionAnswer,
  openExternal: (url: string) => void,
  /** When the button was pressed (`Date.now`). */
  pressedAt: number,
  { isActive = () => navigator.userActivation?.isActive === true, now = Date.now } = {},
): ContentToast | undefined => {
  if (answer.kind !== "url") {
    return answer.kind === "alert" && answer.title
      ? { title: answer.title, description: answer.text, tone: "neutral" }
      : { title: answer.text, tone: "neutral" }
  }
  const link = safeLink(answer.url)
  if (link?.kind !== "web") return { title: "This page can’t be opened here.", tone: "error" }
  const open = () => openExternal(link.href)
  const { hostname } = new URL(link.href)
  const onItsMachine = OWN_MACHINE.test(hostname)
  if (!onItsMachine && now() - pressedAt < OPEN_MS && isActive()) {
    open()
    return undefined
  }
  return {
    title: onItsMachine ? `This page opens on ${answer.host ?? "the agent’s machine"}.` : "A page is ready.",
    ...(onItsMachine && answer.unreachable ? { description: answer.unreachable } : {}),
    tone: "neutral",
    action: { label: "Open", onAction: open },
  }
}
