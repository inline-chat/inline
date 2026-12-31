/**
 * The row under the editor while a draft goes to a coding agent (Mac
 * `ComposeAgentChainBar`): the agent and its folder at the leading edge; how
 * full its context is, model, reasoning and permissions at the trailing one.
 * A choice counts for this agent in this chat, from the next message on.
 */

import { userAvatarSeed, userDisplayName } from "@inline/chat-ui"
import type { UserRow } from "@inline/core-protocol"
import { attach, createModel } from "@inline/reactive/solid"
import { TooltipController, type ContextMenuController } from "@inline/ui"
import { Avatar, IconButton, keepFocus, MenuContent, PopoverContent, sx, TooltipContent } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import { radius } from "@inline/ui/tokens/radius.stylex"
import { space } from "@inline/ui/tokens/space.stylex"
import { agentUsage, type AccountSession, type AgentPick } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import type { JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { canReach, type AgentControls, type AgentControlsState } from "./agent-controls"
import { AgentUsageList } from "./AgentUsage"

export function AgentControlsRow(props: { controls: AgentControls; session: AccountSession; focusComposer: () => void }) {
  return <Show when={props.controls.shown.get()}>{(state) => <Row {...props} state={state()} />}</Show>
}

function Row(props: { controls: AgentControls; session: AccountSession; focusComposer: () => void; state: AgentControlsState }) {
  const controls = props.controls
  const setup = () => props.state.setup
  const agent = () => props.session.client.store.row("user", props.state.botUserId).get() as UserRow | undefined
  const name = () => agent()?.firstName || "Agent"
  const usage = () => agentUsage(props.state.settings, new Date())
  const context = () => usage().context
  const online = () => canReach(props.session)
  return (
    <div
      ref={attach(controls.menu.target)}
      role="group"
      aria-label={`${name()}: agent controls`}
      onMouseDown={(event) => {
        // The row belongs to the field: a press beside its controls puts the caret there.
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        props.focusComposer()
      }}
      {...stylex.attrs(styles.row)}
    >
      <Hint title={agent() ? userDisplayName(agent()!) : name()} description="Gets this message and these settings. Start your message with another agent’s mention to switch.">
        {(trigger) => (
          <span ref={trigger} role="img" aria-label={`Agent: ${name()}`} {...stylex.attrs(styles.agent)}>
            <Show when={agent()}>
              {(user) => <Avatar name={userDisplayName(user())} seed={userAvatarSeed(user())} src={user().photoUrl} transparent={user().photoTransparent} size="mini" />}
            </Show>
          </span>
        )}
      </Hint>
      <Show when={setup().folder}>
        {(folder) => (
          <Pill
            name="Folder"
            pick={folder()}
            menu={controls.folder}
            online={online()}
            icon={<FolderIcon />}
            shrinks
            leaves
            description={folder().options.length > 0 ? "Choose the folder for this thread." : [folder().detail, folder().locked].filter(Boolean).join(". ") || "The folder this agent works in."}
          />
        )}
      </Show>
      <span {...stylex.attrs(styles.spacer)} />
      <Show when={props.state.settings.reportsUsage}>
        <IconButton
          label={context() ? `Context window: ${context()!.percent}% full` : "Usage"}
          description={context() ? `${context()!.detail} tokens used` : undefined}
          icon={<Ring percent={context()?.percent ?? 0} />}
          part={controls.usage.trigger}
          style={styles.ring}
        />
        <PopoverContent controller={controls.usage} style={styles.usage}>
          <p {...stylex.attrs(styles.usageTitle)}>Usage limits · {name()}</p>
          <AgentUsageList usage={usage()} name={name()} loading={props.state.settings.loading} />
        </PopoverContent>
      </Show>
      <Show when={setup().model}>
        {(model) => <Pill name="Model" pick={model()} menu={controls.model} online={online()} description="Choose the provider model for this thread only." />}
      </Show>
      <Show when={setup().reasoning}>
        {(reasoning) => (
          <Pill
            name="Reasoning"
            pick={reasoning()}
            menu={controls.reasoning}
            online={online()}
            // A level that is not known has no word to show, only its picture.
            icon={reasoning().known ? undefined : <ReasoningIcon />}
            wordless={!reasoning().known}
            description="Choose reasoning effort for this thread from the next message on."
          />
        )}
      </Show>
      <Show when={setup().permissions}>
        {(permissions) => (
          <Pill
            name="Permissions"
            pick={permissions()}
            menu={controls.permissions}
            online={online()}
            icon={<PermissionIcon value={permissions().selected} />}
            shrinks
            description={`What ${name()} may do without asking. New threads start with your last choice.`}
          />
        )}
      </Show>
      <MenuContent menu={controls.menu.menu} />
    </div>
  )
}

/** One setting as a word with its menu; plain text where nothing can be chosen. `shrinks`: only its picture in a narrow composer; `leaves`: not even that in a tight one. */
function Pill(props: {
  name: string
  pick: AgentPick
  menu: ContextMenuController
  online: boolean
  description: string
  icon?: JSX.Element
  shrinks?: boolean
  leaves?: boolean
  wordless?: boolean
}) {
  const open = () => props.pick.options.length > 0
  const body = () => (
    <>
      {props.icon}
      <Show when={!props.wordless}>
        <span dir="auto" {...sx(styles.word, props.shrinks && styles.wordAway)}>
          {props.pick.title}
        </span>
      </Show>
    </>
  )
  return (
    <>
      <Hint title={props.name} description={props.online ? props.description : "Can be changed once you’re back online."}>
        {(trigger) => (
          <Show
            when={open()}
            fallback={
              <span ref={trigger} role="img" aria-label={`${props.name}: ${props.pick.title}`} {...sx(styles.pill, props.leaves && styles.away)}>
                {body()}
              </span>
            }
          >
            <button
              ref={trigger}
              type="button"
              aria-label={`${props.name}: ${props.pick.title}`}
              aria-haspopup="menu"
              aria-disabled={props.online ? undefined : "true"}
              onMouseDown={keepFocus}
              onClick={(event) => {
                if (props.online) props.menu.toggleFrom(event.currentTarget, { keyboard: event.detail === 0 })
              }}
              {...sx(styles.pill, styles.button, !props.online && styles.off, props.leaves && styles.away)}
            >
              {body()}
            </button>
          </Show>
        )}
      </Hint>
      <MenuContent menu={props.menu.menu} />
    </>
  )
}

/** What something is, and below it what it does, beside the pointer or the focus. */
function Hint(props: { title: string; description: string; children: (trigger: (element: HTMLElement) => void) => JSX.Element }) {
  const tooltip = createModel(() => new TooltipController())
  return (
    <>
      {props.children(attach(tooltip.trigger))}
      <TooltipContent controller={tooltip}>
        {props.title}
        <div {...stylex.attrs(styles.hint)}>{props.description}</div>
      </TooltipContent>
    </>
  )
}

/** How full something is, as a circle that closes. */
function Ring(props: { percent: number }) {
  const length = 2 * Math.PI * 5
  return (
    <svg aria-hidden="true" width={12} height={12} viewBox="0 0 12 12" fill="none" stroke-width={2} {...sx(styles.track, props.percent >= 90 && styles.trackFull)}>
      <circle cx="6" cy="6" r="5" stroke="currentColor" opacity="0.25" />
      <circle
        cx="6"
        cy="6"
        r="5"
        stroke="currentColor"
        stroke-linecap="round"
        stroke-dasharray={`${(length * Math.min(100, props.percent)) / 100} ${length}`}
        transform="rotate(-90 6 6)"
        visibility={props.percent > 0 ? "visible" : "hidden"}
      />
    </svg>
  )
}

function Icon(props: { children: JSX.Element }) {
  return (
    <svg aria-hidden="true" width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={1.5} stroke-linecap="round" stroke-linejoin="round" {...stylex.attrs(styles.icon)}>
      {props.children}
    </svg>
  )
}

export const FolderIcon = () => (
  <Icon>
    <path d="M1.8 12V4.4c0-.8.6-1.4 1.4-1.4h2.6c.4 0 .8.2 1 .5l.9 1.2h5.1c.8 0 1.4.6 1.4 1.4V12c0 .8-.6 1.4-1.4 1.4H3.2c-.8 0-1.4-.6-1.4-1.4Z" />
  </Icon>
)

const ReasoningIcon = () => (
  <Icon>
    <path d="M5.8 12.2a4.6 4.6 0 1 1 4.4 0v.9H5.8v-.9ZM6.4 15h3.2" />
  </Icon>
)

/** A shield: with a check when the agent decides by itself, struck through when it never asks. */
export const PermissionIcon = (props: { value: string | undefined }) => (
  <Icon>
    <path d="M8 1.7 13 3.5v4c0 3.2-2 5.6-5 6.8-3-1.2-5-3.6-5-6.8v-4L8 1.7Z" />
    <Show when={props.value === "auto"}>
      <path d="m5.8 7.9 1.6 1.6 2.9-3.2" />
    </Show>
    <Show when={props.value === "bypassPermissions" || props.value === ":danger-full-access"}>
      <path d="M2 2l12 12" />
    </Show>
  </Icon>
)

const TOUCH = "@media (pointer: coarse)"
/** Too narrow for every word: the folder and the permissions show their pictures. */
const NARROW = "@container (max-width: 379px)"
/** A phone's composer beside its buttons: the folder and the usage are left to Agent Settings. */
const TIGHT = "@container (max-width: 259px)"

const styles = stylex.create({
  row: {
    display: "flex",
    alignItems: "center",
    gap: "2px",
    minBlockSize: { default: "28px", [TOUCH]: "40px" },
    paddingInlineStart: "6px",
    paddingInlineEnd: "8px",
    paddingBlockEnd: "2px",
    containerType: "inline-size",
    cursor: "text",
  },
  agent: { display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, inlineSize: "24px", blockSize: "24px", cursor: "default" },
  spacer: { flexGrow: 1, pointerEvents: "none" },
  pill: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    boxSizing: "border-box",
    minInlineSize: 0,
    maxInlineSize: "128px",
    blockSize: { default: "24px", [TOUCH]: "36px" },
    paddingInline: { default: "8px", [NARROW]: "6px" },
    borderStyle: "none",
    borderRadius: radius.pill,
    backgroundColor: "transparent",
    color: color.secondaryLabel,
    fontFamily: font.familySystem,
    fontSize: { default: "11.5px", [TOUCH]: "13px" },
    fontWeight: font.weightMedium,
    lineHeight: 1,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
  },
  button: {
    backgroundColor: { default: "transparent", ":hover": color.controlHover, ":active": color.controlPressed },
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
    outlineColor: color.focusRing,
    WebkitTapHighlightColor: "transparent",
  },
  off: { opacity: 0.45, backgroundColor: "transparent" },
  word: { overflow: "hidden", textOverflow: "ellipsis", lineHeight: 1.4 },
  wordAway: { display: { default: "inline", [NARROW]: "none" } },
  away: { display: { default: "inline-flex", [TIGHT]: "none" } },
  icon: { flexShrink: 0 },
  ring: { display: { default: "inline-flex", [TIGHT]: "none" }, inlineSize: { default: "24px", [TOUCH]: "36px" }, blockSize: { default: "24px", [TOUCH]: "36px" }, flexShrink: 0, borderRadius: radius.pill, color: color.secondaryLabel },
  track: { display: "block" },
  trackFull: { color: color.orange },
  hint: { color: color.secondaryLabel },
  usage: { boxSizing: "border-box", inlineSize: "300px", maxInlineSize: "calc(100vw - 24px)", padding: "14px", cursor: "default" },
  usageTitle: { margin: 0, marginBlockEnd: space.lg, color: color.secondaryLabel, fontSize: font.sizeCallout },
})
