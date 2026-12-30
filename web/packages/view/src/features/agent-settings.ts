/**
 * What a chat shows of an agent's settings, and what a choice changes: the
 * agent a draft goes to, its folder, model, reasoning level, permissions and
 * usage. After the Mac's `ComposeAgentChainModel.swift`,
 * `AgentThreadToolbarModel.swift` and `AgentModelMenu.swift`.
 *
 * A thread made for an agent keeps its folder, model and level on the server
 * (`ThreadAgent`); everywhere else the agent keeps them itself, in the
 * settings it publishes for the chat. Permissions and usage are always its
 * own. A choice of the default is stored as no choice, so the chat goes on
 * following it; only an older bridge has to be told the default by name.
 */
import {
  AGENT_DEFAULT_VALUE,
  AGENT_SETTING,
  type AgentCatalog,
  type AgentModelOption,
  type AgentOption,
  type AgentOutputMode,
  type AgentSettingItem,
  type AgentSettingsResource,
  type AgentWork,
  type ThreadAgent,
} from "@inline/core-protocol"
import type { MessageID, UserID } from "@inline/ids"

// ---- Whom a draft goes to ----------------------------------------------------

type DraftEntity = { readonly type: string; readonly offset: number; readonly length: number; readonly userId?: UserID | undefined }

/** The people a draft starts with, by mention: it is addressed to them. */
export const leadingMentions = ({ text, entities }: { text: string; entities: readonly DraftEntity[] }): UserID[] => {
  const mentions = entities.filter(({ type, userId }) => type === "mention" && userId !== undefined).sort((left, right) => left.offset - right.offset)
  const found: UserID[] = []
  let end = 0
  for (const { offset, length, userId } of mentions) {
    if (offset < end || text.slice(end, offset).trim() !== "") break
    found.push(userId!)
    end = offset + length
  }
  return found
}

/**
 * The agent a draft goes to. Who it starts with decides, also when that is
 * only people; then the message it answers; then the thread's own agent, or
 * the bot of a direct chat.
 */
export const agentOfDraft = (
  draft: { readonly mentions: readonly UserID[]; readonly repliesTo?: UserID | undefined; readonly thread?: UserID | undefined; readonly direct?: UserID | undefined },
  isBot: (userId: UserID) => boolean,
): UserID | undefined => {
  if (draft.mentions.length > 0) return draft.mentions.find((id) => id === draft.thread || isBot(id))
  if (draft.repliesTo && (draft.repliesTo === draft.thread || isBot(draft.repliesTo))) return draft.repliesTo
  return draft.thread ?? draft.direct
}

// ---- What is set, and what can be ----------------------------------------------

/** What a choice sends: the thread's new preset, or one of the agent's own settings. */
export type AgentChange =
  | { readonly kind: "thread"; readonly agent: ThreadAgent }
  | { readonly kind: "item"; readonly itemId: string; readonly value: string }

export type AgentPick = {
  readonly title: string
  /** The choice made here; undefined follows the default. */
  readonly selected?: string
  readonly options: readonly AgentOption[]
  /** Why nothing can be chosen, when somebody should know. */
  readonly locked?: string
  /** Undefined when nothing can be chosen, or when it would change nothing. `undefined`: the default. */
  readonly choose: (id: string | undefined) => AgentChange | undefined
}

export type AgentFolder = AgentPick & { readonly detail?: string }
export type AgentModel = AgentPick & {
  readonly options: readonly AgentModelOption[]
  /** The listed model that stands for the default. */
  readonly defaultId?: string
  /** The entry that goes back to the default, where no listed model stands for it. */
  readonly automatic?: string
}
export type AgentReasoning = AgentPick & {
  /** The level it runs at is known. */
  readonly known: boolean
  readonly automatic?: string
}

export type AgentSetup = {
  readonly folder?: AgentFolder
  readonly model?: AgentModel
  readonly reasoning?: AgentReasoning
  readonly permissions?: AgentPick
}

export const agentItem = (settings: AgentSettingsResource, id: string): AgentSettingItem | undefined => {
  for (const { items } of settings.sections ?? []) {
    const found = items.find((item) => item.id === id)
    if (found) return found
  }
  return undefined
}

