"""Real Hermes host contract test; fake HTTP transport and deterministic reply handler.

No Hermes modules are stubbed. This is offline host integration, not live messaging
or an LLM-provider test. Run with an isolated HERMES_HOME containing the installed plugin.
"""
import asyncio
import importlib.util
import json
import os
import socket
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
try:
    import hermes_yaml as yaml
except ModuleNotFoundError as exc:
    if exc.name != "hermes_yaml":
        raise
    import yaml

home = Path(os.environ["HERMES_HOME"])
plugin = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else home / "plugins" / "inline"
manifest = yaml.safe_load((plugin / "plugin.yaml").read_text())
assert "inline" in manifest.get("provides_tools", []), "inline tool missing from plugin.yaml"
v1_adapter = int(str(manifest["version"]).split(".", 1)[0]) >= 1
active_typing_state = "working" if v1_adapter else "start"

# Older hosts retain the deprecated-import scanner. After the compat layer's
# removal, plugin_compat remains only as updater stubs; real loading below is
# the authoritative import check on those hosts.
if importlib.util.find_spec("hermes_cli.plugin_compat"):
    from hermes_cli import plugin_compat
    scan_plugin = getattr(plugin_compat, "scan_plugin", None)
    if scan_plugin is not None:
        hits = scan_plugin(plugin)
        assert not hits, f"deprecated Hermes imports: {hits}"
if importlib.util.find_spec("hermes_cli.plugin_validate"):
    # Validate from an empty HERMES_HOME. Hermes main (2a48d4163c) loads every
    # enabled plugin while listing built-in tools, so validating from this home,
    # where Inline is enabled, reports Inline's own tool as a built-in collision.
    import subprocess
    with tempfile.TemporaryDirectory() as empty_home:
        validation = subprocess.run(
            [sys.executable, "-c", (
                "import json, sys\n"
                "from hermes_cli.plugin_validate import validate_plugin_dir\n"
                "report = validate_plugin_dir(sys.argv[1])\n"
                "print(json.dumps(report.to_dict(), indent=2))\n"
                "sys.exit(0 if report.ok else 1)\n"
            ), str(plugin)],
            env={**os.environ, "HERMES_HOME": empty_home},
            capture_output=True, text=True, timeout=120,
        )
    print(validation.stdout)
    assert validation.returncode == 0, validation.stdout + validation.stderr

from hermes_cli.plugins import get_plugin_manager
from gateway.platform_registry import platform_registry
from gateway.config import PlatformConfig
from tools.registry import registry

manager = get_plugin_manager()
manager.discover_and_load()
# Platform registration can be deferred until the gateway asks for the adapter.
entry = platform_registry.get("inline")
assert entry is not None, "Hermes did not register Inline"
adapter = platform_registry.create_adapter("inline", PlatformConfig(
    enabled=True, token="offline-test-token", extra={
        "dm_policy": "open", "reply_threads": "off", "context_backfill": "off",
        "reactions": False, "sync_commands": False, "text_debounce_seconds": 0,
    },
))
assert adapter is not None, "Hermes rejected the adapter factory"
loaded = next(p for p in manager.list_plugins() if p["name"] == "inline-platform")
assert loaded["enabled"] and not loaded["error"], loaded
assert registry.get_schema("inline")["name"] == "inline", "tool registration failed"
cli = importlib.import_module(type(adapter).__module__.rsplit(".", 1)[0] + ".cli")
if hasattr(cli, "_compatibility_status"):
    compatibility = cli._compatibility_status()
    assert compatibility.get("ok") is True, compatibility


