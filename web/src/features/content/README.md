# Message content views

Everything a message holds beyond its text: photos, videos, GIFs, stickers, documents, voice notes, rich blocks and agent cards, link previews and external tasks, bot buttons, service rows, the forward line and the reply thread summary. The views render the framework-free models from `@inline/chat-ui` (`media/`, `blocks/`, `attachments/`, `service/`) and compute nothing those models already compute. Lifecycle (decode-then-reveal, GIF playback, voice playback, forms, timers) lives in framework-free controllers here, unit-tested without a DOM.

Lab: `web/lab-content.html` (`src/lab/content/`). `?appearance=dark&theme=pink&dir=rtl` sets the starting state; `own=1` draws every row as the viewer's own.

## Plugging into a message row

```tsx
import { createContentEnv, MessageContent } from "~/features/content"

const env = createContentEnv({ handlers, names, me, canUse })        // once per list (or app)
const content = slottedContent((message, slot) => (
  <MessageContent message={message()} env={env} sections={CONTENT_SLOT_SECTIONS[slot]} />
))
const context: MessageRowContext = { times, isDM, handlers, content }
```

The row decides which slots a message fills and where they go (`features/message/README.md`, "Content slots"); `sections` picks what one slot draws, in the fixed order of `allSections`. Keep `env` and `content` stable: a new `env` rebuilds every row's content. Render service messages (`row.service`) with `ServiceRow` instead of a message row; it returns null for a transcript turn by its own speaker, which is an ordinary message.

## Components

| Component | Props | Notes |
| --- | --- | --- |
| `MessageContent` | `message: MessageRow`, `env: ContentEnv`, `sections?: readonly ContentSection[]`, `highlightRanges?` | One per row. Creates a `RowContent` (model memo, disclosure state, buttons in flight) with `createDerivedModel` from env, row ID and tone (`message.out`), and keys everything under it on that `RowContent`. A fresh row copy rebuilds the models through `ContentMemo`; one memo per section stops an unchanged part from updating. |
| `ServiceRow` | `message`, `env`, `itemKey?` | A whole timeline row (centered pill; transcripts start-aligned, full width). Link segments call `onServiceLink`. |
| `ForwardLine`, `RepliesSummary` | `model`, `ctx: RowContent` | Exported for a row that places them itself. The summary (Mac `ReplyThreadSummaryView`: 260 px wide, 30 high, 46 with a title) takes its colors from the text around it, so it stands in either bubble and under a sticker. |
| `VisualMedia`, `DocumentRow`, `BlockImage`, `Album`, `PhotoBox` | model plus `ctx` | Media pieces. A photo or video of a message fills the place and takes the corners the row gives it. `PhotoBox` is a non-interactive photo of known size for use inside links and cards. |
| `VoiceRow` (`VoiceRow.tsx`) | `model`, `raw`, `ctx`, `owner?` | The Mac's one-line voice note: play or pause, the waveform, the time. See "Voice notes". |
| `AlbumGrid`, `AlbumFiles` | `rows`, `env` | An album drawn as one message: its pictures as a grid, its files under each other. |
| `RichBlocks`, `BlockView` | `blocks` / `block`, `ctx` | One component per block kind. Blocks are listed by key (`<For keyed>`); a new node for a key updates that block's bindings, never recreates its view (a form keeps its answers). |
| `FormView` | model plus `ctx` | |
| `Attachments`, `UrlPreviewCard`, `ExternalTaskCard` | model plus `ctx` | A preview asks for 260 px and fills a wider bubble; its words never make the bubble wider (`card`). Compact (40 px): picture, title, one line of details. Large: a picture or video across the top at its own ratio, 300 px high at most, then the title, the details and the author's line; a post on X as its words. A task's card stays 260 px wide. |
| `ButtonRows`, `CardButtons` | model plus `ctx` | Rows of equal buttons as wide as the bubble above them (180 px at least), and a card's bordered ones. Why somebody cannot use a button stands once under all of them, and names the button to a screen reader. |

