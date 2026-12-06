# Timeline journey harness (macOS)

Scripted journeys through the Mac message list (`TimelineMessageListAppKit`) with real
message rows on the perf harness's seeded chats: signed out, no server, same history every
launch. One command builds Inline Debug, runs the journeys, captures the window and prints
the numbers.

```sh
scripts/macos/timeline-journey/run.sh <label>                      # all scenarios
JOURNEY=stream,send scripts/macos/timeline-journey/run.sh <label>  # some
NO_BUILD=1 JOURNEY=fling scripts/macos/timeline-journey/run.sh <label>
```

Other env (see the header of `run.sh`): `OUT`, `FRAME`, `SLOT` / `NO_CLAIM=1`,
`CAPTURES=external|inapp|none`, `LIST=table` (run on the old table list), `EXTRA_ARGS`.

Results in `build/timeline-journey/<label>/`: `<label>.jsonl` (one line per scenario),
`<label>-<scenario>-<tag>.png` captures, `<label>-runner.log`, `build.log`.
`report.py <jsonl>` prints the summary again.

## How it runs

- Builds Inline Debug at `-O` with `USE_PRODUCTION_API=NO DEV_HOST=perf-harness.invalid`
  into `build/TimelineJourneyDD`, then launches it with `--perf-harness` (fixture user on a
  throwaway seeded database, `PerfHarnessFixture`) and `-experimental.macTimelineList YES`
  (argument domain only; the stored setting is untouched).
- Runner: `apple/InlineMac/Features/Developer/TimelineJourneyRunner.swift`
  (`--timeline-journey`), started from `AppDelegate`'s DEBUG block.
- Input: synthesized trackpad events sent to the list's `scrollWheel(with:)`; resize via
  mouse events to the window's resize loop. The pointer is never moved.
- Data changes go through the realtime update paths in `PerfHarnessFixture`
  (receive, edit, delete, pending send / confirm).
- The window goes to slot APP of `~/dev/inline-chat/.lab-screen`; `run.sh` claims the slot
  and logs itself in `.running`.

## Measurements

Each `Journey.measure` stretch reports frames, hitches (interval over 1.5× refresh), lost
frames, worst interval, engine performs and their time, rows made, attach time and
main-thread CPU. Per-frame probes add `blankGapMaxPt`, `edgeUncoveredMaxPt`, and
`driftMaxPt` / `driftEndPt` (movement of a tracked edge).

Scenarios are the `scenarios` list in `TimelineJourneyRunner`. Core ones:

| scenario | should hold |
| --- | --- |
| open | rows placed in the open call (first frame), no empty or stale frames |
| fling | no hitches, no blank gaps |
| drag | per-event cost under a frame |
| stream | the newest row's bottom stays put (drift 0); each edit shows within a frame or two |
| stream-reading | the reading row never moves |
| edit, delete | the reading row holds; pinned stays pinned |
| send | the row keeps its view at confirm (no rows made); a send from history returns to the bottom |
| arrive | the newest row's bottom ends on the composer's edge (`*GapPt` 0) |
| resize | pinned bottom / reading row hold, no hitches |
| composer | the newest row keeps its distance to the composer |
| appearance | no rows remade |

## Adding a scenario

1. Add `static func runMyThing(_ j: Journey) async` to `TimelineJourneyRunner`: reach a
   state with `j.show(peer)`, `j.toHistory(list)`, `j.untilRest(list)`; drive it through
   real paths (fixture writes in `PerfHarnessFixture`, `j.flick` / `j.drag` /
   `j.liveResize`); wrap the measured part in `await j.measure(...) { ... }`, store it in
   `j.result`; capture with `await j.capture("tag")` or `j.captureSoon`.
2. Add `Scenario(name: "my-thing", run: runMyThing)` to `scenarios`, and a branch in
   `report.py` if its result has its own shape.
3. New kinds of data go in `PerfHarnessFixture` (Debug only), through the same save and
   publish calls the app's update handlers use.

## Caveats

- Debug `-O` on synthetic data: compare runs of the same rig at similar load (each line
  records the load average).
- Fixture history is local only, so paging stops at the loaded window.
- Drift and blank probes run on the main thread each frame and add a little work.
