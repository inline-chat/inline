# Timeline and composer

## Timeline

`packages/timeline` holds the controller, `src/features/timeline` the view. Real rows in normal flow in one scroll container: selection, find in page and rows of any height then work as the browser means them to. The Mac's behaviour is in `apple/InlineMac/Views/MessageList/MessageListAppKit.swift` and `MessageListViewport.swift`.

**One owner of the scroll position.** Only the timeline controller writes `scrollTop`, and the browser's own scroll anchoring is off. Two owners correct twice and the text jumps.

**The place is a message plus an offset**, never an index or a raw offset. The controller remembers every visible row, and restores by the first that still exists.

- A list resting at the bottom follows new messages. Anyone further up is never moved by them.
- Any wheel, touch or key ends a jump at once.
- When rows above the reader change height, their changes are added up and corrected once, in the same frame. The scroll event that causes is not a person scrolling.
- Media, avatars and previews have their size before they load.
- Safari on iPhone and iPad undoes a position set during a drag or fling. Such corrections are held as a margin until the list rests (`gesture-offset.ts`).
- Rows are drawn a few per frame and cut back to about 200 when nobody is scrolling or selecting. A row costs the browser real time even off screen.

**Opening a chat.** From local rows in the first frame. With unread messages it opens at the unread line, which stays put for the visit. If that part of the history is not on the device, the list stays hidden until it can be placed once. Never join stored rows across a hole in the history, and never mark read past one.

**Streaming.** An agent's message changes up to 60 times a second. Its blocks keep their identity, only the changed one is drawn, at most once a frame.

`bun run lab timeline` runs 25 scroll operations in Chrome and measures drift.

## Composer

`packages/composer` holds the editor, `src/features/composer` the view. The model is `{ text, entities }`, as on the wire. The surface is one `contenteditable`.

- Enter, deleting across a mention, formatting, paste, undo and inserting a mention go through the model.
- Plain typing and input methods are left to the browser and read back from the page. Never redraw during a composition: it breaks Japanese, Persian and Android typing.
- Pasted HTML is parsed in an inert document and turned into text and formatting, never inserted. U+200C stays; Persian needs it.
- Undo history is ours, since changing the page by code breaks the browser's.
- Focus with `preventScroll`.

**Nothing typed is lost.** The draft is saved shortly after typing and when the page hides. Text leaves the composer in the frame of the send; the message, its row and the end of the draft are stored in one commit. A refused send puts the text back, or into the chat's draft if the person has left. What was typed or sent before the core was ready is kept for the next start with its client key (`src/app/kept-text.ts`), so it cannot arrive twice.

**Try by hand after touching the editor**, since tests cannot: Japanese conversion (Enter to accept, then Enter to send), Persian with U+200C and Latin on one line, paste from a document, undo after paste, typing at the edge of a bold word and beside a mention.
