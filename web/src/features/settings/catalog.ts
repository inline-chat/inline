/**
 * The settings pages and the rows on them, as data. Page rows read their
 * titles from here and search indexes the same entries, so the two cannot
 * drift (the Mac app's `SettingsSearchItem` does the same).
 *
 * Page IDs are the `settings` destination's pages (`@inline/view`), so the
 * URL is `/settings/<page>`. Two web pages reuse the nearest Mac page's ID:
 * Keyboard Shortcuts is `hotkeys` and About is `updates`.
 */

import type { SettingsPage } from "@inline/view"

export type SettingsPageId = Extract<
  SettingsPage,
  "account" | "general" | "appearance" | "notifications" | "privacy" | "data" | "sessions" | "bots" | "hotkeys" | "updates"
>

export type SettingsPageSpec = {
  readonly id: SettingsPageId
  readonly title: string
}

/** Mac order and groups (`SettingsCategory.sidebarGroups`), with the pages the web has. */
export const SETTINGS_GROUPS: readonly (readonly SettingsPageSpec[])[] = [
  [{ id: "account", title: "Account" }],
  [
    { id: "general", title: "General" },
    { id: "appearance", title: "Appearance" },
    { id: "notifications", title: "Notifications" },
  ],
  [
    { id: "privacy", title: "Privacy" },
    { id: "data", title: "Data & Storage" },
    { id: "sessions", title: "Active Sessions" },
  ],
  [
    { id: "bots", title: "Bots" },
    { id: "hotkeys", title: "Keyboard Shortcuts" },
  ],
  [{ id: "updates", title: "About" }],
]

export const SETTINGS_PAGES: readonly SettingsPageSpec[] = SETTINGS_GROUPS.flat()

/** The page `/settings` opens, as on the Mac. */
export const DEFAULT_SETTINGS_PAGE: SettingsPageId = "general"

export const isSettingsPageId = (page: unknown): page is SettingsPageId =>
  SETTINGS_PAGES.some((spec) => spec.id === page)

export const pageSpec = (id: SettingsPageId): SettingsPageSpec => SETTINGS_PAGES.find((candidate) => candidate.id === id)!

export type SettingsItemSpec = {
  readonly id: string
  readonly page: SettingsPageId
  /** The row's label. */
  readonly title: string
  /** The section header the row sits under. */
  readonly section: string
  /** Words people may type that are not in the title or section. */
  readonly keywords: readonly string[]
}

const item = (
  page: SettingsPageId,
  section: string,
  id: string,
  title: string,
  keywords: readonly string[] = [],
): SettingsItemSpec => ({ id, page, section, title, keywords })