const labelOf = (options: readonly AgentOption[] | undefined, id: string | undefined) => options?.find((option) => option.id === id)?.label

const usualLevel = (catalog: AgentCatalog | undefined, modelId: string | undefined) => catalog?.models?.find(({ id }) => id === modelId)?.defaultReasoningId

const modelTitle = (catalog: AgentCatalog | undefined, modelId: string | undefined) =>
  modelId !== undefined ? (labelOf(catalog?.models, modelId) ?? modelId) : catalog?.models?.length ? "Automatic" : undefined

const useDefault = (label: string | undefined) => (label ? `Use default — ${label}` : "Use default")

/** The levels a model takes. Of a model that is not known, only those that every model takes. */
export const reasoningOf = ({ models, reasoning }: AgentCatalog, modelId: string | undefined): readonly AgentOption[] => {
  if (!reasoning) return []
  if (!models) return reasoning
  const takes = (model: AgentModelOption, id: string) => !model.reasoningIds?.length || model.reasoningIds.includes(id)
  if (modelId === undefined) return models.length > 0 ? reasoning.filter(({ id }) => models.every((model) => takes(model, id))) : []
  const model = models.find(({ id }) => id === modelId)
  return model ? reasoning.filter(({ id }) => takes(model, id)) : []
}

const none = () => undefined

/** The thread's own agent: the server keeps the choices. */
const threadSetup = (settings: AgentSettingsResource, thread: ThreadAgent): AgentSetup => {
  const { catalog, owner, defaultsByName: byName } = settings
  // Older apps stored the default model as a choice.
  const modelId = thread.modelId === "default" ? undefined : thread.modelId
  const runs = modelId ?? catalog?.defaultModelId
  const projectId = thread.projectId ?? catalog?.defaultProjectId
  const change = (next: Partial<Record<"projectId" | "modelId" | "reasoningId", string | undefined>>): AgentChange | undefined => {
    const agent = { ...thread, ...next }
    for (const key of ["projectId", "modelId", "reasoningId"] as const) if (agent[key] === undefined) delete agent[key]
    const same = (["projectId", "modelId", "reasoningId"] as const).every((key) => agent[key] === thread[key])
    return same ? undefined : { kind: "thread", agent: agent as ThreadAgent }
  }
  const folder = labelOf(catalog?.projects, projectId) ?? thread.projectId
  const model = modelTitle(catalog, runs)
  const levels = catalog ? reasoningOf(catalog, runs) : []
  const usual = usualLevel(catalog, runs)
  const level = labelOf(levels, thread.reasoningId ?? usual) ?? thread.reasoningId
  return {
    ...(folder !== undefined
      ? {
          folder: {
            title: folder,
            ...(projectId !== undefined ? { selected: projectId } : {}),
            options: owner && settings.folderOpen ? (catalog?.projects ?? []) : [],
            choose: owner && settings.folderOpen ? (id) => (id === undefined ? undefined : change({ projectId: id })) : none,
          },
        }
      : {}),
    ...(model !== undefined
      ? {
          model: {
            title: model,
            ...(modelId !== undefined ? { selected: modelId } : {}),
            options: owner ? (catalog?.models ?? []) : [],
            ...(catalog?.defaultModelId !== undefined ? { defaultId: catalog.defaultModelId } : { automatic: useDefault(undefined) }),
            choose: owner
              ? (id) => {
                  const next = id ?? catalog?.defaultModelId
                  // Another model starts at its own usual level.
                  const starts = next === runs ? {} : { reasoningId: byName ? usualLevel(catalog, next) : undefined }
                  return change({ modelId: byName || next !== catalog?.defaultModelId ? next : undefined, ...starts })
                }
              : none,
          },
        }
      : {}),
    ...(level !== undefined || catalog?.reasoning
      ? {
          reasoning: {
            title: level ?? "Automatic",
            known: level !== undefined,
            ...(thread.reasoningId !== undefined ? { selected: thread.reasoningId } : {}),
            options: owner ? levels : [],
            automatic: useDefault(labelOf(catalog?.reasoning, usual)),
            choose: owner ? (id) => change({ reasoningId: id ?? (byName ? usual : undefined) }) : none,
          },
        }
      : {}),
  }
}

