/** An agent's settings for tests: what a bridge sends for a chat, with only what a test changes to write. */
import { AGENT_DEFAULT_VALUE, AGENT_SETTING, type AgentOption, type AgentSettingItem, type AgentSettingsResource } from "@inline/core-protocol"

const usual: AgentOption = { id: AGENT_DEFAULT_VALUE, label: "Default" }
const levels: AgentOption[] = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
]
const models = [
  { id: "opus", label: "Opus 5.6", defaultReasoningId: "high" },
  { id: "haiku", label: "Haiku 5.5", defaultReasoningId: "low" },
  { id: "old", label: "Opus 4.8" },
]

export const select = (id: string, label: string, value: string, options: AgentOption[], more: Partial<AgentSettingItem> = {}): AgentSettingItem => ({ id, label, control: { kind: "select", value, options }, ...more })

export const agentSettings = (change: Partial<AgentSettingsResource> = {}, more: AgentSettingItem[] = []): AgentSettingsResource => ({
  kind: "agentSettings",
  catalog: { models, defaultModelId: "opus", reasoning: levels },
  sections: [
    {
      id: "agent",
      title: "Agent",
      items: [
        select(AGENT_SETTING.model, "Model", "opus", [usual, ...models]),
        select(AGENT_SETTING.reasoning, "Reasoning", "high", [usual, ...levels]),
        select(AGENT_SETTING.permissions, "Permissions", "auto", [
          { id: "auto", label: "Auto", description: "Asks about what matters." },
          { id: "bypassPermissions", label: "Full access" },
        ]),
        ...more,
      ],
    },
  ],
  pending: [],
  loading: false,
  output: { offered: true },
  owner: true,
  manages: true,
  reportsUsage: true,
  folderOpen: true,
  defaultsByName: false,
  ...change,
})
