export function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    return objectValue(JSON.parse(text))
  } catch {
    return null
  }
}
