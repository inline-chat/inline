/// <reference types="vite/client" />

declare module "virtual:stylex:runtime"

/** Injected by vite.config.ts. Sorts lexically, newest last. */
declare const __INLINE_BUILD_ID__: string

/** Injected by vite.config.ts: package.json's version, for example "0.1.0". */
declare const __INLINE_VERSION__: string

/** Injected by vite.config.ts: a hash of the source that shapes the boot snapshot (src/app/boot-snapshot/format.ts). */
declare const __INLINE_SNAPSHOT_SHAPE__: string

/**
 * True only in the labs build (tooling/vite.labs.config.ts); `false` in the
 * production config. With `import.meta.env.DEV`, it decides whether the demo
 * and `__inlineApp` are compiled in.
 */
declare const __INLINE_DEMO__: boolean
