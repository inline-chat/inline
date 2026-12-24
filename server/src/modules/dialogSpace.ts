import { chats } from "@in/server/db/schema"
import { sql, type SQL } from "drizzle-orm"

/**
 * The space to write into a new dialog of this chat. Reads the chat when the row is written, and waits for a
 * move that holds it, because the chat a caller loaded earlier may have moved since. A message being sent holds the
 * chat too and then needs its people, so don't use this for a dialog that exists while holding a user.
 */
export const currentChatSpaceId = (chatId: number): SQL<number | null> =>
  sql<number | null>`(select ${chats.spaceId} from ${chats} where ${chats.id} = ${chatId} for key share)`