/** Every searchable row, in page order, then row order. Titles and keywords follow `SettingsSearchItem.swift`. */
export const SETTINGS_ITEMS = [
  item("account", "Profile", "profile", "Profile", ["name", "photo", "avatar", "picture"]),
  item("account", "Profile", "username", "Username", ["handle", "public name"]),
  item("account", "Profile", "bio", "Bio", ["about", "description"]),
  item("account", "Account", "email", "Email", ["mail", "address"]),
  item("account", "Account", "signOut", "Sign Out", ["log out", "logout", "this device"]),

  item("general", "Writing", "sendMessages", "Send Messages", ["return", "enter", "command", "cmd", "ctrl", "keyboard"]),
  item("general", "Writing", "checkSpelling", "Check Spelling While Typing", ["spellcheck", "underline", "typo"]),
  item("general", "Messages", "replyThreadsInSidePane", "Open Reply Threads in Side Pane", ["thread", "replies", "split", "pane"]),

  item("appearance", "Appearance", "appearance", "Appearance", ["dark mode", "light mode", "system", "auto"]),
  item("appearance", "Appearance", "theme", "Theme", ["colors", "palette", "accent"]),
  item("appearance", "Sidebar", "sidebarItemSize", "Item Size", ["density", "compact", "row height", "previews"]),
  item("appearance", "Sidebar", "unreadBadgeStyle", "Unread Badge Style", ["count", "dot", "unread", "numbered"]),
  item("appearance", "Messages", "messageStyle", "Message Style", ["bubbles", "minimal", "layout", "compact", "density"]),
  item("appearance", "Messages", "fonts", "Font", ["font family", "typeface", "typography", "monospace"]),
  item("appearance", "Messages", "fontSize", "Text Size", ["font size", "text size", "bigger", "smaller", "zoom", "typography"]),
  item("appearance", "Messages", "lineSpacing", "Line Spacing", ["line height", "leading", "spacing", "typography"]),
  item("appearance", "Chat Layout", "centeredChats", "Centered Chats", ["width", "column", "layout", "composer"]),

  item("notifications", "This Browser", "showNotifications", "Notifications", [
    "turn on",
    "turn off",
    "enable",
    "disable",
    "mute",
    "permission",
    "allow",
    "alerts",
    "desktop",
    "blocked",
  ]),
  item("notifications", "Your Account", "notificationMode", "Notify Me About", ["all", "only mentions", "none", "mute", "important"]),
  item("notifications", "Your Account", "reactionNotifications", "Reactions", ["reaction", "emoji", "react", "notify"]),
  item("notifications", "This Browser", "notificationSounds", "Notification Sounds", ["alert", "mute", "silent"]),
  item("notifications", "This Browser", "appBadge", "Unread Badge", ["dock", "unread", "count", "icon", "tab title", "favicon"]),

  item("privacy", "Discovery", "appearInGlobalSearch", "Appear in Global Search", ["username", "find", "discoverable", "visibility"]),
  item("privacy", "Time Zone", "shareTimeZone", "Who Can See My Local Time", ["timezone", "clock", "share", "everyone", "nobody"]),
  item("privacy", "Voice Messages", "transcribeVoiceMessages", "Transcribe Voice Messages", ["transcription", "transcript", "audio", "ai", "speech to text"]),

  item("data", "Downloads", "downloadedMedia", "Downloaded Media", ["clear cache", "cached", "delete", "free up space", "remove", "clean", "photos", "videos", "files"]),
  item("data", "Downloads", "maximumSize", "Maximum Size", ["limit", "cache", "quota", "budget"]),
  item("data", "Storage", "storageUsage", "Storage Usage", ["disk", "space", "size", "cache", "usage", "quota"]),
  item("data", "Storage", "keptOnDevice", "Kept on This Device", ["persistent", "offline", "evict", "delete", "remove", "lost"]),

  item("sessions", "Devices", "thisDevice", "This Device", ["browser", "device name", "current"]),
  item("sessions", "Devices", "otherDevices", "Other Devices", ["signed in", "sessions", "revoke", "sign out", "log out", "security"]),

  item("bots", "Bots", "bots", "Your Bots", ["new bot", "create", "token", "manage", "api"]),

  item("hotkeys", "Shortcuts", "shortcuts", "Keyboard Shortcuts", ["hotkeys", "keys", "keyboard", "commands"]),

  item("updates", "Inline", "version", "Version", ["build", "build id", "release", "copy diagnostics", "support"]),
  item("updates", "Updates", "softwareUpdate", "Software Update", ["update", "reload", "new version", "install"]),
  item("updates", "Legal", "legal", "Terms and Privacy", ["terms", "privacy", "policy", "legal"]),
] as const satisfies readonly SettingsItemSpec[]

export type SettingsItemId = (typeof SETTINGS_ITEMS)[number]["id"]

const itemsById = new Map<string, SettingsItemSpec>(SETTINGS_ITEMS.map((spec) => [spec.id, spec]))

export const itemSpec = (id: SettingsItemId): SettingsItemSpec => itemsById.get(id) as SettingsItemSpec

export const findItem = (id: string): SettingsItemSpec | undefined => itemsById.get(id)