async def exercise():
    sent = []
    received = []
    delivered = asyncio.Event()

    def transport(request):
        body = json.loads(request.content)
        if request.url.path == "/send":
            sent.append(body)
            delivered.set()
        return httpx.Response(200, json={"ok": True, "result": {"messageId": "202"}})

    async def reply(event):
        received.append(event)
        return "Hermes host reply"

    adapter._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    adapter.set_message_handler(reply)
    adapter.set_authorization_check(lambda *_args, **_kwargs: True)
    event = {"kind": "message.new", "seq": 1, "chatId": "101", "meId": "999", "message": {
        "id": "201", "chatId": "101", "fromId": "42", "message": "hello Hermes",
        "peerId": {"peer": {"oneofKind": "user", "user": {"userId": "42"}}},
    }}
    try:
        await adapter._on_inbound(json.dumps(event))
        await asyncio.wait_for(delivered.wait(), timeout=10)
        assert len(received) == 1, received
        assert received[0].text == "hello Hermes"
        assert received[0].source.user_id == "42"
        assert sent[0]["text"] == "Hermes host reply", sent
        assert sent[0]["target"]["chatId"] == "101", sent
        await adapter._on_inbound(json.dumps(event))
        assert len(received) == 1, "duplicate inbound reached Hermes twice"

        # The real helper must reject these before HTTP construction, even if imports drift.
        for url in ("http://127.0.0.1/private", "http://10.0.0.1/private", "http://[::1]/private", "http://169.254.169.254/latest/meta-data/"):
            with patch("httpx.AsyncClient", side_effect=AssertionError("unsafe URL reached HTTP")):
                try:
                    await adapter._download_inline_media_url(url, mime="image/png", file_name="test.png")
                except ValueError as exc:
                    assert "unsafe" in str(exc).lower(), str(exc)
                else:
                    raise AssertionError(f"unsafe URL accepted: {url}")
        # Positive control: a public URL is downloaded through the actual helper.
        real_client = httpx.AsyncClient
        downloads = []
        def media_response(request):
            downloads.append(str(request.url))
            return httpx.Response(200, content=b"offline-image", headers={"content-type": "image/png"})
        def media_client(*args, **kwargs):
            return real_client(*args, **kwargs, transport=httpx.MockTransport(media_response))
        adapter_module = sys.modules[type(adapter).__module__]
        public_dns = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        cache = Path(tempfile.mkdtemp(prefix="inline-hermes-media-"))
        with patch("socket.getaddrinfo", return_value=public_dns), patch("httpx.AsyncClient", side_effect=media_client), patch.object(adapter_module, "_MEDIA_CACHE_DIR", cache):
            result = await adapter._download_inline_media_url("https://example.org/image.png", mime="image/png", file_name="test.png")
        assert Path(result).read_bytes() == b"offline-image"
        assert downloads == ["https://example.org/image.png"]
    finally:
        await adapter._http_client.aclose()

asyncio.run(exercise())


async def exercise_restarted_thread_reply():
    # Published 0.0.x adapters keep the physical chat as their session chat.
    if not v1_adapter:
        return

    def new_adapter():
        instance = platform_registry.create_adapter("inline", PlatformConfig(
            enabled=True, token="offline-test-token", extra={
                "dm_policy": "open", "group_policy": "open", "allow_all_users": True,
                "require_mention": False, "context_backfill": "off", "sync_commands": False,
                "text_debounce_seconds": 0,
            },
        ))
        instance._me_id = "999"
        instance.set_authorization_check(lambda *_args, **_kwargs: True)
        return instance

    prepared, received = new_adapter(), []
    prepared._reply_thread_overrides["10"] = "on"

    async def receive(event):
        received.append(event)

    async def group_info(chat_id, **kwargs):
        return {"id": chat_id, "dialogFollowMode": 1}

    async def create_thread(*args):
        return "77"

    with patch.object(prepared, "handle_message", receive), patch.object(prepared, "_get_chat_info", group_info), patch.object(prepared, "_create_reply_thread", create_thread):
        await prepared._dispatch_message({"kind": "message.new", "seq": 5001, "chatId": "10", "message": {
            "id": "5", "chatId": "10", "fromId": "42", "message": "prepare the launch",
            "sender": {"id": "42", "bot": False}, "peerId": {"type": {"oneofKind": "chat"}},
        }})
    request = received[0]
    assert (request.source.chat_id, request.source.thread_id, request.message_id) == ("77", "77", "5")

    restarted, sent, lookups = new_adapter(), [], []

    def transport(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"ok": True, "result": {"messageId": "202"}})

    async def child_info(chat_id, **kwargs):
        return {"id": chat_id, "parentChatId": "10", "parentMessageId": "5"}

    async def unrelated_bot_message(chat_id, message_id, **kwargs):
        lookups.append((chat_id, message_id))
        return {
            "id": message_id, "chatId": chat_id, "fromId": "500", "sender": {"id": "500", "bot": True},
            "entities": {"entities": [{"offset": 0, "length": 6, "entity": {"oneofKind": "mention", "mention": {"userId": "999"}}}]},
        }

    async def no_obligation(*args, **kwargs):
        return None

    restarted._me_id = "999"
    restarted._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    try:
        with patch.object(restarted, "_get_chat_info", child_info), patch.object(restarted, "_fetch_message", unrelated_bot_message):
            metadata = {"thread_id": request.source.thread_id}
            if hasattr(restarted, "send_final_ledgered"):
                with patch.object(restarted, "_record_delivery_obligation", no_obligation):
                    result, _ = await restarted.send_final_ledgered(
                        request, "offline-thread-reply", "launch ready", metadata, reply_to=request.message_id,
                    )
            else:
                result = await restarted._send_with_retry(
                    chat_id=request.source.chat_id, content="launch ready", reply_to=request.message_id, metadata=metadata,
                )
            assert result.success
            assert lookups == [], "the native caller looked up the parent's id in the child"
            assert "replyToMsgId" not in sent[-1], sent[-1]
            result = await restarted.send("77", "worker result", reply_to="6", metadata=metadata)
            assert result.success and sent[-1]["replyToMsgId"] == "6", sent[-1]
            assert lookups == [("77", "6")]
    finally:
        await restarted._http_client.aclose()


asyncio.run(exercise_restarted_thread_reply())


