# Hermes private seams

`hermes plugins validate` (catalog rule 9) flags imports of undocumented Hermes
internals. This file lists the ones the Inline plugin still uses, why, what
breaks without them, and the public API to ask upstream for (drafts ready to
file on NousResearch/hermes-agent).

Every seam is guarded. When one is missing or changes shape,
`_hermes_seam_unavailable` in `plugin/inline/adapter.py` logs
`[inline] Hermes internal <seam> is unavailable (...)` once per process and the
one dependent feature degrades. Message delivery never depends on a seam.

## Public surfaces already used

- Display defaults: `display_tier` + `display_overrides` on `ctx.register_platform` (`_display_registration_fields`).
- Skills: `tools.skills_tool.find_all_skills` / `sort_skills`.
- Runner: `BasePlatformAdapter.gateway_runner`; config: `hermes_cli.config.load_config_readonly()` and the `hermes_cli.config` env/config helpers.
- Session model read: `get_session_model_settings` / `list_session_model_picker_providers` on `BasePlatformAdapter`.
- Approvals: the `_send_exec_approval_prompt` hook; taps resolve through `resolve_gateway_approval_card`, after the `gateway.approval_actor` refusal helpers (`_host_refusal`) when present.
- Clarify and URL safety: `tools.clarify_gateway`, `tools.url_safety.is_safe_url` (public in Hermes 1.0; forwarding shims to `approval.*` / `utils.*` there).
- Slash confirm: `approval.slash_confirm.resolve` (public in Hermes 1.0), falling back to `tools.slash_confirm` on older hosts.

## Legacy-host fallbacks (no upstream ask)

The plugin supports `requires_hermes: ">=0.21.3"` (`plugin/inline/plugin.yaml`).
These private paths run only on hosts older than the public API; drop each when
the minimum host includes it.

- `_install_inline_display_defaults`: `gateway.display_config._PLATFORM_DEFAULTS`, for hosts without `PlatformEntry.display_overrides`. Missing: generic display defaults.
- `_inline_skill_catalog`: `tools.skills_tool._find_all_skills` / `_sort_skills`, for hosts < 0.22.5. Missing: skill catalog sync fails with a warning.
- Agent settings model read: `GatewayRunner._session_model_overrides` and `hermes_cli.model_switch_providers.list_picker_providers`, for hosts < 0.23.2. Missing: the sheet shows the configured default model.

## Upstream seams to request

### 1. Gateway command menu for plugin platforms

- Uses: `hermes_cli.commands_platforms.telegram_menu_commands(max_commands=)`, to publish Hermes' slash-command menu to Inline's command picker.
- Without it: the menu shows only Inline's own commands.

> **Plugin platforms need the gateway command menu.** Could Hermes expose a
> platform-neutral, documented `gateway_menu_commands(max_commands) ->
> (list[(name, description)], hidden_count)` (or a `ctx` accessor) covering
> core, plugin and skill commands?

### 2. Plugin slash-command lookup

- Uses: `hermes_cli.plugins.get_plugin_commands()`. Inline command names allow only underscores; the adapter rewrites `/inline_sync` to `/inline-sync` only for registered plugin commands.
- Without it: hyphenated plugin commands must be typed with hyphens.

> **Read-only registry of plugin slash commands.** A documented
> `ctx.plugin_commands()` (names only) or a gateway-side normalization hook for
> platforms that forbid `-` in command names.

### 3. Slash-command access policy

- Uses: `gateway.slash_access.policy_from_extra(extra, scope).can_run(user_id, command)` (`_slash_access_policy`), so changing reply-thread mode in the settings sheet follows the same admin lists as `/threads`.
- Without it: fails closed; group reply-thread settings lock, a DM owner can still change their own.

> **Expose slash-command access checks to adapters.** A public
> `BasePlatformAdapter.can_run_command(user_id, chat_type, command)`.

### 4. Session model and reasoning settings

- Uses: `GatewayRunner._session_key_for_source`, `_resolve_session_reasoning_config`, `_handle_model_command`, `_apply_reasoning_selection`, `_resident_agent_for` (its `context_compressor` token counts). The agent settings sheet shows and changes model and reasoning effort like `/model` and `/reasoning`.
- Without it: the sheet hides the model, reasoning and context-window rows; switching reports unavailable.

> **Session settings API for platform adapters.** E.g.
> `runner.session_settings(source) -> {session_key, model, provider, reasoning}`,
> `runner.set_session_model(source, provider, model, scope="session"|"global")`,
> `runner.set_session_reasoning(source, effort)`. Today plugins call private
> runner methods and synthesize `/model` command text.

### 5. Model picker presentation helpers

- Uses: `hermes_cli.models_catalog_static.PROVIDER_GROUPS` / `group_providers`, `hermes_cli.providers.get_label`, `hermes_cli.model_cost_guard.expensive_model_warning`, so `/model` renders as native buttons with Telegram/Discord grouping, labels and expensive-model confirmation.
- Without them: providers list ungrouped by slug and the expensive-model confirmation is skipped.

> **Document the model-picker helpers.** Promote these names to the public list
> (or one `model_picker` helper module).

### 6. Parent-aware authorization for child chats

- Uses: `GatewayRunner._is_user_authorized_for_source(source)`. The adapter authorization callback `(user_id, chat_type, chat_id, *, is_bot, thread_id)` drops `parent_chat_id`, which reply threads need for parent-routed profiles.
- Without it: credentialed side effects in reply threads fail closed.

> **Pass `parent_chat_id` through the adapter authorization check.** Forward
> `parent_chat_id` (or a full `SessionSource`) in `_is_sender_authorized`.

### 7. Slash-confirm resolution from native buttons (done upstream in Hermes 1.0)

- Hermes 1.0 published `approval.slash_confirm:resolve`; the adapter imports it first and keeps `tools.slash_confirm` only for older hosts.
- Still open: the plugin's own `tools.py` makes `plugin_validate_private_imports` treat `from tools import x` as local, so the validator misses the fallback import.

### 8. Plugin load diagnostics for `hermes inline status`

- Uses (`plugin/inline/cli.py`): `hermes_cli.plugins.get_plugin_manager()` and its `_plugins`, plus optional `hermes_cli.plugin_compat.plugin_hits` (gone in Hermes 1.0, which keeps only updater stubs there), so `hermes inline status --json` attests that this exact install loaded and registered its tools.
- Without it: status reports `loader_unavailable` (inconclusive), never success.

> **Read-only plugin load status.** A documented
> `hermes_cli.plugins.plugin_status(name) -> {path, enabled, error,
> tools_registered, deprecated_imports}`.

### 9. Cron delivery metadata across transports

- Uses: only the public adapter `send(..., metadata=...)`. `_with_cron_mention` applies `cron_mention_prefix` when metadata has `job_id` and `notify` is not false.
- Gap: `cron.scheduler_delivery` passes `job_id` on live text but only `notify` on media, and `standalone_sender_fn` takes no delivery metadata (including live-to-standalone fallback). `notify` alone also marks ordinary final replies.
- Effect: only scheduled gateway text gets the mention prefix.

> **Preserve cron identity on every delivery transport.** Pass optional delivery
> metadata (`job_id`, `notify`, and a first-payload marker) through live media
> and standalone plugin callbacks, forwarding the new keyword only when the
> callback supports it. The first-payload marker lets adapters mention once for
> a media-only post or chunked standalone send. Cover normal-send, muted-cron,
> media-only, chunking and standalone-fallback cases in host contract tests.
