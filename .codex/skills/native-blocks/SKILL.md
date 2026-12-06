---
name: native-blocks
description: Add or change a native message block (agent cards such as plans, approvals, reviews, task suggestions, questionnaires) across proto, server, bridge, macOS and iOS. Use when Claude, ChatGPT or Codex clients ship a new card, or a block needs a new field.
---

# Native message blocks

Agent surfaces are typed `Block` kinds in `proto/core.proto` with native views on macOS and iOS. A surface with its own look or behaviour gets its own kind; HTML widgets are not a substitute.

## Invariants

- Every user-visible string is a `BlockText` UTF-16 range into `Message.message`, which stays the complete fallback (older clients, notifications, search, copy). Machine strings (ids, composer text, categories) are plain fields.
- Top-level block ranges ascend and don't overlap (`validateTopLevelSpanOrder` on the server).
- Clients that can't draw a block show the text it covers and draw the rest (`BlockContentSpan`). Nested layouts of a container kind take bounds from `BlockContentSpan.childBounds` (list items: `itemBounds`); add any new container kind there. Never fail a whole message for one block.
- Buttons are `Message.actions` named by `action_ids`. Clients draw them in the block and drop them from the action rows (`BlockInlineActions`); older clients keep them in the rows.
- Changing state (decision, step status, who decided) lives in the block; the sender edits the message. `BLOCK_DECISION_STATE_UNSPECIFIED` means no state to show: no chip, buttons stay live. Never draw it as pending.
- A closed card keeps what it showed (a question keeps prompts and non-secret answers). Clients keep a submitted form's non-secret answers (`MessageFormDraftStore.markSubmitted`).
- Forwarding closes decisions and clears `action_ids` (`server/src/functions/messages.forwardMessages.ts`); handle new kinds there.
- Composer text goes through `MessageActionCompose` / `MessageComposeRequests.post(_:from:isThreadAnchor:)`: appended to the draft, never sent by itself; a thread-anchor message fills that thread's composer.

## Steps

1. **Recipe or new kind?** If an existing block draws the surface faithfully, add only a bridge recipe (step 6).
2. **Proto**: add the kind to `Block.kind` in `proto/core.proto` (next free number) with a comment on what its fallback text carries. Run `bun run generate:proto` and `bun run proto:sync-rust`, then `cargo check` the Rust crates. Flag the proto change before committing.
3. **InlineKit** (`apple/InlineKit/Sources/InlineKit/`; switches are exhaustive, so the build lists every site):
   - `RichContent/BlockContentSpan.swift` `span(of:)`: every text range.
   - `RichContent/BlockContentReconciler.swift`: a `BlockContentNodeKind` case; flatten children.
   - `RichContent/BlockContentDirection.swift` if it has `is_rtl`.
   - `Message.materializeBlockPhotos` (`Models/Message.swift`) if it can hold images.
   - `RichContent/BlockInlineActions.swift` if it has `action_ids`.
   - Tests in `apple/InlineKit/Tests/InlineKitTests/BlockContentSpanTests.swift`.
4. **Server**: `server/src/modules/message/blockContent.ts` (`validateBlockContent`, `blockTextSpan`, `blockChildren`, `collectBlockActionIds`), `blockDirection.ts`, and the bot API encode/decode in `server/src/controllers/bot/richContent.ts`, `types.effect.ts` and `packages/bot-api-types/src/index.ts`. TS switches end in `satisfies never`.
5. **Clients**:
   - macOS (`apple/InlineMac/Views/Message/RichContent/`): plan node in `RichBlockAgentPlan.swift` plus `RichBlockLayoutPlan.NodeKind` and `RichBlockRenderKind`; layout in `RichBlockLayoutPlanner+AgentCards.swift` or `+Agent.swift` (cards use `beginCard`/`appendActions`/`endCard`); view in `RichBlockAgentCardNodeViews.swift`, registered in `RichBlockViewFactory`. Text parts are `RichBlockTextSurface`s listed in `orderedTextSurfaces` so selection and copy work.
   - iOS: builder in `apple/InlineIOS/Features/MessageView/MessageRichContent+Agent.swift`, node and layout in `apple/InlineMessageLayout/Sources/InlineMessageLayout/RichAgentContent.swift` / `RichLayoutPlanner+Agent.swift`, view in `MessageRichAgentViews.swift`. Match macOS in light/dark, RTL, Dynamic Type, VoiceOver. State not in the message (expansion, form answers) lives in a store the builder reads; a tap updates it and rebuilds via `onContentStateChange`. Forms: `MessageFormController` editor sheet, answers in `MessageFormDraftStore` via `MessageFormAnswers`.
6. **Bridge recipe** (`cli/src/bridge/v2/blocks/`): `<surface>.rs` is a pure function from the harness item or tool arguments to a `Doc`, built with `DocBuilder`; decision buttons use `action_id`, decisions edit via `resolve`/`Resolution`. Add the row to the recipe table in `blocks/mod.rs`, a sample at `fixtures/<recipe>/<case>.json`, and register it in `golden::RECIPES`. `INLINE_BLOCK_GOLDENS=update cargo test -p inline-cli --bin inline blocks::` writes `<case>.golden.json`; read and commit both. Wire it into the renderer, or for an Inline tool into `cli/src/bridge/v2/tools.rs` plus the tool catalog and agent guide, and the runtime for its buttons.
7. **Check**: `bun run check --only package:InlineKit,package:InlineMessageLayout,app:macos,app:ios`, server tests for validation, the `cargo test` above. Look at the block in light, dark, RTL, narrow width and as fallback text:
   - macOS: add a fixture under "Rich content blocks" in `apple/InlineMac/Features/Playground/DeveloperPlaygroundMessageCatalog.swift`; Window > Open Playground (⌥⌘P) in a debug build.
   - iOS: add it to `apple/InlineMessageTests/AgentBlocksCatalogTests.swift`; run `xcodebuild test -scheme "Inline Message Tests" -only-testing:InlineMessageTests/AgentBlocksCatalogTests` on one simulator with `TEST_RUNNER_AGENT_BLOCKS_SNAPSHOT_DIR=<dir>` for light and dark PNG sheets.

The current surface-to-block mapping is the recipe table in `cli/src/bridge/v2/blocks/mod.rs`. Spec: `../secret-sauce/.context/2026-11-15-native-agent-blocks.md`.