async def exercise_authorization():
    from gateway.run import GatewayRunner
    from gateway.pairing import PairingStore

    # Construct only the runner state required by its real authorization callback;
    # starting a gateway would introduce credentials, networking and provider work.
    runner = GatewayRunner.__new__(GatewayRunner)
    runner.config = SimpleNamespace(multiplex_profiles=False)
    runner.adapters = {adapter.platform: adapter}
    runner._profile_adapters = {}
    runner._primary_profile_name = "default"
    runner.pairing_store = PairingStore()
    runner.pairing_stores = {}
    adapter.set_authorization_check(runner._make_adapter_auth_check(adapter.platform))

    def authorized(user="42", chat="101", chat_type="dm"):
        return adapter._actor_authorized(chat_type, user, chat)

    # Pairing's allowlist mirroring is intentionally disabled: exercise the real
    # persisted pairing grant in isolation without reading or writing env files.
    auth_env = {key: "" for key in (
        "INLINE_ALLOWED_USERS", "INLINE_ALLOW_ALL_USERS", "GATEWAY_ALLOWED_USERS",
        "GATEWAY_ALLOW_ALL_USERS",
    )}
    with patch.dict(os.environ, auth_env), patch("gateway.pairing._sync_allowlist_add"), patch("gateway.pairing._sync_allowlist_remove"):
        assert authorized() is False, "unknown sender bypassed real host default deny"
        code = runner.pairing_store.generate_code("inline", "42", "Offline fixture")
        assert code is not None
        assert runner.pairing_store.approve_code("inline", code) is not None
        assert authorized() is True, "host pairing grant did not reach local authorization"
        assert authorized("43") is False

        secondary_store = PairingStore(profile="secondary")
        runner.pairing_stores["secondary"] = secondary_store
        runner._profile_adapters["secondary"] = {adapter.platform: adapter}
        adapter.set_authorization_check(runner._make_adapter_auth_check(adapter.platform, "secondary"))
        assert authorized() is False, "primary pairing grant leaked into secondary profile"
        secondary_code = secondary_store.generate_code("inline", "42", "Secondary fixture")
        assert secondary_code is not None
        assert secondary_store.approve_code("inline", secondary_code) is not None
        assert authorized() is True, "profile-bound callback missed its pairing grant"
        assert secondary_store.revoke("inline", "42")
        assert authorized() is False, "secondary pairing revocation was not observed"
        adapter.set_authorization_check(runner._make_adapter_auth_check(adapter.platform))
        assert authorized() is True, "secondary revocation removed primary grant"

        # The callback executes the actual runner predicate, which may consult
        # adapter policy. A recursion here must fail this positive pairing check.
        adapter._dm_policy = "disabled"
        assert authorized() is False, "host grant overrode disabled DM policy"
        adapter._dm_policy = "open"
        adapter._allowed_chats = {"102"}
        assert authorized(chat_type="group") is False, "host grant overrode allowed chats"
        adapter._allowed_chats = set()
        adapter._dm_policy = "allowlist"
        adapter._allow_from = {"43"}
        assert authorized() is False, "pairing bypassed explicit local sender restriction"
        adapter._allow_from = {"42"}
        assert authorized() is True
        adapter._dm_policy = "open"
        adapter._allow_from = set()

        # Exercise local mutations through ingress, with host-approved and unknown
        # actors. HTTP and final message delivery stay offline; no LLM is invoked.
        delivered, mutations = [], []

        async def receive(event):
            delivered.append(event)

        async def status(**kwargs):
            pass

        async def create_thread(*args):
            mutations.append(args)
            return "301"

        async def dispatch(user, message, seq):
            await adapter._dispatch_message({"kind": "message.new", "seq": seq, "chatId": "101", "message": {
                "id": str(seq), "chatId": "101", "fromId": user, "message": message,
                "peerId": {"peer": {"oneofKind": "user", "user": {"userId": user}}},
            }})

        with patch.object(adapter, "handle_message", receive), patch.object(adapter, "_send_thread_status", status), patch.object(adapter, "_create_reply_thread", create_thread):
            await dispatch("43", "/threads auto", 1001)
            assert "101" not in adapter._reply_thread_overrides
            assert delivered[-1].text == "/threads auto", "unknown DM lost host pairing ingress"
            assert delivered[-1].source.user_id == "43"
            await dispatch("42", "/threads auto", 1002)
            assert adapter._reply_thread_overrides["101"] == "auto"
            adapter._set_reply_threads_for_chat("101", "on")
            await dispatch("43", "ordinary unknown message", 1003)
            assert not mutations, "unknown sender created a reply thread before host authorization"
            await dispatch("42", "ordinary paired message", 1004)
            assert len(mutations) == 1, "paired sender lost reply threads in their DM"

        # Who may change reply threads follows Hermes' own admin lists.
        if v1_adapter and importlib.util.find_spec("gateway.slash_access"):
            adapter.config.extra["group_allow_admin_from"] = ["42"]
            assert adapter._may_change_reply_threads("42", "group")
            assert not adapter._may_change_reply_threads("43", "group")
            adapter.config.extra["group_user_allowed_commands"] = ["threads"]
            assert adapter._may_change_reply_threads("43", "group")
            for key in ("group_allow_admin_from", "group_user_allowed_commands"):
                adapter.config.extra.pop(key, None)

        assert runner.pairing_store.revoke("inline", "42")
        assert authorized() is False, "revocation was hidden by cached adapter authorization"
        adapter._dm_policy = "allowlist"
        adapter._allow_from = {"42"}
        assert authorized() is True, "real host adapter-policy delegation recursed or lost allowlist grant"
        adapter._dm_policy = "open"
        adapter._allow_from = set()

        # A real host denial must outrank an adapter-local allow-all setting.
        adapter._allow_all = True
        assert authorized() is False
        adapter._allow_all = False
        with patch.dict(os.environ, {"GATEWAY_ALLOW_ALL_USERS": "true"}):
            assert authorized() is True
            adapter._dm_policy = "disabled"
            assert authorized() is False
            adapter._dm_policy = "open"
            adapter._allowed_chats = {"102"}
            assert authorized(chat_type="group") is False
            adapter._allowed_chats = set()

        from gateway.profile_routing import ProfileRoute

        # Parent-routed Inline threads need the full source: the standard host
        # callback carries a child/thread ID but cannot carry parent_chat_id.
        runner.config.multiplex_profiles = True
        runner.config.profile_routes = [
            ProfileRoute(name="parent-work", platform="inline", profile="work", chat_id="700"),
        ]
        adapter.gateway_runner = runner
        for profile in ("work", "child"):
            (home / "profiles" / profile).mkdir(parents=True, exist_ok=True)
            (home / "profiles" / profile / "config.yaml").write_text("{}\n")
            runner.pairing_stores[profile] = PairingStore(profile=profile)

        def approve(store, user):
            code = store.generate_code("inline", user, "Route fixture")
            assert code is not None
            assert store.approve_code("inline", code) is not None

        approve(runner.pairing_stores["work"], "44")
        adapter.set_authorization_check(runner._make_adapter_auth_check(adapter.platform))
        assert adapter._is_sender_authorized("44", "group", "701", thread_id="701") is False
        with patch.object(runner, "_is_user_authorized_for_source", wraps=runner._is_user_authorized_for_source) as host_authorize:
            assert adapter._actor_authorized("group", "44", "701", thread_id="701", parent_chat_id="700") is True
            admitted = host_authorize.call_args.args[0]
            assert (admitted.chat_id, admitted.thread_id, admitted.parent_chat_id, admitted.profile) == ("701", "701", "700", "work")

        # A more specific child route wins; replacing the child ID with its
        # parent to authorize would accidentally admit the parent-profile user.
        runner.config.profile_routes.append(
            ProfileRoute(name="child-only", platform="inline", profile="child", thread_id="701"),
        )
        # GatewayConfig normally receives this order from parse_profile_routes.
        runner.config.profile_routes.sort(key=lambda route: route.specificity, reverse=True)
        approve(runner.pairing_stores["child"], "45")
        assert adapter._actor_authorized("group", "44", "701", thread_id="701", parent_chat_id="700") is False
        with patch.object(runner, "_is_user_authorized_for_source", wraps=runner._is_user_authorized_for_source) as host_authorize:
            assert adapter._actor_authorized("group", "45", "701", thread_id="701", parent_chat_id="700") is True
            admitted = host_authorize.call_args.args[0]
            assert (admitted.chat_id, admitted.thread_id, admitted.profile) == ("701", "701", "child")

        approve(runner.pairing_store, "44")
        runner.config.profile_routes = [
            ProfileRoute(name="unserved", platform="inline", profile="missing", chat_id="700"),
        ]
        rejected = adapter.build_source(chat_id="701", chat_type="group", user_id="44", thread_id="701", parent_chat_id="700")
        assert rejected.profile_route_rejected is True
        assert adapter._actor_authorized("group", "44", "701", thread_id="701", parent_chat_id="700") is False

        # Missing child metadata must not turn a routed thread into a default
        # profile chat and use that profile's otherwise valid pairing grant.
        async def missing_info(chat_id, **kwargs):
            return {}

        async def child_message(chat_id, message_id):
            return {"id": message_id, "peerId": {"type": {"oneofKind": "chat"}}}

        answers = []

        async def answer(interaction_id, message):
            answers.append(message)

        with patch.object(adapter, "_get_chat_info", missing_info), patch.object(adapter, "_fetch_message", child_message), patch.object(adapter, "_answer_action", answer), patch.object(adapter, "handle_message", receive):
            assert not await adapter._action_allowed({"chatId": "701", "messageId": "1", "actorUserId": "44", "interactionId": "missing-route"})
            assert answers == ["Access check temporarily unavailable. Try again."]
            delivered.clear()
            try:
                await adapter._dispatch_message({"kind": "message.new", "seq": 2001, "chatId": "701", "message": {
                    "id": "2001", "fromId": "44", "message": "@bot hello", "mentioned": True,
                    "peerId": {"type": {"oneofKind": "chat"}},
                }})
            except RuntimeError as exc:
                assert type(exc).__name__ == "InlineInboundDeferred"
            else:
                raise AssertionError("missing routing metadata was not deferred")
            assert not delivered, "missing routing metadata borrowed default pairing approval"