### What the text sizes and cards follow

Everything a message says is on the scale of its text (`chatText.messageFontSize`, 13 px by default): headings, code, tables, captions and the space between blocks are shares of it. Badges, cards' buttons and file rows keep their size, as on the Mac. Blocks take their direction from their own text (`block-layout.ts`); code and diffs are always left to right.

Cards, callouts, forms and diffs have red, green and blue parts that an own bubble's accent would swallow, so there they stand on the gray of others' bubbles: `RowContent.onCard()` hands what is inside a `ctx` that draws for that ground (`cardOnAccent`). A muted color is a share of the text's color (`quietTone(ctx)`, `faintTone(ctx)`), never a fixed gray.

### `ContentEnv` (`createContentEnv(input)` fills defaults)

| Field | Default | Notes |
| --- | --- | --- |
| `sources: MediaSources` | `cdnMediaSources()` | `photo(photo, box)`, `video(video)`, `voice(voice)` return a `MediaSource`: a `state` signal (`pending`, `ready` with a URL, `failed`) and `retry()`. Called while rendering: cheap, and the same source for the same input. The default uses the rows' signed `cdnUrl` after the link allowlist and never refreshes; the media scheduler replaces it. |
| `previews: PreviewUrls` | new | Object URLs for blurred previews, ref-counted by bytes identity, revoked after the last user (a same-task remount keeps the URL). Call `dispose()` on sign-out. |
| `loaded: LoadedMedia` | one per `sources` (512) | URLs and photos already revealed this session: a row that comes back, or a pane built again over the same media layer, shows its image without the fade. |
| `playback: VoicePlayback` | new | Plays the list's voice notes, apart from their rows. See "Voice notes". |
| `gif: GifPlaybackController` | new | GIFs play muted and looped while visible, the page is visible and motion is allowed. |
| `handlers: ContentHandlers` | `{}` | See below. A missing handler disables its control. |
| `downloads: RowDownloads` | none | Saving a row's file: `progress(rowId)` (tracked; undefined unless the file is on its way), `start(rowId, media)`, `cancel(rowId)`. The app passes the session's `FileDownloads`. Without it, and for a message that is still being sent, Download is disabled. |
| `names: ContentNames` | `{}` | `user(id)` → `{ name, seed?, photoUrl? }` (task headlines, reply avatars), `forwardTitle(forward)`. |
| `me`, `canUse(grant)` | none | The viewer, for the forward target; the grant check for buttons and forms (without it everything is enabled and the server decides). |
| `layout` | `{}` | `availableWidth` (default 420), `style` (`bubble` / `minimal`), `locale`. |
| `text`, `links`, `now` | none | Passed to the block tree (phone links, app origins; `now()` in seconds expires task suggestions). |
| `debug` | none | `onBlockRender(rowId, key)`, `onMediaStatus(rowId, key, status)`. Called during render; labs only. |

### Voice notes (`playback`)

`VoiceRow` is 28 px high and as wide as the note is long (132 px and 6 more a second, up to 240). The bars are one SVG path, fitted between a play button and the time. The part that was played is a second copy of them, uncovered by a clip that moves in a straight line between two reports of the player. While a note that was asked for is on its way the button becomes the ring with its percentage, and "Failed" with a retry button says that it cannot be had.

`VoicePlayback` (`voice-playback.ts`) owns the `<audio>` elements, so a note plays on when the timeline takes its row away, and the row shows it playing when it is back (rows are known by their ID). One note plays at a time in the whole app. It stops when the pane leaves the chat (`ChatContent` calls `stop`), because nothing on screen could pause it then, and when recording starts (`pauseAll`). A note left part-way goes on from there the next time, as long as the pane lives. Play is never disabled: a note that is not on the device (outside the auto-download limits, or one that failed) is asked for and starts when it comes.

### The media layer (`sources`)

