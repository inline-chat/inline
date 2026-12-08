/**
 * Helper function to find the title property from the database schema
 * @param database - The Notion database object
 * @returns The name of the title property or null if not found
 */
export function findTitleProperty(database: any): string | null {
  const properties = database.properties || {}

  for (const [propertyName, propertyConfig] of Object.entries(properties)) {
    if ((propertyConfig as any).type === "title") {
      return propertyName
    }
  }

  return null
}

/**
 * Helper function to extract task title from properties data
 * @param propertiesData - The properties data object
 * @param titlePropertyName - The name of the title property
 * @returns The task title or null if not found
 */
export function extractTaskTitle(propertiesData: Record<string, any>, titlePropertyName: string | null): string | null {
  if (!titlePropertyName || !propertiesData[titlePropertyName]) {
    return null
  }

  const titleProp = propertiesData[titlePropertyName]
  return titleProp?.title?.[0]?.text?.content || null
}

/**
 * Helper function to get property information for AI context
 * @param database - The Notion database object
 * @returns A string describing the available properties and their types
 */
export function getPropertyDescriptions(database: any): string {
  const properties = database.properties || {}
  const descriptions: string[] = []

  Object.entries(properties).forEach(([propertyName, propertyConfig]: [string, any]) => {
    const propertyType = (propertyConfig as any).type
    descriptions.push(`"${propertyName}" (${propertyType})`)
  })

  return descriptions.join(", ")
}