asyncio.run(exercise_authorization())
async def exercise_receipt_recovery():
    from gateway.run import GatewayRunner
    from gateway.pairing import PairingStore

    recovered = platform_registry.create_adapter("inline", PlatformConfig(
        enabled=True, token="offline-test-token", extra={
            "dm_policy": "open", "reply_threads": "off", "context_backfill": "off",
            "sync_commands": False, "text_debounce_seconds": 0,
        },
    ))
    assert recovered is not None
    module = sys.modules[type(recovered).__module__]
    runner = GatewayRunner.__new__(GatewayRunner)
    runner.config = SimpleNamespace(multiplex_profiles=False)
    runner.adapters = {recovered.platform: recovered}
    runner._profile_adapters = {}
    runner._primary_profile_name = "default"
    runner.pairing_store = PairingStore()
    runner.pairing_stores = {}
    recovered.set_authorization_check(runner._make_adapter_auth_check(recovered.platform))
    acknowledgements, received = [], []
    model_started, release_model, replied = asyncio.Event(), asyncio.Event(), asyncio.Event()

    def transport(request):
        body = json.loads(request.content)
        if request.url.path == "/inbound/ack":
            acknowledgements.append(body["deliveryId"])
        elif request.url.path == "/send":
            replied.set()
        return httpx.Response(200, json={"ok": True, "result": {"messageId": "9002"}})

    async def model(event):
        received.append(event)
        model_started.set()
        await release_model.wait()
        return "Recovered native turn"

    recovered._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    recovered.set_message_handler(model)
    event = {"kind": "message.new", "seq": 9001, "chatId": "901", "meId": "999",
        "_inlineDeliveryId": "native-recovery", "message": {
            "id": "9001", "chatId": "901", "fromId": "46", "message": "recover native admission",
            "peerId": {"peer": {"oneofKind": "user", "user": {"userId": "46"}}},
        }}
    auth_env = {key: "" for key in (
        "INLINE_ALLOWED_USERS", "INLINE_ALLOW_ALL_USERS", "GATEWAY_ALLOWED_USERS", "GATEWAY_ALLOW_ALL_USERS",
    )}
    try:
        with patch.dict(os.environ, auth_env), patch("gateway.pairing._sync_allowlist_add"), patch("gateway.pairing._sync_allowlist_remove"):
            code = runner.pairing_store.generate_code("inline", "46", "Receipt recovery fixture")
            assert code is not None
            assert runner.pairing_store.approve_code("inline", code) is not None
            native_authorize = runner._is_user_authorized
            attempts = 0

            def transient_authorize(source):
                nonlocal attempts
                attempts += 1
                if attempts == 1:
                    raise RuntimeError("offline injected authorization outage")
                return native_authorize(source)

            with patch.object(runner, "_is_user_authorized", side_effect=transient_authorize), patch.object(module, "_INBOUND_RETRY_INITIAL_SECONDS", 0.001):
                await recovered._on_inbound(json.dumps(event))
                receipt = recovered._inbound_deliveries["native-recovery"]
                await asyncio.wait_for(receipt, timeout=10)
                await asyncio.wait_for(model_started.wait(), timeout=10)
            assert attempts == 2, "native unknown authorization was not retried"
            assert acknowledgements == ["native-recovery"]
            assert len(received) == 1 and received[0].source.user_id == "46"
            assert not release_model.is_set() and not replied.is_set(), "receipt waited for model completion"
            assert recovered._active_sessions, "real host did not retain the background turn"
            release_model.set()
            await asyncio.wait_for(replied.wait(), timeout=10)

        # Exercise the actual native shielded notification. Teardown cancels its
        # carrier delivery task, but the detached fatal handler must still finish.
        notified, teardown_finished = asyncio.Event(), asyncio.Event()

        async def fatal_handler(failed):
            assert failed is recovered
            notified.set()
            await failed.disconnect()
            await asyncio.sleep(0)
            teardown_finished.set()

        async def unexpected_failure(_event):
            raise RuntimeError("offline injected dispatch failure")

        recovered.set_fatal_error_handler(fatal_handler)
        with patch.object(recovered, "_dispatch_inbound", side_effect=unexpected_failure):
            await recovered._on_inbound(json.dumps({**event, "_inlineDeliveryId": "native-fatal"}))
            await asyncio.wait_for(notified.wait(), timeout=10)
            await asyncio.wait_for(teardown_finished.wait(), timeout=10)
        assert recovered.has_fatal_error and recovered.fatal_error_retryable
        assert recovered.fatal_error_code == "INBOUND_FAILED"
        assert acknowledgements == ["native-recovery"], "unexpected failure acknowledged its SDK receipt"
        assert not recovered._inbound_deliveries, "fatal teardown leaked delivery tasks"
    finally:
        release_model.set()
        await recovered.disconnect()


