/** The operating system whose shortcuts apply. Detection takes its input by injection. */

export type OS = "mac" | "windows" | "linux"

/** The parts of `navigator` used for detection. */
export type NavigatorLike = {
  readonly userAgentData?: { readonly platform?: string } | undefined
  readonly platform?: string
  readonly userAgent?: string
}

/**
 * The OS whose modifier conventions apply. Apple platforms (including iPad
 * with a keyboard) use Cmd; everything else uses Ctrl, and anything that is
 * not Mac or Windows is treated as Linux.
 */
export const detectOS = (navigator: NavigatorLike | undefined): OS => {
  const hint = `${navigator?.userAgentData?.platform ?? ""} ${navigator?.platform ?? ""} ${navigator?.userAgent ?? ""}`.toLowerCase()
  if (/mac|iphone|ipad|ipod|ios/.test(hint)) return "mac"
  if (/win/.test(hint)) return "windows"
  if (/linux|x11|cros|android|bsd/.test(hint)) return "linux"
  return "windows"
}