type Select = { item: AgentSettingItem; value: string | undefined; label: string | undefined; options: readonly AgentOption[]; default?: AgentOption }

/** A setting with a list of values: the one that means "the default" kept apart from the others. */
const selectOf = (settings: AgentSettingsResource, id: string): Select | undefined => {
  const item = agentItem(settings, id)
  if (item?.control.kind !== "select") return undefined
  const { value, options } = item.control
  const usual = options.find((option) => option.id === AGENT_DEFAULT_VALUE && !option.disabled)
  return {
    item,
    value: value === AGENT_DEFAULT_VALUE ? undefined : value,
    label: value === AGENT_DEFAULT_VALUE ? undefined : labelOf(options, value),
    options: options.filter((option) => option.id !== AGENT_DEFAULT_VALUE && !option.disabled),
    ...(usual ? { default: usual } : {}),
  }
}

const pickOf = ({ item, value, options }: Select, change: (id: string | undefined) => string | undefined): Omit<AgentPick, "title"> => ({
  ...(value !== undefined ? { selected: value } : {}),
  options: item.disabled ? [] : options,
  ...(item.disabled && item.disabledReason ? { locked: item.disabledReason } : {}),
  choose: item.disabled
    ? none
    : (id) => {
        const next = change(id)
        return next === value ? undefined : { kind: "item", itemId: item.id, value: next ?? AGENT_DEFAULT_VALUE }
      },
})

const folderOf = (settings: AgentSettingsResource): AgentFolder | undefined => {
  const detail = agentItem(settings, AGENT_SETTING.project)?.description ?? agentItem(settings, AGENT_SETTING.folder)?.description
  const described = detail ? { detail } : {}
  const project = selectOf(settings, AGENT_SETTING.project)
  if (project) return project.label === undefined ? undefined : { title: project.label, ...pickOf(project, (id) => id ?? project.value), ...described }
  const item = agentItem(settings, AGENT_SETTING.folder)
  if (item?.control.kind === "info") return { title: item.control.text, options: [], choose: none, ...described }
  if (item?.control.kind !== "folder") return undefined
  const { value, options, host } = item.control
  const select: Select = { item, value, label: labelOf(options, value), options: options.filter(({ disabled }) => !disabled) }
  return { title: select.label ?? value, ...pickOf(select, (id) => id ?? value), detail: detail ?? `On ${host}` }
}

/** Everywhere else: the agent keeps the choices, in its settings for the chat. */
const chatSetup = (settings: AgentSettingsResource): AgentSetup => {
  const { catalog, defaultsByName: byName } = settings
  const folder = folderOf(settings)
  const models = selectOf(settings, AGENT_SETTING.model)
  const levels = selectOf(settings, AGENT_SETTING.reasoning)
  const runs = models?.value ?? catalog?.defaultModelId
  const model = modelTitle(catalog, runs) ?? models?.label
  const listed = models?.options.some(({ id }) => id === catalog?.defaultModelId) ? catalog?.defaultModelId : undefined
  const usual = usualLevel(catalog, runs)
  const level = levels?.label ?? labelOf(catalog?.reasoning, usual)
  return {
    ...(folder ? { folder } : {}),
    ...(model !== undefined
      ? {
          model: {
            title: model,
            options: [],
            choose: none,
            ...(models ? pickOf(models, (id) => ((id ?? listed) === listed && !byName ? undefined : (id ?? listed))) : {}),
            ...(listed !== undefined ? { defaultId: listed } : models ? { automatic: useDefault(labelOf(catalog?.models, catalog?.defaultModelId)) } : {}),
          },
        }
      : {}),
    ...(level !== undefined || levels?.options.length
      ? {
          reasoning: {
            title: level ?? "Default",
            known: level !== undefined,
            options: [],
            choose: none,
            ...(levels ? pickOf(levels, (id) => id ?? (byName ? usual : undefined)) : {}),
            ...(usual !== undefined ? { automatic: useDefault(labelOf(catalog?.reasoning, usual)) } : levels?.default ? { automatic: levels.default.label } : {}),
          },
        }
      : {}),
  }
}

