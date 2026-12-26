import { AgentRunState, AgentSessionControl, Method, RpcError_Code, type RpcCall } from "@inline-chat/protocol/core"
import { describe, expect, it } from "vitest"
import { DemoServerModel } from "./demo-server-model"
import { createTeamAccount } from "./demo-team"
import { chatInputPeer, type ModelPush } from "./server-model"

/** The team demo's agent works in one chat until it is stopped. */
describe("the demo's agent at work", () => {
  it("runs until it is stopped, and says so on the way", () => {
    const account = createTeamAccount({ scale: "team", seed: 1, anchor: 1_800_000_000 })
    const server = new DemoServerModel(account, { now: () => 1_800_000_000 })
    for (const plan of account.chats) server.installChat(plan)
    const later: Array<() => void> = []
    server.schedule = (_delay, run) => void later.push(run)
    const pushes: ModelPush[] = []
    const session = server.connect((push) => pushes.push(push))
    const call = (input: RpcCall["input"]) => server.handleRpc(session.id, Method.UNSPECIFIED, input)
    const sessions = (chatId: bigint) => {
      const outcome = call({ oneofKind: "getAgentSessionStates", getAgentSessionStates: { peerId: chatInputPeer(chatId) } })
      return "result" in outcome && outcome.result.oneofKind === "getAgentSessionStates" ? outcome.result.getAgentSessionStates.sessions : []
    }
    const chatId = account.agentAtWork!
    expect(account.chats.find((chat) => chat.id === chatId)?.title).toBe("Checkout is slow in Safari")
    expect(sessions(account.chats[0]!.id)).toEqual([])
    const [working] = sessions(chatId)
    expect(working?.state?.runState).toBe(AgentRunState.WORKING)
    const stop = { agentSessionId: working!.id, op: AgentSessionControl.STOP }
    expect(call({ oneofKind: "controlAgentSession", controlAgentSession: { ...stop, agentSessionId: 9n } })).toMatchObject({
      error: { code: RpcError_Code.BAD_REQUEST },
    })
    expect(call({ oneofKind: "controlAgentSession", controlAgentSession: stop })).toHaveProperty("result")
    for (const run of later.splice(0)) run()
    const states = pushes.flatMap(({ updates }) =>
      updates.flatMap(({ update }) => (update.oneofKind === "agentSessionState" ? [update.agentSessionState.agentSession!.state!] : [])),
    )
    expect(states.map(({ runState }) => runState)).toEqual([AgentRunState.STOPPING, AgentRunState.IDLE])
    expect(states[1]!.revision > states[0]!.revision && states[0]!.revision > working!.state!.revision).toBe(true)
  })
})
