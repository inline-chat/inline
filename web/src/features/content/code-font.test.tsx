// @vitest-environment happy-dom
/**
 * Browsers give `<code>` a font of its own (Courier on a Mac), so inside a
 * `<pre>` it does not take the block's monospaced font by itself.
 */
import type { ContentBlock, MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID, UserID } from "@inline/ids"
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, expect, it } from "vitest"
import { readStylexStyles } from "../../../packages/ui/src/theme/stylex-source"
import { MessageRowView } from "../message"
import { createContentEnv } from "./env"
import { MessageContent } from "./MessageContent"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

let mounted: Mounted | undefined
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

const message = (extra: Partial<MessageRow>): MessageRow => ({
  kind: "message",
  id: "7:1",
  chatId: "7" as ChatID,
  messageId: "1" as MessageID,
  fromId: "9" as UserID,
  out: false,
  date: 1,
  text: "let a = 1",
  state: "sent",
  ...extra,
})
const whole = { offset: 0, length: 9 }
const blocks = (block: ContentBlock) => message({ blocks: [block] })
const fontsOfCode = () => [...mounted!.container.querySelectorAll("pre > code")].map((code) => code.className)

it("code has the font of the block it is in: in a message, an agent's code and a command to approve", () => {
  const env = createContentEnv({})
  const context = { times: { time: () => "12:00", tooltip: () => "" }, isDM: true, handlers: {} }

  mounted = mount(() => <MessageRowView message={message({ entities: [{ type: "pre", offset: 0, length: 9 }] })} firstInGroup lastInGroup context={context} />)
  expect(fontsOfCode()).toEqual(["blockFont"])
  mounted.unmount()

  mounted = mount(() => <MessageContent message={blocks({ kind: "code", text: whole })} env={env} />)
  expect(fontsOfCode()).toEqual(["blockFont"])
  mounted.unmount()

  mounted = mount(() => (
    <MessageContent
      message={blocks({ kind: "approval", subject: "command", command: whole, state: "pending", actionIds: [], children: [] })}
      env={env}
    />
  ))
  expect(fontsOfCode()).toEqual(["blockFont"])

  const { blockFont } = readStylexStyles("src/features/message/code-font.ts")
  expect(blockFont).toEqual({ fontFamily: "inherit" })
})