asyncio.run(exercise_receipt_recovery())


async def exercise_ordinary_presentation():
    from gateway.display_config import resolve_display_setting, resolve_tool_progress

    # Exercise the host's actual resolver; explicit operator config always wins.
    assert resolve_display_setting({}, "inline", "tool_progress") == "off"
    assert resolve_display_setting({}, "inline", "cleanup_progress") is True
    # The adapter's interim default reaches hosts with PlatformEntry.display_overrides.
    # Older hosts keep their own Inline entry, which the adapter doesn't override.
    adapter_module = sys.modules[type(adapter).__module__]
    interim = resolve_display_setting({}, "inline", "interim_assistant_messages")
    if adapter_module._display_registration_fields():
        assert interim is adapter_module._INLINE_DISPLAY_DEFAULTS["interim_assistant_messages"]
    else:
        assert isinstance(interim, bool)
    assert resolve_display_setting({}, "inline", "long_running_notifications") is True
    assert resolve_display_setting({"display": {"tool_progress": "all"}}, "inline", "tool_progress") == "all"
    explicit = {"display": {"tool_progress": "off", "platforms": {"inline": {
        "tool_progress": "all", "cleanup_progress": False, "interim_assistant_messages": False,
    }}}}
    assert resolve_display_setting(explicit, "inline", "tool_progress") == "all"
    assert resolve_display_setting(explicit, "inline", "cleanup_progress") is False
    assert resolve_display_setting(explicit, "inline", "interim_assistant_messages") is False
    assert resolve_display_setting({"display": {"tool_progress_overrides": {"inline": "new"}}},
                                   "inline", "tool_progress") == "new"

    assert resolve_tool_progress({}, "inline", "all") == ("all", True)
    assert resolve_tool_progress({"display": {"platforms": {"inline": {"tool_progress": "off"}}}},
                                 "inline", "all") == ("off", True)

    for flag in ("", "true"):
        for failed_send in (False, True):
            with patch.dict(os.environ, {"INLINE_EXPERIMENTAL_AGENT_ACTIVITY": flag}):
                ordinary = platform_registry.create_adapter("inline", PlatformConfig(
                    enabled=True, token="offline-test-token", extra={
                        "dm_policy": "open", "require_mention": False, "reply_threads": "off",
                        "context_backfill": "off", "reactions": True, "sync_commands": False,
                        "text_debounce_seconds": 0,
                    },
                ))
            calls, outcomes, completed, typing_started = [], [], asyncio.Event(), asyncio.Event()
            def transport(request):
                body = json.loads(request.content)
                calls.append((request.url.path, body))
                if request.url.path == "/chat":
                    return httpx.Response(200, json={"ok": True, "result": {"id": "6101", "title": "Offline fixture"}})
                if request.url.path == "/typing" and body["state"] == active_typing_state:
                    typing_started.set()
                if request.url.path == "/send" and failed_send:
                    return httpx.Response(400, json={"ok": False, "error": "rejected fixture reply", "errorKind": "bad_format"})
                return httpx.Response(200, json={"ok": True, "result": {"messageId": "6202"}})
            async def reply(event):
                await asyncio.wait_for(typing_started.wait(), timeout=10)
                return "Ordinary native reply"
            complete = ordinary.on_processing_complete
            async def observe_completion(event, outcome):
                await complete(event, outcome)
                outcomes.append(str(getattr(outcome, "value", outcome)))
                completed.set()
            ordinary.on_processing_complete = observe_completion
            ordinary.set_message_handler(reply)
            ordinary.set_authorization_check(lambda *_args, **_kwargs: True)
            ordinary._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
            event = {"kind": "message.new", "seq": 6201, "chatId": "6101", "meId": "999",
                "sender": {"id": "42", "bot": False}, "message": {
                "id": "6201", "chatId": "6101", "fromId": "42", "message": "hello",
                "peerId": {"type": {"oneofKind": "chat", "chat": {"chatId": "6101"}}},
            }}
            try:
                await ordinary._on_inbound(json.dumps(event))
                await asyncio.wait_for(completed.wait(), timeout=10)
                async def wait_idle():
                    while ordinary._active_sessions:
                        await asyncio.sleep(0.001)
                await asyncio.wait_for(wait_idle(), timeout=10)
                assert outcomes == ["failure" if failed_send else "success"], outcomes
                typing = [body for route, body in calls if route == "/typing"]
                assert typing and any(body["state"] == active_typing_state for body in typing)
                assert typing[-1]["state"] == "stop"
                assert all("experimentalAgentActivity" not in body for body in typing)
                reactions = [body for route, body in calls if route == "/reaction"]
                assert [(body["emoji"], body.get("remove", False)) for body in reactions] == [
                    ("👀", False), ("👀", True), ("❌" if failed_send else "✅", False),
                ], reactions
                sends = [body for route, body in calls if route == "/send"]
                assert sends and sends[0]["text"] == "Ordinary native reply"
                assert not any("<details" in body["text"] for body in sends)
                assert not ordinary._processing_reaction_messages
            finally:
                await ordinary.disconnect()
    print("Real Hermes quiet display precedence, stale flag handling, typing, reply and success/failure reactions passed.")