/** The thread was made for this agent. */
const ownThread = ({ thread }: AgentSettingsResource, botUserId: UserID) => (thread?.botUserId === botUserId ? thread : undefined)

export const agentSetup = (settings: AgentSettingsResource, botUserId: UserID): AgentSetup => {
  const permissions = selectOf(settings, AGENT_SETTING.permissions)
  const thread = ownThread(settings, botUserId)
  const setup = thread ? threadSetup(settings, thread) : chatSetup(settings)
  return permissions?.label === undefined ? setup : { ...setup, permissions: { title: permissions.label, ...pickOf(permissions, (id) => id ?? permissions.value) } }
}

// ---- When a chat shows them --------------------------------------------------------

/** How the agent presents its work in this chat. */
export const agentOutput = ({ output }: AgentSettingsResource): AgentOutputMode => output.chosen ?? output.usual ?? "detailed"

/**
 * Whether the composer shows the agent's controls: for a coding agent that has
 * something to set or to report, and not for one that talks like a person
 * (Friendly). A bot without a model never gets them.
 */
export const showsAgentControls = (settings: AgentSettingsResource, setup: AgentSetup, botUserId: UserID): boolean => {
  if (agentOutput(settings) === "friendly") return false
  const isAgent = !!ownThread(settings, botUserId) || !!settings.catalog?.models?.length || agentItem(settings, AGENT_SETTING.model) !== undefined
  return isAgent && (settings.reportsUsage || !!(setup.folder || setup.model || setup.reasoning || setup.permissions))
}

// ---- The list of models --------------------------------------------------------------

export type AgentModelRow = {
  readonly id: string
  readonly title: string
  /** Marked "Default" beside its name, unless the name says so itself. */
  readonly isDefault: boolean
  readonly isSelected: boolean
}

/** A model's name taken apart: "GPT-6.1 Sol" is version 6.1 of "gpt sol". */
type NamedModel = { model: AgentModelOption; isSelected: boolean; provider: string; family: string[]; version: number[] }

const SHORT_LIST = 6

// A longer number is a date, and one with a letter after it ("70B", "4o") is part of the name.
const VERSION = /(?:^|[^0-9])([0-9]{1,3}(?:[.-][0-9]{1,3})*)(?![0-9A-Za-z])/

const named = (model: AgentModelOption, isSelected: boolean): NamedModel => {
  const provider = model.id.includes("/") ? model.id.slice(0, model.id.indexOf("/")) : ""
  const suffix = ` (${provider})`
  let name = provider && model.label.endsWith(suffix) ? model.label.slice(0, -suffix.length) : model.label
  const match = VERSION.exec(name)
  const version = match ? match[1]!.split(/[.-]/).map(Number) : []
  if (match) {
    const start = match.index + match[0].length - match[1]!.length
    name = name.slice(0, start) + name.slice(start + match[1]!.length)
  }
  const family = name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => /\p{L}/u.test(word))
  return { model, isSelected, provider, family, version }
}

const isOlder = (left: readonly number[], right: readonly number[]) => {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const [a, b] = [left[index], right[index]]
    if (a === b) continue
    return a === undefined || (b !== undefined && a < b)
  }
  return false
}
const isSame = <T>(left: readonly T[], right: readonly T[]) => left.length === right.length && left.every((part, index) => part === right[index])

/** `newer` is the later version of the same family, or the model `older` is a variant of. */
const replaces = (newer: NamedModel, older: NamedModel, isListedFirst: boolean) => {
  if (newer.provider !== older.provider || newer.version.length === 0 || older.version.length === 0) return false
  const sameVersion = isSame(newer.version, older.version)
  if (isSame(newer.family, older.family)) return sameVersion ? isListedFirst : isOlder(older.version, newer.version)
  return sameVersion && newer.family.length < older.family.length && newer.family.every((word, index) => word === older.family[index])
}

/**
 * The models as the menus list them, each by name alone: the current ones, and
 * the rest under "More models". The newest version of each family is current,
 * and so is the default; a variant of another model in the list ("Sol Fast"
 * next to "Sol") is not. A short list shows whole.
 */
