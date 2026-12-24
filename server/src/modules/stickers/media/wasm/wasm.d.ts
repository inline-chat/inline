declare module "*.wasm" {
  /** With { type: "file" }: the path of the file, relative to the bundle in a build. */
  const path: string
  export default path
}
