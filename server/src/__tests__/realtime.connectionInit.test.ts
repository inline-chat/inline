import { describe, expect, test } from "bun:test"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { handleConnectionInit } from "@in/server/realtime/handlers/_connectionInit"
import { db } from "@in/server/db"
import { sessions } from "@in/server/db/schema"
import { eq } from "drizzle-orm"
import { connectionBackgroundWork } from "@in/server/ws/backgroundWork"
import { ConnVersion, connectionManager } from "@in/server/ws/connections"

setupTestLifecycle()

describe("handleConnectionInit", () => {
  test("falls back to build number and stores valid os version", async () => {
    const user = await testUtils.createUser("connection-init@test.com")
    const { token, session } = await testUtils.createSessionForUser(user.id, { clientType: "macos" })
    const connectionId = "test-connection"
    connectionManager.addConnection(
      { id: connectionId, close() {}, subscribe() {} } as never,
      ConnVersion.REALTIME_V1,
    )

    try {
      await handleConnectionInit(
        {
          token,
          clientVersion: "unknown",
          buildNumber: 123,
          osVersion: "15.2.1",
          layer: 2,
          supportsWorking: true,
        },
        {
          userId: 0,
          sessionId: 0,
          connectionId,
          sendRaw() {},
          sendRpcReply() {},
        },
      )

      // Authentication returns before the detached metadata write completes.
      await connectionBackgroundWork.waitForIdle()

      const updatedSession = await db
        .select({ clientVersion: sessions.clientVersion, osVersion: sessions.osVersion })
        .from(sessions)
        .where(eq(sessions.id, session.id))
        .limit(1)
        .then((rows) => rows[0])

      expect(updatedSession?.clientVersion).toBe("123")
      expect(updatedSession?.osVersion).toBe("15.2.1")
      expect(connectionManager.getConnection(connectionId)?.supportsWorking).toBe(true)
    } finally {
      connectionManager.removeConnection(connectionId)
    }
  })

  test("stores a CLI prerelease version, which Apple clients never send", async () => {
    const user = await testUtils.createUser("connection-init-cli@test.com")
    const cli = await testUtils.createSessionForUser(user.id, { clientType: "cli" })
    const mac = await testUtils.createSessionForUser(user.id, { clientType: "macos" })
    const connectionIds = ["test-connection-cli", "test-connection-mac"]
    for (const id of connectionIds) {
      connectionManager.addConnection({ id, close() {}, subscribe() {} } as never, ConnVersion.REALTIME_V1)
    }

    try {
      for (const [index, { token }] of [cli, mac].entries()) {
        await handleConnectionInit(
          { token, clientVersion: "0.7.27-alpha.13", buildNumber: 7, layer: 2 },
          { userId: 0, sessionId: 0, connectionId: connectionIds[index]!, sendRaw() {}, sendRpcReply() {} },
        )
      }
      await connectionBackgroundWork.waitForIdle()

      const versionOf = (id: number) =>
        db
          .select({ clientVersion: sessions.clientVersion })
          .from(sessions)
          .where(eq(sessions.id, id))
          .then((rows) => rows[0]?.clientVersion)

      expect(await versionOf(cli.session.id)).toBe("0.7.27-alpha.13")
      expect(await versionOf(mac.session.id)).toBe("7")
    } finally {
      for (const id of connectionIds) connectionManager.removeConnection(id)
    }
  })
})