asyncio.run(exercise_ordinary_presentation())


async def exercise_cron_mentions():
    # Compatibility CI also checks older published adapters, before this option
    # existed. An install advertising the setting must pass the whole contract.
    if not any(item.get("name") == "INLINE_CRON_MENTION_PREFIX" for item in manifest.get("optional_env", [])):
        return
    from gateway.config import Platform, load_gateway_config
    from cron.scheduler_delivery import _deliver_result

    prefix = "[@Recipient](inline://user?id=42)"
    config_path = home / "config.yaml"
    previous_config = config_path.read_text() if config_path.exists() else None
    sent = []

    def transport(request):
        if request.url.path == "/send":
            sent.append(json.loads(request.content))
        return httpx.Response(200, json={"ok": True, "result": {"messageId": str(len(sent))}})

    # Read real YAML, discover the platform config through Hermes, then run its
    # real scheduler/router/chunker. Only the external Inline HTTP is replaced.
    scenarios = [
        ("nested", prefix, True, True, "Morning brief", f"{prefix}\n\nMorning brief"),
        ("root", prefix, True, True, "Root config", f"{prefix}\n\nRoot config"),
        ("nested", prefix, False, True, "Muted brief", "Muted brief"),
        ("nested", "", True, True, "Disabled brief", "Disabled brief"),
        ("nested", prefix, True, False, "**Literal brief**", "**Literal brief**"),
        ("nested", prefix, True, True, f"{prefix} Already addressed", f"{prefix} Already addressed"),
        ("nested", prefix, True, True, "x " * 5000, None),
    ]
    platform = Platform("inline")
    try:
        for shape, configured_prefix, notify, parse_markdown, text, expected in scenarios:
            platform_config = {
                "enabled": True, "token": "offline-test-token", "sync_commands": False,
                "context_backfill": "off", "parse_markdown": parse_markdown,
                "cron_mention_prefix": configured_prefix,
            }
            raw_config = {
                "plugins": {"enabled": ["inline-platform"]},
                "cron": {"wrap_response": False, "delivery": {"notify": notify}},
            }
            raw_config.update({"platforms": {"inline": platform_config}} if shape == "nested" else {"inline": platform_config})
            config_path.write_text(yaml.safe_dump(raw_config))
            cfg = load_gateway_config()
            scheduled = platform_registry.create_adapter("inline", cfg.platforms[platform])
            scheduled._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
            sent.clear()
            try:
                error = await asyncio.wait_for(asyncio.to_thread(
                    _deliver_result,
                    {"id": "inline-cron-fixture", "name": "Brief", "deliver": "inline:99", "attach_to_session": False},
                    text, {platform: scheduled}, asyncio.get_running_loop(),
                ), timeout=10)
                assert error is None, error
                assert sent and all(body["target"] == {"chatId": "99"} for body in sent), sent
                assert all(body["parseMarkdown"] is parse_markdown for body in sent)
                assert all((body.get("sendMode") == "silent") is (notify is False) for body in sent)
                if expected is None:
                    assert len(sent) > 1 and sent[0]["text"].startswith(prefix)
                    assert sum(body["text"].count(prefix) for body in sent) == 1
                else:
                    assert [body["text"] for body in sent] == [expected], sent
                result = await scheduled.send("99", "Ordinary reply", metadata={"notify": True})
                assert result.success and sent[-1]["text"] == "Ordinary reply"
            finally:
                await scheduled._http_client.aclose()
    finally:
        if previous_config is None:
            config_path.unlink(missing_ok=True)
        else:
            config_path.write_text(previous_config)


