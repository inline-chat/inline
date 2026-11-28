import { canManageBot } from "@in/server/modules/agents/access"
import { db } from "@in/server/db"
import { userNotDeleted, users, type DbUser } from "@in/server/db/schema/users"
import { and, eq } from "drizzle-orm"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import type { BotCommand } from "@inline-chat/protocol/core"
import { normalizeBotCommandArgsHint, type NormalizedBotCommand } from "@in/server/db/models/botCommands"

const BOT_COMMAND_RE = /^[a-z0-9_]+$/
const BOT_COMMAND_LIMIT = 100

/** The bot, for its owner or one of its admins. */
export async function getOwnedBotOrThrow(botUserId: number, currentUserId: number): Promise<DbUser> {
  if (!Number.isFinite(botUserId) || botUserId <= 0) {
    throw RealtimeRpcError.BadRequest()
  }

  const [bot] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, botUserId), eq(users.bot, true), userNotDeleted()))
    .limit(1)

  if (!bot || !(await canManageBot(bot, currentUserId))) {
    throw RealtimeRpcError.UserIdInvalid()
  }

  return bot
}

export function normalizeProtocolBotCommands(commands: BotCommand[] | undefined): NormalizedBotCommand[] {
  if (!commands) {
    return []
  }

  if (commands.length > BOT_COMMAND_LIMIT) {
    throw RealtimeRpcError.BadRequest()
  }

  const seenCommands = new Set<string>()

  return commands.map((command, index) => {
    const normalizedCommand = command.command.trim()
    const normalizedDescription = command.description.trim()
    const argsHint = normalizeBotCommandArgsHint(command.argsHint)

    if (
      normalizedCommand.length < 1 ||
      normalizedCommand.length > 32 ||
      !BOT_COMMAND_RE.test(normalizedCommand) ||
      normalizedDescription.length < 1 ||
      normalizedDescription.length > 256 ||
      argsHint === undefined ||
      seenCommands.has(normalizedCommand)
    ) {
      throw RealtimeRpcError.BadRequest()
    }

    seenCommands.add(normalizedCommand)

    return {
      command: normalizedCommand,
      description: normalizedDescription,
      sortOrder: command.sortOrder ?? index,
      argsHint,
    }
  })
}

export function toProtocolBotCommand(input: {
  command: string
  description: string
  sortOrder?: number | null
  argsHint?: string | null
}): BotCommand {
  return {
    command: input.command,
    description: input.description,
    sortOrder: input.sortOrder ?? undefined,
    argsHint: input.argsHint ?? undefined,
  }
}
