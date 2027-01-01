import { clientTypeEnum } from "@in/server/db/schema/sessions"
import { Log } from "@in/server/utils/log"

type AuthClientType = (typeof clientTypeEnum.enumValues)[number]

const fallbackUnknownClientType: AuthClientType = "api"
const knownClientTypes = new Set<AuthClientType>(clientTypeEnum.enumValues)

export function normalizeAuthClientType(clientType: string | undefined | null, source: string): AuthClientType | undefined {
  const normalized = clientType?.trim()
  if (!normalized) {
    return undefined
  }

  if (isKnownClientType(normalized)) {
    return normalized
  }

  Log.shared.warn("Unknown auth clientType; defaulting", {
    source,
    clientType: normalized,
    fallbackClientType: fallbackUnknownClientType,
  })

  return fallbackUnknownClientType
}

function isKnownClientType(clientType: string): clientType is AuthClientType {
  return knownClientTypes.has(clientType as AuthClientType)
}

const appNames = new Map<string, string>([
  ["ios", "Inline for iOS"],
  ["macos", "Inline for Mac"],
  ["android", "Inline for Android"],
  ["windows", "Inline for Windows"],
  ["linux", "Inline for Linux"],
  ["web", "Inline Web"],
  ["cli", "Inline CLI"],
])

/**
 * The app to name in a sign-in code email. Whoever asks for the code sends the client details, so
 * only these fixed names may reach the email: a device name could carry a scammer's own message.
 */
export const requestingAppName = (clientType: string | undefined | null): string | undefined =>
  clientType ? appNames.get(clientType.trim()) : undefined