`createContentEnv` defaults to `cdnMediaSources` (the row's signed `cdnUrl`). The app passes the real layer, `createCoreMediaSources` from `features/media` (see its README), which implements the same interface over the core's `media` query. The interface grew additively on 17 November for it:

- `photo(photo, box, owner?, thumbnail?)`, `video(video, owner?)`, `voice(voice, owner?)`: `owner` (`MediaOwner`: chat, message ID, the local attachment ID of a send, client key, row state) names the message whose own media this is; `MessageContent` builds it with `RowContent.mediaOwner(row)` (one object per distinct value) and passes it to `VisualMedia`, `DocumentRow` and `VoiceRow` as the optional `owner` prop. Block images and link previews are asked for without one.
- `MediaSource.part?`: every media box (photo, video, GIF, sticker, block image, `PhotoBox`, document, voice) hands its element to it with `attach`, so a layer that loads on demand holds the bytes while the box is on the page and can watch its visibility. A GIF's box holds both its thumbnail and its video.
- `MediaSourceState.pending.progress?`: download progress, when known.
- `upload?(owner)`: an `UploadSource` (`state`: phase and fraction; `part`; `cancel()`; `resend()`) for a send from this device. `UploadOverlay` draws it inside the box while the row is `sending` (a progress ring with "Cancel Upload") or `failed` ("Resend"); a document without a thumbnail shows it in its 36 px icon slot. Nothing changes size: the overlay is an absolute layer or takes the slot's fixed size.

**Files on their way** (`TransferViews.tsx`; the pure rules are in `transfer.ts`). An upload and a download use one ring, whose glyph stops it. A document's Download button itself becomes the ring (one button, so focus stays on it) and its size reads "1.2 MB / 5 MB"; a photo or video being saved from the message's menu has the ring over it, in place of the play glyph.

`ContentHandlers` extends `MessageTextHandlers` (`onMention`, `onThreadRef`, `onBotCommand`, `onAppLink`, `onExternalLink`) with: `onOpenMedia({ rowId, key, kind, photo, video, index? })`, `onSubmitForm({ rowId, formId, values })` (resolve on success, reject to let the user retry), `onAction({ rowId, button })` (callback, copy, compose, open link, confirm; return a promise to show a spinner on a callback), `onCompose(text)`, `onOpenPeer(peer)`, `onForward(target)`, `onOpenReplies({ rowId, chatId })`, `onServiceLink(link)`, `onCopyText(text)`.

## Invariants

- **Final size in the first frame.** Visual media, block images and link-preview media boxes take their width from the model and their height from `aspect-ratio`, so a narrow column scales them without a later reflow. Albums, documents, voice notes, task cards and widget placeholders have fixed sizes. Loading, failing, retrying and revealing happen inside the box (absolute layers).
- **Preview, then decoded image.** The blurred preview is the box's background from the row's bytes (an object URL set through the CSSOM, never a `data:` string or inline `<style>`). The image sits at opacity 0 and is shown after `img.decode()` (GIFs after `loadeddata`); reduced motion makes the fade 0 ms. A failed load shows a quiet retry button inside the box.
- **Native elements.** `<img>` (`decoding="async"`), `<video>` for GIFs only (muted, looped, `playsInline`, `preload="metadata"`, poster first; not mounted under reduced motion), an `<audio>` outside the document behind our own control. Nothing here fetches; only elements' own `src` loads. No iframes: a widget is a placeholder of its reserved height.
- **Streaming updates one block.** `ContentMemo` passes every model through `reuseTree` and the block tree through `updateBlockTree`, so unchanged parts keep identity across fresh row copies; each view reads its own node, so only the changed block's bindings run. Views are Solid: components run once, and an element handed to a controller with `attach` is keyed (`<Show keyed>`) on that controller when it can change (a new source, a new URL's reveal, a new player).
- **Links** come only from the allowlist (`safeLink` output in the models): previews, task cards and `openUrl` buttons are anchors with `target="_blank" rel="noopener noreferrer"` and call `onExternalLink` first. A refused URL leaves text, or a disabled button with "This action isn’t available".
- **Secrets.** A secret form field is a password input that never starts filled; answers live in the `FormController` for the life of the view only and secret ones are emptied after a successful submit.
- **One submit.** `FormController` wraps `chat-ui`'s `beginSubmit` / `submitSucceeded` / `submitFailed`. Its button takes keyboard focus as the answers go out and keeps it (`aria-disabled`, not `disabled`), so "Sent" is said and nobody loses their place.
- No effects, Suspense or HTML sinks in views; StyleX with the kit's tokens (`chatText` for message text), logical properties, `dir` from the model or `auto`.

