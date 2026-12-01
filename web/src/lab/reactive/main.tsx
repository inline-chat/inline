/**
 * Reactive lab: 10,000 synthetic rows in a windowed list on the real view
 * store, with two loads. See lab-model.ts for what is measured.
 *
 * Measure a production build with 4x CPU throttling. Budgets
 * (web/docs/performance.md): streaming under 4 ms scripting per update with
 * no component run and one DOM change; 60 rows a second with no frame over
 * 32 ms.
 */

import { attach, createModel } from "@inline/reactive/solid"
import type { RowKey } from "@inline/core-protocol"
import { countRender, createRenderCounter } from "@inline/reactive/solid/testing"
import { render } from "@solidjs/web"
import { For } from "solid-js"
import { createLab, ROW_COUNT, ROW_HEIGHT, type Lab } from "./lab-model"
import "./lab.css"

const counter = createRenderCounter()

function Row(props: { lab: Lab; rowKey: RowKey }) {
  countRender("row")
  const row = () => props.lab.store.rowByKey(props.rowKey).get()
  const message = () => {
    const value = row()
    return value?.kind === "message" ? value : undefined
  }
  return (
    <div class={["lab-row", { "lab-row-out": !!message()?.out }]}>
      <span class="lab-row-id">{message()?.messageId}</span>
      <span class="lab-row-text">{message()?.text}</span>
    </div>
  )
}

function Rows(props: { lab: Lab }) {
  countRender("list")
  return (
    <div class="lab-rows" style={{ "--lab-offset": `${props.lab.viewport.offset.get()}px` }}>
      <For each={props.lab.viewport.visible.get()}>{(key) => <Row lab={props.lab} rowKey={key} />}</For>
    </div>
  )
}

function Viewport(props: { lab: Lab }) {
  return (
    <div
      class="lab-viewport"
      ref={attach(props.lab.viewport.attach)}
      style={{ "--lab-total": `${ROW_COUNT * ROW_HEIGHT}px`, "--lab-row-height": `${ROW_HEIGHT}px` }}
    >
      <div class="lab-spacer">
        <Rows lab={props.lab} />
      </div>
    </div>
  )
}

function Stats(props: { lab: Lab }) {
  const stats = () => props.lab.stats.get()
  const ms = (value: number) => `${value.toFixed(2)} ms`
  return (
    <dl class="lab-stats">
      <dt>Load</dt>
      <dd>{props.lab.load.get()}</dd>
      <dt>Updates measured</dt>
      <dd>{stats().updates}</dd>
      <dt>Scripting per update (last / mean / p95 / max)</dt>
      <dd>
        {ms(stats().lastMs)} / {ms(stats().meanMs)} / {ms(stats().p95Ms)} / {ms(stats().maxMs)}
      </dd>
      <dt>Rows created (last update / max)</dt>
      <dd>
        {stats().lastRows} / {stats().maxRows}
      </dd>
      <dt>DOM changes in the list (last update / max)</dt>
      <dd>
        {stats().lastMutations} / {stats().maxMutations}
      </dd>
      <dt>List components created (last update)</dt>
      <dd>{stats().lastLists}</dd>
      <dt>Longest frame, last second</dt>
      <dd>{ms(stats().longestFrameMs)}</dd>
    </dl>
  )
}

function LabPage() {
  const lab = createModel(() => createLab(counter))
  return (
    <main class="lab">
      <header class="lab-header">
        <h1>Reactive lab</h1>
        <p>{ROW_COUNT.toLocaleString()} rows on the view store. Measure a production build with 4x CPU throttling.</p>
        <div class="lab-actions">
          <button type="button" onClick={() => lab.start("stream")}>
            One row, 60 updates a second
          </button>
          <button type="button" onClick={() => lab.start("spread")}>
            60 different rows a second
          </button>
          <button type="button" onClick={() => lab.stop()}>
            Stop
          </button>
          <button type="button" onClick={() => lab.resetSamples()}>
            Reset numbers
          </button>
        </div>
        <Stats lab={lab} />
      </header>
      <Viewport lab={lab} />
    </main>
  )
}

const container = document.getElementById("root")
if (container) render(() => <LabPage />, container)
