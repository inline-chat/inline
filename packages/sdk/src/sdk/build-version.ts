// `bun run build` overwrites the compiled `dist/sdk/build-version.js` with this
// package's version (scripts/stamp-version.mjs). Source stays unset so dev and
// tests fall back to reading package.json next to `src/`.
export const BUILD_VERSION: string | undefined = undefined