export const agentModelMenu = (
  models: readonly AgentModelOption[],
  { defaultId, selected }: { defaultId?: string | undefined; selected?: string | undefined },
): { readonly current: readonly AgentModelRow[]; readonly more: readonly AgentModelRow[] } => {
  const rows: NamedModel[] = []
  for (const model of models) {
    const row = named(model, model.id === selected)
    // Claude lists its default model twice, as the default and by itself: they are one row, the default's.
    const twin = row.provider
      ? undefined
      : rows.find((other) => other.model.label === model.label && !other.provider && (model.id === defaultId || other.model.id === defaultId))
    if (!twin) rows.push(row)
    else {
      if (model.id === defaultId) twin.model = model
      if (row.isSelected) twin.isSelected = true
    }
  }
  const shown = ({ model, provider, isSelected }: NamedModel): AgentModelRow => ({
    id: model.id,
    title: provider && rows.some((other) => other.model.label === model.label && other.provider !== provider) ? `${model.label} (${provider})` : model.label,
    isDefault: model.id === defaultId && !model.label.toLowerCase().startsWith("default"),
    isSelected,
  })
  if (rows.length <= SHORT_LIST) return { current: rows.map(shown), more: [] }
  const isCurrent = (row: NamedModel, index: number) => row.model.id === defaultId || !rows.some((other, at) => replaces(other, row, at < index))
  return { current: rows.filter(isCurrent).map(shown), more: rows.filter((row, index) => !isCurrent(row, index)).map(shown) }
}

// ---- Usage -------------------------------------------------------------------------------

/** How much of something is used. */
export type AgentMeter = {
  readonly id: string
  readonly title: string
  /** 0 to 100. */
  readonly percent: number
  /** When it starts again, or how much of how much. */
  readonly detail?: string
}

/** "850", "439k", "1.2M" */
export const tokensText = (tokens: number): string =>
  tokens < 1_000 ? String(tokens) : tokens < 1_000_000 ? `${Math.floor(tokens / 1_000)}k` : `${Number((tokens / 1_000_000).toFixed(1))}M`

/** "Resets at 2:30 PM" today, "Resets Tue 9:30 AM" this week, else "Resets Oct 14". */
export const resetText = (at: Date, now: Date, locale?: string): string => {
  const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
  if (at.toDateString() === now.toDateString()) return `Resets at ${time}`
  if (at.getTime() - now.getTime() < 6 * 86_400_000) return `Resets ${at.toLocaleDateString(locale, { weekday: "short" })} ${time}`
  return `Resets ${at.toLocaleDateString(locale, { month: "short", day: "numeric" })}`
}

/** A limit's numbers, which Inline's bridge carries in the item's ID; undefined for every other item. */
export const agentLimit = ({ id, label }: AgentSettingItem, now: Date, locale?: string): AgentMeter | undefined => {
  const [name, , used, resets] = id.split(":")
  if (name !== AGENT_SETTING.usageWindow || !/^-?\d+$/.test(used ?? "") || !/^\d+$/.test(resets ?? "")) return undefined
  const at = new Date(Number(resets) * 1_000)
  return {
    id,
    title: label ?? "Limit",
    percent: Math.min(100, Math.max(0, Number(used))),
    ...(at > now ? { detail: resetText(at, now, locale) } : {}),
  }
}

/** How full the chat's context is, from the item's ID; undefined for every other item. */
export const agentContext = ({ id }: AgentSettingItem): (AgentMeter & { readonly detail: string }) | undefined => {
  const parts = id.split(":")
  const [used, size] = [Number(parts[1]), Number(parts[2])]
  if (parts.length !== 3 || parts[0] !== AGENT_SETTING.context || !(used >= 0) || !(size > 0)) return undefined
  return { id, title: "Context window", percent: Math.round(Math.min(1, used / size) * 100), detail: `${tokensText(used)} / ${tokensText(size)}` }
}

export type AgentUsage = {
  readonly limits: readonly AgentMeter[]
  readonly context?: AgentMeter & { readonly detail: string }
  /** What an older bridge says in one line. */
  readonly summary?: string
}