async def exercise_exec_approval():
    # Published adapters before 1.1.0 drew their own card and never reported buttons.
    if "_send_exec_approval_prompt" not in vars(type(adapter)):
        return
    import inspect
    from gateway.platforms.base import BasePlatformAdapter
    from tools import approval as approval_mod

    # Hermes' runner sends the card only when the adapter reports native buttons.
    assert type(adapter).supports_exec_approval_buttons() is True
    sent = []

    def transport(request):
        if request.url.path == "/send":
            sent.append(json.loads(request.content))
        return httpx.Response(200, json={"ok": True, "result": {"messageId": str(len(sent))}})

    approver = platform_registry.create_adapter("inline", PlatformConfig(
        enabled=True, token="offline-test-token", extra={"sync_commands": False, "context_backfill": "off"},
    ))
    approver._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    outcomes = []

    async def finish(event, toast, text):
        outcomes.append(toast)

    async def answer(interaction_id, toast):
        outcomes.append(f"answer:{toast}")

    approver._finish_action = finish
    approver._answer_action = answer

    def card_choices(card):
        return [action["id"].rsplit(":", 1)[1] for row in card["actions"]["rows"] for action in row["actions"]]

    async def tap(card, choice):
        action_id = next(
            action["id"] for row in card["actions"]["rows"] for action in row["actions"]
            if action["id"].endswith(f":{choice}")
        )
        native = action_id.split(":", 1)[1] if action_id.startswith("system:") else action_id
        assert await approver._handle_approval_action({
            "actionId": native, "chatId": "99", "messageId": "1", "interactionId": "tap", "actorUserId": "42",
        })

    def queue(command):
        try:
            from approval.gateway_wait import _ApprovalEntry
        except ImportError:  # Hermes before v0.23.6 kept the gateway wait in tools/.
            from tools.approval_gateway_wait import _ApprovalEntry
        entry = _ApprovalEntry({"command": command, "description": "host check", "pattern_key": "host-check"})
        # Hermes main creates requests Deny-only; its own send_exec_approval lifts the mark.
        if "card_deny_only" in getattr(_ApprovalEntry, "__slots__", ()):
            entry.card_deny_only = True
        with approval_mod._lock:
            approval_mod._gateway_queues.setdefault("approval-session", []).append(entry)
        return entry

    try:
        if "request_id" not in inspect.signature(BasePlatformAdapter.send_exec_approval).parameters:
            # Hosts before request-scoped cards: the card renders and a tap reaches Hermes' resolver.
            await approver.send_exec_approval("99", "echo legacy-host", "approval-session")
            card = sent[-1]
            assert "echo legacy-host" in card["text"] and {"once", "deny"} <= set(card_choices(card)), card
            await tap(card, "once")
            assert outcomes[-1] == "Approval expired", outcomes
            return

        entry = queue("echo inline-approval")
        await approver.send_exec_approval(
            "99", "echo inline-approval", "approval-session", description="host check",
            request_id=entry.data["request_id"],
        )
        card = sent[-1]
        assert "echo inline-approval" in card["text"] and {"once", "deny"} <= set(card_choices(card)), card
        await tap(card, "once")
        assert entry.result == "once" and outcomes[-1] == "Approved once", (entry.result, outcomes)

        # A card whose request already settled resolves nothing, never the next one queued.
        queued = queue("echo queued-after")
        approver._approval_sessions["stale-card"] = "approval-session"
        approver._approval_request_ids["stale-card"] = entry.data["request_id"]
        assert await approver._handle_approval_action({
            "actionId": "appr:stale-card:once", "chatId": "99", "messageId": "1", "interactionId": "stale",
            "actorUserId": "42",
        })
        assert queued.result is None and outcomes[-1] == "Approval expired", (queued.result, outcomes)
        approval_mod.resolve_gateway_approval("approval-session", "deny", request_id=queued.data["request_id"])

        # Hosts that gate truncated cards send a longer command whole first, and its card can still approve.
        from gateway.platforms import base_exec_approval
        if not hasattr(base_exec_approval, "card_shows_whole_command"):
            return
        long_command = "echo " + "x" * 2600
        entry = queue(long_command)
        sent.clear()
        await approver.send_exec_approval(
            "99", long_command, "approval-session", description="host check", request_id=entry.data["request_id"],
        )
        card = sent[-1]
        assert "once" in card_choices(card), card
        assert any(long_command in body["text"] for body in sent), [len(body["text"]) for body in sent]
        await tap(card, "once")
        assert entry.result == "once", (entry.result, outcomes)
    finally:
        await approver._http_client.aclose()
        with approval_mod._lock:
            approval_mod._gateway_queues.pop("approval-session", None)