## Controllers (framework-free, unit-tested)

`RevealController` (`url`, `kind`, `loaded`, `onStatus`; `status`, `instant`, `part`, `retry`), `PreviewUrls`, `LoadedMedia`, `GifPlaybackController` (injectable visibility, page and motion conditions), `VoicePlayback`, `FormController` + `formLockReason`, `ActionRunner` + `presentButton`, `ElapsedTimer`, `TransientFlag`, `ContentMemo`, `DisclosureState`, `messageHasContent`, `cdnMediaSources`, `splitFileName`.

Tests: `bunx vitest run src/features/content` from `web/` (Node, fakes for elements and a manual clock; `media-owner.test.ts` covers `RowContent.mediaOwner` and the upload rules; `MessageContent.test.tsx` mounts content in happy-dom and checks that a fresh row copy runs no component and changes no DOM).

## Lab

`lab-content.html`: every media kind (fast, slow, failing once, never arriving, missing), every block kind and status, every agent card state, forms (type "fail" as the release name to see a refused submit), attachments, button behaviors, headers and service rows, in real `MessageRowSignalView` rows; a streaming agent message with per-block render counts; and a height check. All bytes are made in the page: pictures on a canvas, real stripped thumbnails from a small encoder against `strippedJpeg`'s header, WAV voice notes, GIFs recorded to WebM with `MediaRecorder`. Block counts are `onBlockRender` calls: one per block node a view is given.

Automation: `globalThis.__contentLabControl` has `setAppearance("light" | "dark" | "system")`, `setTheme(id)`, `setDirection("ltr" | "rtl")`, `setCanApprove(bool)`, `setSlowDelay(ms)`, `reloadMedia()`, `checkHeights()` (resolves to the results), `startStream(rate)`, `stopStream()`, `resetStream()`, `streamCounts()`. `globalThis.__contentLab` exposes `log`, `heights`, `streaming`, `blockRenders` and `rows`.

## Check in a real browser

Not checkable in Node; use the lab from a production build (`bunx vite build -c tooling/vite.labs.config.ts`):

- Height check: every row "yes" (before equals after) in light, dark, right to left and at a narrow width.
- Previews paint blurred immediately; images fade in after decode, without a jump; under reduced motion they appear without a fade and GIFs show a still frame.
- The failing photo and album item show a retry button inside the box; retry loads them.
- Streaming at 30 and 60 updates a second: only the growing paragraph's count rises; the heading and disclosure stay at 1.
- Code blocks, tables, diffs, albums and long commands scroll sideways inside themselves, never the page.
- Disclosures open and close with the keyboard (Enter and Space on the summary); toggles survive streaming updates; the running one shows a live timer and a shimmer (none under reduced motion).
- Forms: keyboard complete; one submit; the secret field is empty after a successful submit; a refused submit returns to editing with the message.
- Buttons: the callback shows a spinner for 1.5 s; the unavailable and gated buttons are disabled, with the reasons under the rows; "Viewer can approve" enables the gated ones.
- In an own bubble (`?own=1`, light and dark): cards, callouts, forms and diffs on gray, the rest in white tones; nothing unreadable on the accent color.
- Voice: play, pause, seek by click and with arrow keys (mirrored in right to left); starting one note stops the other, which keeps its place. In the app, scroll a playing note far away and back: it plays on and its row shows it.
- Production content policy: no violations in the console (blob images, media and the preview backgrounds are allowed by `img-src` and `media-src`).
- Forced colors and `prefers-contrast: more`: cards, chips and buttons keep visible borders.