export const agentUsage = (settings: AgentSettingsResource, now: Date, locale?: string): AgentUsage => {
  const items = (settings.sections ?? []).flatMap((section) => section.items)
  const context = items.map(agentContext).find((meter) => meter !== undefined)
  const summary = agentItem(settings, AGENT_SETTING.usage)?.description
  return { limits: items.flatMap((item) => agentLimit(item, now, locale) ?? []), ...(context ? { context } : {}), ...(summary ? { summary } : {}) }
}

// ---- All of an agent's settings, in groups -----------------------------------------------------

export type AgentSettingRow = {
  readonly id: string
  readonly label: string
  readonly description?: string
  /** Why it cannot be changed. */
  readonly locked?: string
} & (
  | { readonly kind: "model"; readonly pick: AgentModel }
  | { readonly kind: "pick"; readonly pick: AgentPick & Pick<AgentReasoning, "automatic"> }
  | { readonly kind: "toggle"; readonly value: boolean; readonly disabled: boolean }
  | { readonly kind: "info"; readonly text: string; readonly tone?: "success" | "warning" | "error" }
  | { readonly kind: "button"; readonly disabled: boolean }
  /** `button`: the item to press beside it (Compact, beside the context it frees). */
  | { readonly kind: "meter"; readonly meter: AgentMeter; readonly button?: { readonly id: string; readonly label: string; readonly description?: string; readonly disabled: boolean } }
)

export type AgentSettingGroup = { readonly id: string; readonly title?: string; readonly description?: string; readonly rows: readonly AgentSettingRow[] }

const described = ({ description }: { readonly description?: string }) => (description ? { description } : {})

const rowOf = (settings: AgentSettingsResource, setup: AgentSetup, item: AgentSettingItem): AgentSettingRow => {
  const { control, disabled = false, disabledReason, id, label = "" } = item
  const base = { id, label, ...described(item), ...(disabled && disabledReason ? { locked: disabledReason } : {}) }
  switch (control.kind) {
    case "toggle":
      return { ...base, kind: "toggle", value: control.value, disabled }
    case "button":
      return { ...base, kind: "button", disabled }
    case "info":
      return { ...base, kind: "info", text: control.text, ...(control.tone ? { tone: control.tone } : {}) }
    case "folder":
      return { ...base, kind: "pick", pick: folderOf(settings)! }
    case "select": {
      if (id === AGENT_SETTING.model && setup.model) return { ...base, kind: "model", pick: setup.model }
      if (id === AGENT_SETTING.reasoning && setup.reasoning) return { ...base, kind: "pick", pick: setup.reasoning }
      const { value, options } = control
      const chosen = options.find((option) => option.id === value)
      const pick: AgentPick = {
        title: chosen?.label ?? value,
        selected: value,
        options: disabled ? [] : options.filter((option) => !option.disabled),
        choose: disabled ? none : (next) => (next === undefined || next === value ? undefined : { kind: "item", itemId: id, value: next }),
      }
      // What the choice means says more than what the setting is.
      return { ...base, ...(chosen?.description ? { description: chosen.description } : {}), kind: "pick", pick }
    }
  }
}

/**
 * Everything that can be set and seen, as Agent Settings lists it (Mac
 * `BotChatSettingsLayout`): a thread's own folder, model and level first, the
 * agent's own sections, then what is used. A reason that two or more settings
 * give for being locked is said once, as `note`.
 */
