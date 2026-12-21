# Inline translation glossary

Inline is a chat app for work: fast, native, thread-first, with AI agents as teammates. Translations
should read like a polished native app made in that language, not like a translated one.

## Never translate

- **Inline** and Inline product names: Inline, Inline CLI, Inline Desktop. Keep them in Latin script
  (fa: "Inline", not "اینلاین").
- Brands and products: Linear, Notion, GitHub, Slack, Google, Apple, iCloud, Siri, Spotlight, macOS, iOS,
  iPadOS, Mac, iPhone, iPad, App Store, TestFlight, Claude, Codex, ChatGPT, Gemini, Grok, OpenClaw,
  Hermes, Muse, Cursor, MCP, API, CLI, URL, PDF, GIF, JSON, OAuth, SSO, 2FA.
- Placeholders and format specifiers: `%@`, `%lld`, `%d`, `%1$@`, `%%`, `%#@name@`, `%arg`. Keep every
  one. Reorder with positional forms (`%2$@ … %1$@`) when the grammar needs another order.
- Emoji, symbols, keyboard shortcuts (⌘K, ⇧⌘N), markdown, code, usernames (@mo), sample data
  (name@example.com, +1 555 555 5555), file extensions.

Mark strings that are only names, symbols or sample data with `"skip": true`.

## Terms

| English | Meaning in Inline | Guidance |
|---|---|---|
| Space | A team's shared workspace (like a Slack workspace) | Use the word chat apps in the language use for a workspace or team space. Keep it consistent. |
| Home | The personal area outside spaces | The app's home, not a house. |
| Chat | Any conversation | |
| Thread | A titled conversation inside a space, Inline's main unit of chat | Not a sewing thread. Use the term the language's chat apps use for threads or topics. |
| Subthread / Reply thread | A thread branched from a message | |
| Direct message, DM | One-to-one chat | |
| Agent | An AI agent (a bot that works in chats) | |
| Bot | An automated account | |
| Member, Participant | Person in a space or chat | |
| Mention | @-mention | |
| Reaction | Emoji reaction | |
| Nudge / Urgent nudge | A ping that asks someone to look, urgent breaks through Focus | Short and friendly. |
| Pin / Unpin | Keep a message or chat at the top | |
| Archive | Hide a chat from the list without deleting | |
| Draft | Unsent message | |
| Folder | Sidebar group of chats | |
| Mute / Unmute | Silence notifications | |
| Mark as Read / Unread | | |
| Translate / Translation | Inline's message translation feature | |
| Invite | Invite people to a space or to Inline | |
| Integration, Connector | Link to Linear, Notion, GitHub… | |
| Will do | Turns a message into a task in Linear or Notion | Short, like a commitment ("I'll do it"). |

## Voice

- Concise, calm, direct. No exclamation marks unless the English has one.
- Buttons and menu items: short verbs. Keep them roughly as long as the English (at most ~30% longer);
  they sit in toolbars, menus and narrow sidebars.
- Follow each language's capitalization norms (English Title Case does not carry over).
- Keep "…" on menu items and buttons that open another step.

| Language | Register |
|---|---|
| zh-Hans | Mainland Simplified Chinese, concise UI style; full-width punctuation in sentences. |
| zh-Hant | Taiwan Traditional Chinese (建立, 新增, 傳送, 帳號, 訊息, 設定, 搜尋, 檔案). Not Hong Kong, not converted Simplified. |
| ja | です/ます for sentences, plain nouns/verbs for buttons and menus, like Apple's Japanese UI. |
| ko | 해요체 for sentences (modern app tone), short nouns/verbs for buttons, like Apple's Korean UI. |
| es | Neutral international Spanish, informal "tú". |
| fr | "vous", France French, typographic spaces before : ; ? ! where natural. |
| de | Informal "du", like modern apps; nouns capitalized; keep labels short. |
| pt-BR | Brazilian Portuguese, "você". |
| ar | Modern Standard Arabic, neutral and polite. Right-to-left: keep placeholders intact. |
| fa | Formal Persian ("شما"), standard ZWNJ (نیم‌فاصله) where required, Persian punctuation (، ؛ ؟). Keep "Inline" in Latin script. |

## Plurals

Keys with one number need every plural form of the language (`export` lists them under `needs`).
Arabic uses zero, one, two, few, many and other; Chinese, Japanese and Korean use only other. A form may
drop the number when the language says it naturally ("one message").
