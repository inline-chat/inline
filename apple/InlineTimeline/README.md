# InlineTimeline

Custom list engine for chat timelines (no NSTableView, NSScrollView or UICollectionView).
It places rows around a reading row, applies every change (rows, heights, insets, scroll)
as one transaction, and animates on its own clock.

## Layers

- `TimelineCore` (no UIKit/AppKit, shared): `TimelineState`, `TimelineSolver` (placement
  around the reading row, insets, coverage of loaded history), scroll physics and
  NSScrollView's fling curve, row index, sticky pins, floating-header geometry, timings.
- `TimelineAppKit`: `TimelineListView` for macOS: input, fling (path baked at finger
  lift, run on the render server), pins, floating date, scroll indicator, accessibility.
- `TimelineUIKit`: the iOS list.

Mac host: `apple/InlineMac/Views/MessageList/Timeline/TimelineMessageListAppKit.swift`,
selected by the `experimental.macTimelineList` setting (on by default in Debug and tip builds).

## Host contract (`TimelineRows`, macOS; iOS uses a subset)

- `height(id, width)`: row height at a list width; called often, so cache.
- `make(id, width)` / `update(id, view, width, timing)` / `recycle(id, view)`: row views.
  An animated `update` should move the row's insides on `timing`.
- `pin(id, view)`: a sticky view the row holds (avatar), kept to the bottom edge (bubble
  style) or top edge (`TimelinePin(view:top:…)`, minimal style); `spanTop`, `spanEnd`,
  `spanStart` describe its group.
- `passage(id, offset, from, to)`: where content inside a tall row moves between widths,
  so a resize keeps the passage being read.
- `floatingHeader` (optional): one view for the top section's title (the day). With
  `ownInset` and `hidesOwnRow` it takes over the section row's title where it reaches the
  header, the row hides meanwhile, and the next section's row pushes it off.

Everything else goes through `apply(TimelineTransaction(…))`: rows, coverage, scroll
(`.preserve`, `.latest`, `.to(id, alignment)`), insets, changed rows, timing. Call
`invalidate()` when the host goes away; the view can outlive it and must stop motion
and delayed work.

## Invariants

- Reading row (Mac, `readingAnchor`): the lowest row showing at least min(its height,
  44 pt); slivers don't anchor. Default (iOS): the lowest visible row.
- Updates while the reader scrolls land without animation; otherwise on the transaction's timing.
- A moved row is a delete plus an insert (fade out at the old place, fade in at the new).
- Every track an animated change adds starts on one clock, pins included.
- A touch mid-fling stops the content where it will be at the display's next refresh,
  not where it was at the touch.
- At the newest end the list stays pinned; arrivals rise from under the composer.

## Testing

- `swift test --package-path apple/InlineTimeline`: core and AppKit unit tests.
- `apple/TimelineMacLab`: the engine in a lab window with timed rows and a frame probe.
  `swift run -c release TimelineMacLab --suite [id prefixes…] --origin x,y` runs the
  behaviour and performance suite; keep it frontmost on a quiet machine for performance cases.
- `apple/TimelineScrollLab`: NSScrollView prototype and gesture replays
  (`--play nsscroll --log <file>` records real trackpad gestures; `--compare` replays them
  into both lists).
- `scripts/macos/timeline-journey/run.sh <label>`: the Mac app's list on real message rows,
  signed out ([README](../../scripts/macos/timeline-journey/README.md)).
