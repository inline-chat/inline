import type {
  AuthBeginRequest,
  AuthBeginResult,
  AuthBeginBrowserRequest,
  AuthBeginBrowserResult,
  AuthBrowserStatusRequest,
  AuthBrowserStatusResult,
  AuthCompleteRequest,
  AuthCompleteResult,
  AuthMoveKeyRequest,
  AuthMoveKeyResult,
  AuthUpgradeSessionRequest,
  AuthUpgradeSessionResult,
} from "@inline-chat/protocol/core"
import type {
  InlineProtocolApplicationContext,
  InlineProtocolApplicationOperations,
} from "./application"
import { InlineProtocolAuthOperations } from "./auth"
import { moveInlineProtocolKey, type InlineProtocolKeyMoveDependencies } from "./moveKey"

export class InlineProtocolOperations implements InlineProtocolApplicationOperations {
  constructor(
    private readonly auth: InlineProtocolAuthOperations,
    private readonly keyMove: InlineProtocolKeyMoveDependencies,
  ) {}

  authBegin(input: AuthBeginRequest, context: InlineProtocolApplicationContext): Promise<AuthBeginResult> {
    return this.auth.begin(input, context)
  }

  authComplete(input: AuthCompleteRequest, context: InlineProtocolApplicationContext): Promise<AuthCompleteResult> {
    return this.auth.complete(input, context)
  }

  authBeginBrowser(input: AuthBeginBrowserRequest, context: InlineProtocolApplicationContext): Promise<AuthBeginBrowserResult> {
    return this.auth.beginBrowser(input, context)
  }

  authBrowserStatus(input: AuthBrowserStatusRequest, context: InlineProtocolApplicationContext): Promise<AuthBrowserStatusResult> {
    return this.auth.browserStatus(input, context)
  }

  authUpgradeSession(input: AuthUpgradeSessionRequest, context: InlineProtocolApplicationContext): Promise<AuthUpgradeSessionResult> {
    return this.auth.upgradeSession(input, context)
  }

  authMoveKey(input: AuthMoveKeyRequest, context: InlineProtocolApplicationContext): Promise<AuthMoveKeyResult> {
    return moveInlineProtocolKey(input, context, this.keyMove)
  }
}
