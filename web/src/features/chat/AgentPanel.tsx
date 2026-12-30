/**
 * Agent Settings, from the title strip (Mac `BotChatSettingsToolbarButton`):
 * whose settings these are, what a thread runs with, how the agent presents
 * its work, its own settings for the chat, and what is used of its limits.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { AgentSettingsResource, UserRow } from "@inline/core-protocol"
import type { UserID } from "@inline/ids"
import { Avatar, Button, ChevronDownIcon, IconButton, MenuContent, PopoverContent, Progress, SwitchButton, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { size } from "@inline/ui/tokens/size.stylex"
import { agentOutput, agentOutputs, agentSettingGroups, type AccountSession, type AgentSettingRow } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { canReach } from "./agent-controls"
import { outputTitle, type AgentPanel } from "./agent-panel"
import { AgentMeterRow } from "./AgentUsage"

export function AgentPanelButton(props: { panel: AgentPanel; session: AccountSession }) {
  const { popover } = props.panel
  return (
    <Show when={props.panel.agents.get().length > 0}>
      <IconButton label="Agent Settings" icon={<SlidersIcon />} size="small" part={popover.trigger} />
      <PopoverContent controller={popover} style={styles.panel}>
        <Show when={popover.isOpen.get() ? props.panel.selected.get() : undefined}>{(agent) => <Panel panel={props.panel} session={props.session} agent={agent()} />}</Show>
        <MenuContent menu={props.panel.menu.menu} />
      </PopoverContent>
    </Show>
  )
}

function Panel(props: { panel: AgentPanel; session: AccountSession; agent: UserID }) {
  const panel = props.panel
  const user = () => props.session.client.store.row("user", props.agent).get() as UserRow | undefined
  const name = () => user()?.firstName || "Agent"
  const settings = () => panel.settings.get()
  const online = () => canReach(props.session)
  return (
    <>
      <header {...stylex.attrs(styles.header)}>
        <Show when={user()}>
          {(row) => <Avatar name={userDisplayName(row())} seed={userAvatarSeed(row())} src={row().photoUrl} transparent={row().photoTransparent} size="medium" />}
        </Show>
        <h2 {...stylex.attrs(styles.name)}>
          <Show when={panel.agents.get().length > 1} fallback={<span dir="auto">{name()}</span>}>
            <button
              type="button"
              aria-label={`Settings of ${name()}, choose another agent`}
              aria-haspopup="menu"
              onClick={(event) => panel.toggleAgents(event.currentTarget, event.detail === 0)}
              {...stylex.attrs(styles.choice, styles.agentChoice)}
            >
              <span dir="auto">{name()}</span>
              <ChevronDownIcon size={10} />
            </button>
          </Show>
        </h2>
        <Show when={settings()?.loading} fallback={<IconButton label="Refresh" icon={<RefreshIcon />} size="small" disabled={!online()} onClick={() => panel.refresh(true)} />}>
          <span {...stylex.attrs(styles.asking)}>
            <Progress variant="spinner" label={`Asking ${name()}`} />
          </span>
        </Show>
      </header>
      <Show when={settings()}>{(current) => <Settings panel={panel} settings={current()} agent={props.agent} name={name()} online={online()} />}</Show>
    </>
  )
}

function Settings(props: { panel: AgentPanel; settings: AgentSettingsResource; agent: UserID; name: string; online: boolean }) {
  const listed = createMemo(() => agentSettingGroups(props.settings, props.agent, new Date()))
  const rowsById = createMemo(() => new Map(listed().groups.flatMap(({ rows }) => rows.map((row) => [row.id, row] as const))))
  const empty = () => listed().groups.length === 0 && !props.settings.output.offered
  return (
    <div {...stylex.attrs(styles.body)}>
      <Show when={props.online ? props.settings.problem : "Offline. These can be changed once you’re back online."}>
        {(problem) => (
          <div role="status" {...stylex.attrs(styles.problem)}>
            <span {...stylex.attrs(styles.problemText)}>{problem()}</span>
            <Show when={props.online}>
              <Button size="small" busy={props.settings.loading} onClick={() => props.panel.refresh(true)}>
                Retry
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.settings.output.offered}>
        <Group>
          <Row label="Output" description={agentOutputs.find(({ mode }) => mode === agentOutput(props.settings))!.description}>
            <Show when={props.settings.manages} fallback={<span {...stylex.attrs(styles.value)}>{outputTitle(props.settings)}</span>}>
              <ChoiceButton label="Output" title={outputTitle(props.settings)} online={props.online} onOpen={(button, keyboard) => props.panel.toggleOutputs(button, keyboard)} />
            </Show>
          </Row>
        </Group>
      </Show>
      {/* Keyed by what they are, so a setting keeps its element, and its focus, as the settings change. */}
      <For each={listed().groups.map(({ id }) => id)}>
        {(id) => {
          const group = () => listed().groups.find((entry) => entry.id === id)
          return (
            <Group title={group()?.title} description={group()?.description}>
              <For each={group()?.rows.map((row) => row.id) ?? []}>
                {(rowId) => <Show when={rowsById().get(rowId)}>{(row) => <SettingRow panel={props.panel} row={row()} online={props.online} pending={props.settings.pending.includes(rowId)} />}</Show>}
              </For>
            </Group>
          )
        }}
      </For>
      <Show when={listed().note}>{(note) => <p {...stylex.attrs(styles.note)}>{note()}</p>}</Show>
      <Show when={empty() && !props.settings.problem}>
        <p {...stylex.attrs(styles.note)}>{props.settings.loading ? `Asking ${props.name}…` : "This agent has no settings for this chat."}</p>
      </Show>
    </div>
  )
}