export const agentSettingGroups = (settings: AgentSettingsResource, botUserId: UserID, now: Date, locale?: string): { readonly groups: readonly AgentSettingGroup[]; readonly note?: string } => {
  const setup = agentSetup(settings, botUserId)
  const own: AgentSettingRow[] = []
  const shown = new Set<string>()
  if (ownThread(settings, botUserId)) {
    const { folder, model, reasoning } = setup
    if (folder) own.push({ id: "thread.folder", label: "Folder", ...(folder.detail ? { description: folder.detail } : {}), kind: "pick", pick: folder })
    if (model) own.push({ id: "thread.model", label: "Model", kind: "model", pick: model })
    if (reasoning) own.push({ id: "thread.reasoning", label: "Reasoning", kind: "pick", pick: reasoning })
    for (const id of [AGENT_SETTING.project, AGENT_SETTING.folder, AGENT_SETTING.model, AGENT_SETTING.reasoning]) shown.add(id)
  }
  const { context, limits, summary } = agentUsage(settings, now, locale)
  const compact = context && agentItem(settings, AGENT_SETTING.compact)
  if (compact) shown.add(compact.id)
  if (summary) shown.add(AGENT_SETTING.usage)
  const isUsage = (item: AgentSettingItem) => agentLimit(item, now) !== undefined || agentContext(item) !== undefined
  const sections = (settings.sections ?? []).flatMap(({ id, title, description, items }): AgentSettingGroup[] => {
    const rows = items.filter((item) => !shown.has(item.id) && !isUsage(item)).map((item) => rowOf(settings, setup, item))
    return rows.length > 0 ? [{ id, rows, ...(title ? { title } : {}), ...(description ? { description } : {}) }] : []
  })
  const usage: AgentSettingRow[] = [
    ...limits.map((meter): AgentSettingRow => ({ id: meter.id, label: meter.title, kind: "meter", meter })),
    ...(context
      ? [
          {
            id: context.id,
            label: context.title,
            kind: "meter" as const,
            meter: context,
            ...(compact ? { button: { id: compact.id, label: "Compact", ...described(compact), disabled: compact.disabled === true } } : {}),
          },
        ]
      : []),
    ...(summary ? [{ id: AGENT_SETTING.usage, label: "Usage", kind: "info" as const, text: summary }] : []),
  ]
  // The thread's own choices open the agent's section.
  const agentSection = sections.findIndex(({ id }) => id === "agent")
  const groups = own.length === 0 ? sections : agentSection < 0 ? [{ id: "agent", title: "Agent", rows: own }, ...sections] : sections.map((group, index) => (index === agentSection ? { ...group, rows: [...own, ...group.rows] } : group))
  const reasons = groups.flatMap(({ rows }) => rows.flatMap(({ locked }) => locked ?? []))
  const note = reasons.find((reason) => reasons.filter((other) => other === reason).length > 1)
  return {
    groups: [
      ...groups.map((group) => ({
        ...group,
        rows: group.rows.map((row): AgentSettingRow => {
          if (row.locked === undefined || row.locked !== note) return row
          const { locked: _said, ...rest } = row
          return rest as AgentSettingRow
        }),
      })),
      ...(usage.length > 0 ? [{ id: "account.usage", title: "Usage", rows: usage }] : []),
    ],
    ...(note ? { note } : {}),
  }
}

// ---- Detailed or Friendly -------------------------------------------------------------------------

export const agentOutputs: readonly { readonly mode: AgentOutputMode; readonly label: string; readonly description: string }[] = [
  { mode: "detailed", label: "Detailed", description: "Every step the agent takes, with tool calls you can expand." },
  { mode: "friendly", label: "Friendly", description: "Only short updates and the final answer." },
]

// ---- An agent that waits ----------------------------------------------------------------------------

const waitingWords: Record<NonNullable<AgentWork["waitingFor"]>, (name: string, detail: string) => string> = {
  approval: (name) => `${name} is waiting for your approval`,
  answer: (name) => `${name} is waiting for your answer`,
  setup: (name) => `${name} needs to be set up`,
  limit: (name, detail) => `${name} reached its usage limit${detail && ` · ${detail}`}`,
}

/** What an agent at work in the chat needs from the reader before it goes on, and the message that asks for it. */
export const agentWaitsFor = (work: readonly AgentWork[], reader: UserID, nameOf: (botUserId: UserID) => string): { readonly text: string; readonly messageId?: MessageID } | undefined => {
  for (const { attention, botUserId, detail = "", state, waitingFor } of work) {
    if (state !== "waiting" || !waitingFor) continue
    if (attention && attention.userIds.length > 0 && !attention.userIds.includes(reader)) continue
    return { text: waitingWords[waitingFor](nameOf(botUserId), detail), ...(attention?.messageId ? { messageId: attention.messageId } : {}) }
  }
  return undefined
}
