import type { BotSkill } from "@inline-chat/protocol/core"
import type { DbBotSkill } from "@in/server/db/schema"

export const BOT_SKILL_LIMIT = 250

export function toProtocolBotSkill(skill: DbBotSkill): BotSkill {
  return {
    key: skill.key,
    name: skill.name,
    description: skill.description ?? undefined,
    sortOrder: skill.sortOrder,
  }
}