function Group(props: { title?: string | undefined; description?: string | undefined; children: JSX.Element }) {
  return (
    <section aria-label={props.title} {...stylex.attrs(styles.group)}>
      <Show when={props.title}>
        <h3 {...stylex.attrs(styles.groupTitle)}>{props.title}</h3>
      </Show>
      <Show when={props.description}>
        <p {...stylex.attrs(styles.quiet)}>{props.description}</p>
      </Show>
      {props.children}
    </section>
  )
}

function Row(props: { label: string; description?: string | undefined; children: JSX.Element }) {
  return (
    <div {...stylex.attrs(styles.row)}>
      <span {...stylex.attrs(styles.words)}>
        <span dir="auto">{props.label}</span>
        <Show when={props.description}>
          <span dir="auto" {...stylex.attrs(styles.quiet)}>
            {props.description}
          </span>
        </Show>
      </span>
      {props.children}
    </div>
  )
}

/** One setting with its control. What it is (a choice, a switch) is fixed for its ID. */
function SettingRow(props: { panel: AgentPanel; row: AgentSettingRow; online: boolean; pending: boolean }) {
  const description = () => props.row.locked ?? props.row.description
  const as = <K extends AgentSettingRow["kind"]>(kind: K) => (props.row.kind === kind ? (props.row as Extract<AgentSettingRow, { kind: K }>) : undefined)
  const pick = () => as("model") ?? as("pick")
  return (
    <Switch>
      <Match when={pick()}>
        {(row) => (
          <Row label={row().label} description={description()}>
            <Show when={row().pick.options.length > 0} fallback={<span dir="auto" {...stylex.attrs(styles.value)}>{row().pick.title}</span>}>
              <ChoiceButton label={row().label} title={row().pick.title} online={props.online} onOpen={(button, keyboard) => props.panel.toggleChoices(button, row().id, keyboard)} />
            </Show>
          </Row>
        )}
      </Match>
      <Match when={as("toggle")}>
        {(row) => (
          <Row label={row().label} description={description()}>
            <SwitchButton label={row().label} on={row().value} disabled={row().disabled || !props.online} onChange={(value) => props.panel.set(row().id, value)} />
          </Row>
        )}
      </Match>
      <Match when={as("info")}>
        {(row) => (
          <Row label={row().label} description={description()}>
            <span dir="auto" {...sx(styles.value, row().tone && tones[row().tone!])}>
              {row().text}
            </span>
          </Row>
        )}
      </Match>
      <Match when={as("button")}>
        {(row) => (
          <Row label={row().label} description={description()}>
            <Button size="small" disabled={row().disabled || !props.online} busy={props.pending} aria-label={row().label} onClick={() => props.panel.set(row().id)}>
              Run
            </Button>
          </Row>
        )}
      </Match>
      <Match when={as("meter")}>
        {(row) => (
          <div {...stylex.attrs(styles.meter)}>
            <AgentMeterRow meter={row().meter} />
            <Show when={row().button}>
              {(button) => (
                <Button size="small" disabled={button().disabled || !props.online} busy={props.pending} title={button().description} onClick={() => props.panel.set(button().id)} style={styles.meterButton}>
                  {button().label}
                </Button>
              )}
            </Show>
          </div>
        )}
      </Match>
    </Switch>
  )
}

