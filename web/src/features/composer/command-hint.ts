/**
 * What a slash command wants after its name, as its bot publishes it
 * (`BotCommandInfo.argsHint`), by the Mac's rules (`ComposeCommandArgsHint`,
 * `ComposeLeadingCommand`).
 */

export type CommandHint = {
  /** As the bot wrote it: "<instruction>", "[model] [--provider name]". */
  readonly text: string
  /** What the field shows after the command: a single `<name>` or `[name]` without its brackets. */
  readonly name: string
  /** It starts with `<`: the command alone can only get the bot's usage back. */
  readonly required: boolean
}

export const commandHint = (raw: string | undefined): CommandHint | undefined => {
  const text = (raw ?? "").trim().replace(/\s+/gu, " ")
  if (text === "") return undefined
  return { text, name: /^(?:<([^<>[\]]+)>|\[([^<>[\]]+)\])$/u.exec(text)?.slice(1).find(Boolean) ?? text, required: text.startsWith("<") }
}

export type LeadingCommand = {
  /** Lowercase, without the slash. */
  readonly name: string
  /** The bot after `@`, lowercase. */
  readonly bot?: string
  /** The text after the command, trimmed. */
  readonly argument: string
  /** A space follows the command: the caret has left the name. */
  readonly ended: boolean
  /** The text up to where the argument goes, with a space after the command. */
  readonly before: string
}

/** The command a message starts with. */
export const leadingCommand = (text: string): LeadingCommand | null => {
  const match = /^(\s*\/([^\s@]+)(?:@(\S*))?)([^\S\n]*)([^]*)$/u.exec(text)
  if (!match) return null
  const [, command = "", name = "", bot, spaces = "", rest = ""] = match
  return {
    name: name.toLowerCase(),
    ...(bot ? { bot: bot.toLowerCase() } : {}),
    argument: rest.trim(),
    ended: spaces !== "" && rest === "",
    before: `${command}${spaces || " "}`,
  }
}
