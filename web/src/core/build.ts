/** This build's ID. Build IDs sort lexically; the newest build leads. */
export const BUILD_ID: string = typeof __INLINE_BUILD_ID__ === "string" ? __INLINE_BUILD_ID__ : "0000-00-00T00:00:00.000Z"

/** The release, package.json's version ("0.1.0"). Both fall back when tests run without the build's constants. */
export const APP_VERSION: string = typeof __INLINE_VERSION__ === "string" ? __INLINE_VERSION__ : "0.0.0"

/** The release as people read it: an alpha until 1.0. */
export const APP_VERSION_LABEL = `${APP_VERSION}${APP_VERSION.startsWith("0.") ? " alpha" : ""}`