function ChoiceButton(props: { label: string; title: string; online: boolean; onOpen: (button: Element, keyboard: boolean) => void }) {
  return (
    <button
      type="button"
      aria-label={`${props.label}: ${props.title}`}
      aria-haspopup="menu"
      disabled={!props.online}
      onClick={(event) => props.onOpen(event.currentTarget, event.detail === 0)}
      {...stylex.attrs(styles.choice)}
    >
      <span dir="auto" {...stylex.attrs(styles.choiceText)}>
        {props.title}
      </span>
      <ChevronDownIcon size={10} />
    </button>
  )
}

function SlidersIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linecap="round" aria-hidden="true">
      <path d="M2 4h6.2M12.3 4H14M2 8h1.7M7.8 8H14M2 12h5.2M11.3 12H14" />
      <circle cx="10.2" cy="4" r="1.8" />
      <circle cx="5.7" cy="8" r="1.8" />
      <circle cx="9.2" cy="12" r="1.8" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7L13.4 6M13.4 2.8V6h-3.2" />
    </svg>
  )
}

const styles = stylex.create({
  panel: {
    boxSizing: "border-box",
    display: { default: "none", ":popover-open": "flex" },
    flexDirection: "column",
    inlineSize: "340px",
    maxInlineSize: "calc(100vw - 24px)",
    maxBlockSize: "min(620px, calc(100dvh - 72px))",
    padding: 0,
    cursor: "default",
  },
  header: { display: "flex", alignItems: "center", gap: "8px", paddingBlock: "12px 8px", paddingInlineStart: "14px", paddingInlineEnd: "10px" },
  name: { flexGrow: 1, minInlineSize: 0, margin: 0, fontSize: font.sizeHeadline, fontWeight: font.weightSemibold },
  asking: { display: "flex", alignItems: "center", justifyContent: "center", inlineSize: size.controlSmall, blockSize: size.controlSmall },
  body: { display: "flex", flexDirection: "column", gap: "14px", minBlockSize: 0, overflowY: "auto", overscrollBehavior: "contain", paddingBlockEnd: "14px", paddingInline: "14px" },
  problem: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 10px", borderRadius: radius.control, backgroundColor: color.controlHover, fontSize: font.sizeCallout },
  problemText: { flexGrow: 1, minInlineSize: 0 },
  group: { display: "flex", flexDirection: "column", gap: "8px" },
  groupTitle: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeSubheadline, fontWeight: font.weightSemibold },
  row: { display: "flex", alignItems: "center", gap: "12px", minBlockSize: size.controlSmall, fontSize: font.sizeBody },
  // Each line starts where the interface does, whichever way its own text runs.
  words: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "1px", flexGrow: 1, minInlineSize: 0 },
  quiet: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeSubheadline, lineHeight: font.lineHeightBody },
  value: { flexShrink: 0, maxInlineSize: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: color.secondaryLabel },
  choice: {
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    flexShrink: 0,
    maxInlineSize: "180px",
    boxSizing: "border-box",
    blockSize: size.controlSmall,
    paddingInline: "8px",
    borderStyle: "none",
    borderRadius: radius.control,
    backgroundColor: { default: color.controlHover, ":hover": color.controlPressed },
    color: color.controlText,
    fontFamily: font.familySystem,
    fontSize: font.sizeCallout,
    opacity: { default: 1, ":disabled": 0.45 },
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: size.focusRingWidth,
    outlineColor: color.focusRing,
  },
  choiceText: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  agentChoice: { marginInlineStart: "-6px", paddingInline: "6px", backgroundColor: { default: "transparent", ":hover": color.controlHover }, fontSize: font.sizeHeadline, fontWeight: font.weightSemibold },
  meter: { display: "flex", flexDirection: "column", gap: "8px" },
  meterButton: { alignSelf: "flex-end" },
  note: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeSubheadline, lineHeight: font.lineHeightBody },
})

const tones = stylex.create({
  success: { color: color.green },
  warning: { color: color.orange },
  error: { color: color.red },
})
