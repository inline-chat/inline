# inline-ffi

UniFFI bindings for the Inline Rust client, for Kotlin (Android) and Swift hosts.

One `InlineCore` object per account. It owns the SQLite database, the connection and sync, and runs
them on a dedicated `inline-core` thread.

- **Readers are synchronous** (`dialogs`, `messages`, `user`) and read the local database, so the
  first frame needs no network.
- **Server calls are async** (`resume`, `start_email_login`, `finish_email_login`,
  `refresh_dialogs`, `load_history`, `open_direct_chat`, `send_text`, `edit_text`, `delete_message`,
  `react`, `mark_read`, `logout`): Kotlin `suspend`,
  Swift `async`.
- **One ordered event callback** (`EventSink.on_event`) on the core thread. Hop off it at once, and
  never call `shutdown` from it.
- Credentials never cross the boundary: sign-in runs over Inline Protocol V3, stores the keys in the
  database, and `resume` reconnects with them.

```kotlin
val config = CoreConfig(
    dataDir, apiBaseUrl, realtimeUrl, "inline-android", "0.1",
    deviceId = installId,        // a UUID the app generates once and keeps
    deviceName = null,
    serverKeys = emptyList(),    // empty: Inline's production key ring
)
val core = InlineCore(config, sink)
val first = core.dialogs(50u)            // first frame from disk
if (core.resume() != ConnectionStatus.CONNECTED) { /* sign in */ }
core.sendText(chatId, "hi")              // progress also arrives as events
```

Generate bindings:

```bash
cargo build -p inline-ffi --release
cargo run -p inline-ffi --features bindgen --bin uniffi-bindgen -- \
  generate --library target/release/libinline_ffi.dylib --language kotlin --out-dir out/kotlin
```

`harness/run.sh <server-log> [api] [realtime]` builds the library, generates Swift bindings and runs a
host harness against a local Inline server.
