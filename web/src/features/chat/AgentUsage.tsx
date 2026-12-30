/** How much of an agent's limits and of its context is used, as bars. */

import { Progress, sx } from "@inline/ui/solid"
import { color } from "@inline/ui/tokens/color.stylex"
import { font } from "@inline/ui/tokens/font.stylex"
import type { AgentMeter, AgentUsage } from "@inline/view/features"
import * as stylex from "@stylexjs/stylex"
import { For, Match, Show, Switch } from "solid-js"

export function AgentUsageList(props: { usage: AgentUsage; name: string; loading: boolean }) {
  return (
    <div {...stylex.attrs(styles.list)}>
      <Switch fallback={<p {...stylex.attrs(styles.quiet)}>No usage reported yet. It shows after {props.name}’s next turn.</p>}>
        <Match when={props.usage.limits.length > 0 || props.usage.context}>
          <For each={props.usage.limits} keyed={(meter) => meter.id}>
            {(meter) => <AgentMeterRow meter={meter()} />}
          </For>
          <Show when={props.usage.context}>{(meter) => <AgentMeterRow meter={meter()} separated={props.usage.limits.length > 0} />}</Show>
        </Match>
        <Match when={props.usage.summary}>{(summary) => <p {...stylex.attrs(styles.quiet)}>{summary()}</p>}</Match>
        <Match when={props.loading}>
          <p {...stylex.attrs(styles.quiet)}>Asking {props.name}…</p>
        </Match>
      </Switch>
    </div>
  )
}

/** One limit: its name, when it starts again, how much is used, and the bar. */
export function AgentMeterRow(props: { meter: AgentMeter; separated?: boolean }) {
  return (
    <div {...sx(styles.meter, props.separated && styles.separated)}>
      <div {...stylex.attrs(styles.words)}>
        <span {...stylex.attrs(styles.title)}>
          <span dir="auto">{props.meter.title}</span>
        </span>
        <Show when={props.meter.detail}>
          <span dir="auto" {...stylex.attrs(styles.detail)}>
            {props.meter.detail}
          </span>
        </Show>
        <span {...stylex.attrs(styles.detail, styles.number)}>{props.meter.percent}%</span>
      </div>
      <Progress label={props.meter.title} value={props.meter.percent / 100} tone={props.meter.percent >= 90 ? "warning" : undefined} />
    </div>
  )
}

const styles = stylex.create({
  list: { display: "flex", flexDirection: "column", gap: "12px" },
  meter: { display: "flex", flexDirection: "column", gap: "5px", fontSize: font.sizeCallout },
  separated: { paddingBlockStart: "12px", borderBlockStartWidth: "1px", borderBlockStartStyle: "solid", borderBlockStartColor: color.separator },
  words: { display: "flex", alignItems: "baseline", gap: "8px" },
  title: { flexGrow: 1, minInlineSize: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  detail: { flexShrink: 0, color: color.secondaryLabel },
  number: { fontVariantNumeric: "tabular-nums" },
  quiet: { margin: 0, color: color.secondaryLabel, fontSize: font.sizeCallout, lineHeight: font.lineHeightBody },
})