asyncio.run(exercise_exec_approval())


async def exercise_partial_send():
    # Published adapters before 1.1.0 returned the bare chunk failure.
    if not hasattr(type(adapter), "_partial_send_failure"):
        return
    sent = []

    def transport(request):
        if request.url.path == "/send":
            sent.append(json.loads(request.content)["text"])
            if len(sent) == 2:
                return httpx.Response(400, json={"ok": False, "error": "widget rejected", "errorKind": "bad_format"})
        return httpx.Response(200, json={"ok": True, "result": {"messageId": str(len(sent))}})

    sender = platform_registry.create_adapter("inline", PlatformConfig(
        enabled=True, token="offline-test-token", extra={"sync_commands": False, "context_backfill": "off"},
    ))
    sender._http_client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
    try:
        # Hermes' own retry and plain-text fallback: a reply whose second message is refused must
        # not be sent again, or its delivered first message would appear twice.
        content = "a" * 3900 + "\n\n" + "b" * 3900
        result = await sender._send_with_retry("99", content)
        assert not result.success and len(sent) == 2, (result, [len(text) for text in sent])
    finally:
        await sender._http_client.aclose()


asyncio.run(exercise_partial_send())
asyncio.run(exercise_cron_mentions())
print("Real Hermes admission, registration, authorization/pairing, receipt recovery, fatal teardown, local effects, inbound/reply, cron delivery and exec approvals, deduplication and media safety passed (offline transport).")
