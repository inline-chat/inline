import type { AnyAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/channel-entry-contract"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { createInlineMessageTools } from "./inline/message-tools.js"
import { createInlineMembersTool } from "./inline/members-tool.js"
import { createInlineParentContextTool } from "./inline/parent-context-tool.js"
import { sanitizeInlineOutgoingText } from "./inline/message-formatting.js"
import { sanitizeInlineVisibleText } from "./inline/outbound-sanitize.js"
import { createInlineBotAvatarTool } from "./inline/bot-avatar-tool.js"
import { createInlineProfileTool } from "./inline/profile-tool.js"
import { createInlineBotCommandsTool } from "./inline/bot-commands-tool.js"
import { createInlineAgentsTool } from "./inline/agents-tool.js"
import { createInlineFollowTool } from "./inline/follow-tool.js"
import { createInlineReplyThreadsTool } from "./inline/reply-threads-tool.js"
import { syncInlineCatalogs } from "./inline/catalog-sync.js"
import { createInlineFollowCommands } from "./inline/follow-command.js"
import { createInlineMaintenanceCommands } from "./inline/maintenance-command.js"
import { createInlineThreadReplyCommand } from "./inline/threadreply-command.js"
import { createInlineUpdateCommand } from "./inline/update-command.js"
import { registerInlineWidgetPresenter } from "./inline/widget-presenter.js"

export function registerInlinePluginFull(api: OpenClawPluginApi): void {
  api.registerTool((ctx) => createInlineMembersTool(ctx) as AnyAgentTool, {
    names: ["inline_members"],
  })
  api.registerTool((ctx) => createInlineProfileTool(ctx) as AnyAgentTool, {
    names: ["inline_update_profile"],
  })
  api.registerTool((ctx) => createInlineBotAvatarTool(ctx) as AnyAgentTool, {
    names: ["inline_bot_avatar"],
  })
  api.registerTool((ctx) => createInlineBotCommandsTool(ctx) as AnyAgentTool, {
    names: ["inline_bot_commands"],
  })
  api.registerTool((ctx) => createInlineAgentsTool(ctx) as AnyAgentTool, {
    names: ["inline_agents"],
  })
  api.registerTool((ctx) => createInlineMessageTools(ctx) as AnyAgentTool[], {
    names: ["inline_nudge", "inline_forward", "inline_bot_presence"],
  })
  api.registerTool((ctx) => createInlineParentContextTool(ctx) as AnyAgentTool, {
    names: ["inline_parent_context"],
  })
  api.registerTool((ctx) => createInlineFollowTool(ctx) as AnyAgentTool, {
    names: ["inline_follow"],
  })
  api.registerTool((ctx) => createInlineReplyThreadsTool(ctx, api.runtime.config) as AnyAgentTool, {
    names: ["inline_reply_threads"],
  })
  // OpenClaw's show_widget posts an Inline widget message in the current chat.
  registerInlineWidgetPresenter(api)
  const registerCommand = (api as { registerCommand?: OpenClawPluginApi["registerCommand"] })
    .registerCommand
  if (typeof registerCommand === "function") {
    registerCommand(createInlineThreadReplyCommand(api))
    for (const command of createInlineFollowCommands(api)) {
      registerCommand(command)
    }
    registerCommand(createInlineUpdateCommand(api))
    for (const command of createInlineMaintenanceCommands(api)) {
      registerCommand(command)
    }
  }
  api.on("message_sending", (event, ctx) => {
    if (ctx.channelId !== "inline") return
    const visible = sanitizeInlineVisibleText(event.content)
    if (visible.shouldSkip) {
      return {
        content: "",
        cancel: true,
        cancelReason: "suppressed_internal_context",
      }
    }
    const content = sanitizeInlineOutgoingText(visible.text)
    if (content === event.content) return
    return { content }
  })
  api.on("gateway_start", async (_event, ctx) => {
    await syncInlineCatalogs({
      cfg: ctx.config ?? api.config,
      logger: api.logger,
      reason: "gateway_start",
    })
  })
  api.on("skill_changed", async () => {
    await syncInlineCatalogs({
      // Changing channels.inline doesn't register the plugin again, so
      // api.config can name old accounts and tokens here.
      cfg: api.runtime.config.current() as OpenClawConfig,
      logger: api.logger,
      reason: "skill_changed",
    })
  })
}
