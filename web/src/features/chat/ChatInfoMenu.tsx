/** "…" at the end of Chat Info's title strip: what the chat's own menu has, but Chat Info. */

import type { ChatID } from "@inline/ids"
import { createModel } from "@inline/reactive/solid"
import { ContextMenuController } from "@inline/ui"
import { IconButton, MenuContent } from "@inline/ui/solid"
import type { AccountSession } from "@inline/view/features"
import { ChatMenuDialogs, ChatMenus, type ChatMenusOptions } from "./chat-menus"
import { MoreIcon } from "./ChatToolbar"

/** For one chat: its host keys it by chat. */
export function ChatInfoMenu(props: { session: AccountSession; chatId: ChatID; actions: ChatMenusOptions["actions"] }) {
  const model = createModel(() => {
    const { session, chatId, actions } = props
    // The `chat` query brings the chat's dialog row, whatever the sidebar shows.
    const chatSub = session.client.subscribe({ kind: "chat", chatId })
    const menus = new ChatMenus({ session, chat: { chatId }, dialog: session.dialogFor(chatId), actions })
    const more = new ContextMenuController({ label: "Chat actions", items: () => menus.more() })
    return {
      menus,
      more,
      dispose: () => {
        chatSub.unsubscribe()
        more.dispose()
        menus.dispose()
      },
    }
  })
  return (
    <>
      <IconButton
        label="More"
        icon={<MoreIcon />}
        size="small"
        aria-haspopup="menu"
        onPointerEnter={() => model.menus.followRole()}
        onFocus={() => model.menus.followRole()}
        onClick={(event) => model.more.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })}
      />
      <MenuContent menu={model.more.menu} />
      <ChatMenuDialogs menus={model.menus} />
    </>
  )
}
