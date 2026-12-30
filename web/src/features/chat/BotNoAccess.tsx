/**
 * Sits in the composer's place in a chat with a bot the account may not
 * message (Mac `BotNoAccessBar`): says whose bot it is and offers to message
 * the owner. The field's own shape and place, so the chat's end does not move.
 */

import type { UserRow } from "@inline/core-protocol"
import { userShortName } from "@inline/chat-ui"
import type { UserID } from "@inline/ids"
import { Button } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import * as stylex from "@stylexjs/stylex"
import { Show } from "solid-js"
import { composerSize } from "../composer/composer.stylex"
import { LockIcon } from "./NoAccess"

export type BotNoAccessNotice = {
  readonly text: string
  /** Whom to ask, when the app knows who it is. */
  readonly owner?: { readonly id: UserID; readonly name: string }
}

/** Nothing for a bot that may be messaged, or while nobody knows (Mac `BotNoAccessNotice.make`). */
export const botNoAccessNotice = (bot: UserRow | undefined, user: (id: UserID) => UserRow | undefined): BotNoAccessNotice | undefined => {
  if (!bot?.bot || !bot.noAccess) return undefined
  const name = userShortName(bot)
  if (bot.noAccess.deleted) return { text: `${name} was deleted` }
  const owner = bot.noAccess.ownerUserId && user(bot.noAccess.ownerUserId)
  if (!owner) return { text: `${name} hasn’t been shared with you` }
  const ownerName = userShortName(owner)
  return { text: `${ownerName} hasn’t shared ${name} with you`, owner: { id: owner.id, name: ownerName } }
}

export function BotNoAccess(props: { notice: BotNoAccessNotice; onMessage: (userId: UserID) => void }) {
  return (
    <div {...stylex.attrs(styles.pill)}>
      <span aria-hidden="true" {...stylex.attrs(styles.icon)}>
        <LockIcon size={14} filled />
      </span>
      <p role="status" title={props.notice.text} {...stylex.attrs(styles.text)}>
        {props.notice.text}
      </p>
      <Show when={props.notice.owner}>
        {(owner) => (
          <Button variant="plain" size="small" onClick={() => props.onMessage(owner().id)} style={styles.action}>
            Message {owner().name}
          </Button>
        )}
      </Show>
    </div>
  )
}

const styles = stylex.create({
  // The composer's field at rest (`ComposerView`).
  pill: {
    display: "flex",
    alignItems: "center",
    boxSizing: "border-box",
    minBlockSize: composerSize.sideButton,
    minInlineSize: 0,
    paddingInline: composerSize.textPaddingInline,
    backgroundColor: color.textBackground,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: color.composeOutline,
    borderRadius: composerSize.pillRadius,
    fontFamily: font.familySystem,
    fontSize: font.sizeBody,
    color: color.secondaryLabel,
  },
  icon: { display: "inline-flex", flexShrink: 0, marginInlineEnd: "7px" },
  text: { flexGrow: 1, minInlineSize: 0, margin: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  action: { flexShrink: 0, marginInlineStart: "12px", paddingInline: 0, color: color.accent, fontSize: font.sizeBody, fontWeight: font.weightMedium },
})
