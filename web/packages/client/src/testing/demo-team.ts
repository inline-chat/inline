import { MessageEntity_Type, type MessageEntity } from "@inline-chat/protocol/core"
import type { DemoAccount, DemoAccountOptions, DemoChatPlan } from "./demo-account"
import {
  botMessage,
  linkPreview,
  photoSpec,
  type DemoBotTemplate,
  type DemoExtras,
  type DemoModelMessage,
  type DemoPhotoShape,
} from "./demo-content"
import { mixSeed } from "./demo-bytes"
import { AGENT_USER_ID, demoSpaces, type DemoUser } from "./demo-people"
import { OLDER_TALK, olderMessages, type OlderMessage } from "./demo-team-talk"
import { SeededRandom } from "./rng"

/**
 * The `team` demo account: a small invented company, written by hand. The
 * generated accounts are made of random words, which is right for load and
 * for scripts; this one reads like a real day at work, so the look of the app
 * can be judged on it. Every chat ends in a conversation of its own; the older
 * ones come from a pool (`demo-team-talk.ts`).
 */

const PEOPLE = {
  ava: { id: 2n, firstName: "Ava", lastName: "Chen", username: "ava", avatar: true, bio: "Design lead. Mornings are for drawing, afternoons for talking about it.", email: "ava@northwind.example", timeZone: "America/Los_Angeles" },
  noah: { id: 3n, firstName: "Noah", lastName: "Garcia", username: "noah", avatar: false, bio: "Web, payments and the occasional outage.", email: "noah@northwind.example" },
  mia: { id: 4n, firstName: "Mia", lastName: "Rossi", username: "mia", avatar: true },
  theo: { id: 5n, firstName: "Theo", lastName: "Larsen", username: "theo", avatar: false },
  priya: { id: 6n, firstName: "Priya", lastName: "Nair", username: "priya", avatar: true, email: "priya@northwind.example", timeZone: "Asia/Kolkata" },
  jonas: { id: 7n, firstName: "Jonas", lastName: "Müller", username: "jonas", avatar: false },
  layla: { id: 8n, firstName: "Layla", lastName: "Haddad", username: "layla", avatar: false },
  kenta: { id: 9n, firstName: "Kenta", lastName: "Sato", username: "kenta", avatar: true },
  sam: { id: 10n, firstName: "Sam", username: "sam.okafor", avatar: false },
  agent: { id: AGENT_USER_ID, firstName: "Agent", username: "agent", avatar: false, bot: true, mine: true, bio: "Reads code, writes drafts and asks before it ships." },
} as const satisfies Record<string, DemoUser>

/** Whose account this is. */
const SELF = { firstName: "Nora", lastName: "Berg", username: "nora", avatar: true } as const satisfies Omit<DemoUser, "id">

type Who = keyof typeof PEOPLE | "me"

type More = {
  /** Answers the line this many lines before. */
  reply?: number
  react?: readonly [emoji: string, by: readonly Who[]]
  ack?: readonly Who[]
  photo?: DemoPhotoShape
  file?: readonly [name: string, mimeType: string, size: number]
  voice?: number
  /** Seconds. */
  video?: number
  /** A line of another thread (its title), with its text. */
  forward?: readonly [chat: string, line: number]
  edited?: true
  pinned?: true
  /** What the server shows for the link in the line. */
  preview?: { siteName: string; title: string; description: string }
  bot?: DemoBotTemplate
}

/** Who, minutes since the line before, the text (`**bold**`, `` `code` ``, `@name`, links), and what else it carries. */
type Line = readonly [who: Who, minutes: number, text: string, more?: More]

type Chat = {
  title?: string
  emoji?: string
  /** Index into `SPACES`; none for a direct message. */
  space?: number
  /** Everyone in the space can see it. */
  isPublic?: boolean
  /** Whoever made the thread comes first. */
  people: readonly Who[]
  /** Minutes since the last line. */
  ago: number
  /** Lines of others not read yet. */
  unread?: number
  pinned?: boolean
  archived?: boolean
  /** Not among the open chats, but in All Chats. */
  closed?: boolean
  /** Messages before the written ones (`demo-team-talk.ts`). */
  older?: number
  /** A reply thread: the chat (its title) and the line of it that it answers. */
  parent?: readonly [chat: string, line: number]
  lines: readonly Line[]
}

/** The account owns the first and is a member of the second. The last it has not joined: anybody may, by its handle. */
const SPACES = ["Northwind", "Harbour House", "Supper Club"]
const SUPPER_CLUB = 2

const GROUPS = [
  { name: "Design", description: "Everything people look at", people: ["mia", "theo"], threads: ["Brand refresh"] },
  { name: "Support", description: "Answers customers, in turns", people: ["priya", "layla", "jonas"], threads: [] },
] as const satisfies readonly { name: string; description: string; people: readonly Who[]; threads: readonly string[] }[]

/** It stands where the first of its chats would. */
const FOLDER = { title: "Planning", emoji: "🗓️", chats: ["Weekly planning", "Q1 roadmap", "Customer calls"] }

const HOUR = 60
const DAY = 24 * HOUR

const CHATS: readonly Chat[] = [
  {
    title: "Launch week",
    emoji: "🚀",
    space: 0,
    isPublic: true,
    people: ["ava", "noah", "mia", "theo", "priya", "kenta"],
    ago: 4,
    unread: 2,
    pinned: true,
    older: 240,
    lines: [
      [
        "ava",
        0,
        "Morning! The press kit is final: https://example.com/press-kit",
        { pinned: true, preview: { siteName: "Northwind", title: "Press kit", description: "Logos, screenshots, and who we are in two paragraphs" } },
      ],
      ["noah", 6, "Read it on the train. The second screenshot still shows the old sidebar"],
      ["ava", 2, "Good catch, swapping it now", { ack: ["noah"] }],
      ["me", 9, "The pricing page is approved too, so only the changelog is missing"],
      ["me", 1, "I can write that today", { ack: ["ava", "priya"] }],
      ["theo", 41, "Here is the header in the new colours", { photo: "wide", react: ["❤️", ["ava", "mia", "me"]], ack: ["ava", "mia", "noah", "me"] }],
      ["mia", 4, "Love it. Could we try it a little darker for the dark theme?"],
      ["theo", 3, "Sure, give me half an hour"],
      ["priya", 55, "Quick numbers from the beta: **412 people** signed up since Monday, and 63% came back the next day", { react: ["🎉", ["ava", "noah", "theo"]] }],
      ["me", 2, "That is so much better than last time"],
      ["noah", 1, "What did we do differently?"],
      ["priya", 3, "Mostly the shorter first run. People get to their first booking in about two minutes, it used to be six", { reply: 1 }],
      ["ava", 12, "Let's put that number in the announcement"],
      ["me", 4, "Done. Second paragraph, have a look", { edited: true }],
      ["mia", 8, "The darker header works great, it is on staging now"],
      ["noah", 5, "@me one thing before we freeze: Kenta still sees UTC times in the changelog"],
    ],
  },
  {
    people: ["ava"],
    ago: 26,
    pinned: true,
    older: 180,
    lines: [
      ["ava", 0, "Do you have ten minutes before standup?"],
      ["me", 3, "Yes, now works"],
      ["ava", 1, "I would like to move the launch mail to Thursday. Wednesday is full of other news"],
      ["me", 2, "Fine with me. Does the blog post move too?"],
      ["ava", 1, "Yes, both. I'll tell Priya"],
      ["ava", 22, "Also, look what I found from the offsite", { photo: "landscape" }],
      ["me", 5, "Ha, that one goes on the about page"],
      ["ava", 1, "Don't you dare"],
      ["me", 1, "Already in the pull request", { react: ["😂", ["ava"]] }],
    ],
  },
  {
    title: "Design reviews",
    emoji: "🎨",
    space: 0,
    isPublic: true,
    people: ["mia", "theo", "ava", "layla"],
    ago: 95,
    pinned: true,
    older: 150,
    lines: [
      ["theo", 0, "New empty states are ready for a look", { photo: "landscape" }],
      ["mia", 7, "The second one is my favourite, it says what to do next without a drawing"],
      ["layla", 4, "Agreed. The text could be shorter, two lines wrap on small phones"],
      ["theo", 3, "Shortened both", { edited: true }],
      ["theo", 6, "And this is how they come in", { video: 8 }],
      ["me", 15, "Ship it"],
    ],
  },
  {
    title: "Checkout is slow in Safari",
    emoji: "🐛",
    space: 0,
    isPublic: true,
    people: ["priya", "kenta", "jonas", "agent"],
    ago: 12,
    unread: 1,
    older: 12,
    lines: [
      ["priya", 0, "Checkout takes about four seconds in Safari since yesterday's release. Chrome is fine"],
      ["me", 5, "I can see it too. @agent can you find the change that did this?"],
      ["agent", 1, "Looking at yesterday's release now."],
      [
        "agent",
        3,
        "Found it. `cart/totals.ts` now sorts the whole price list again for every row, so a cart with 40 items sorts it 40 times.\n\nThe fix sorts the list once, when it loads. Checkout is back to **380 ms** in Safari, and the tests pass.",
        { react: ["🙏", ["priya", "me"]] },
      ],
      ["me", 4, "Nice. Please open a pull request"],
      ["agent", 2, "", { bot: "pullRequest" }],
    ],
  },
  {
    people: ["noah"],
    ago: 38,
    unread: 1,
    older: 90,
    lines: [
      ["me", 0, "Did the hotel answer about the dates?"],
      ["noah", 18, "Yes, both weeks are free. The second one is a bit cheaper"],
      ["me", 2, "Then let's take the second one"],
      ["noah", 9, "Booked it. Confirmation is in your inbox"],
    ],
  },
  {
    title: "Pricing page copy",
    space: 0,
    isPublic: true,
    people: ["ava", "priya"],
    ago: 74,
    older: 0,
    parent: ["Launch week", 3],
    lines: [
      ["priya", 0, "Can we say \"per person\" instead of \"per seat\"? Nobody outside our industry says seat"],
      ["me", 4, "Yes please"],
      ["ava", 2, "Changed everywhere, invoices too", { react: ["👍", ["priya", "me"]] }],
    ],
  },
  {
    title: "Onboarding flow",
    space: 0,
    people: ["mia", "priya", "theo"],
    ago: 2 * HOUR,
    older: 60,
    lines: [
      ["mia", 0, "I watched five recordings. Everyone skips the tour, and nobody misses it"],
      ["priya", 6, "So we drop it?"],
      ["mia", 2, "I would. One empty screen with a clear button did better in every session"],
      [
        "me",
        12,
        "Let's try it for a week. How we measure it: https://example.com/first-run",
        {
          preview: {
            siteName: "Northwind",
            title: "Measuring the first run",
            description: "Which steps we count, for how long, and what we compare them with.",
          },
        },
      ],
      ["theo", 3, "Here is the screen without the tour", { file: ["first-run.pdf", "application/pdf", 1_840_000] }],
    ],
  },
  {
    title: "Weekly planning",
    emoji: "🗓️",
    space: 0,
    isPublic: true,
    people: ["ava", "noah", "mia", "jonas", "priya"],
    ago: 5 * HOUR,
    older: 210,
    lines: [
      ["ava", 0, "Three things this week: the launch, the Safari fix, and the first interviews"],
      ["jonas", 8, "I can take two of the interviews"],
      ["noah", 1, "I'll do the other one"],
      ["ava", 1, "Perfect, thanks both"],
      ["priya", 7, "", { forward: ["Customer calls", 0] }],
      ["priya", 1, "Not for this week, I just don't want us to lose it"],
    ],
  },
  {
    title: "Release notes 2.4",
    space: 0,
    people: ["kenta", "jonas", "agent"],
    ago: 7 * HOUR,
    older: 24,
    lines: [
      ["kenta", 0, "@agent please write down what changed since 2.3"],
      ["agent", 2, "", { bot: "changes" }],
      ["kenta", 6, "Good start, I'll shorten it"],
      ["jonas", 4, "@agent and please get the build ready for Thursday"],
      ["agent", 1, "", { bot: "form" }],
    ],
  },
  {
    people: ["priya"],
    ago: 9 * HOUR,
    older: 70,
    lines: [
      ["priya", 0, "", { voice: 14 }],
      ["me", 11, "Heard it, and yes. Let's talk to them on Friday"],
      ["priya", 1, "👍"],
    ],
  },
  {
    title: "Customer calls",
    emoji: "📞",
    space: 0,
    isPublic: true,
    people: ["priya", "ava", "layla"],
    ago: DAY + 2 * HOUR,
    older: 130,
    lines: [
      ["layla", 0, "Just talked to the hostel in Porto. They want two people to share one calendar"],
      ["priya", 5, "Third time this month that somebody asks"],
      ["ava", 3, "Then it goes on the list for January"],
    ],
  },
  {
    title: "Hiring: iOS engineer",
    space: 0,
    people: ["ava", "jonas"],
    ago: DAY + 5 * HOUR,
    older: 40,
    lines: [
      ["jonas", 0, "The second candidate was great. Calm, and asked better questions than we did"],
      ["ava", 14, "Same feeling here. Shall we invite them for a day?"],
      ["me", 3, "Yes"],
    ],
  },
  {
    title: "Lunch",
    emoji: "🍜",
    space: 1,
    isPublic: true,
    people: ["noah", "sam", "layla", "kenta"],
    ago: 58,
    unread: 4,
    older: 320,
    lines: [
      ["sam", 0, "The noodle place is open again!"],
      ["layla", 1, "Finally"],
      ["kenta", 2, "12:30?"],
      ["sam", 1, "I'll get us a table"],
    ],
  },
  {
    title: "Q1 roadmap",
    emoji: "🧭",
    space: 0,
    isPublic: true,
    people: ["ava", "mia", "noah"],
    ago: 2 * DAY,
    older: 80,
    lines: [
      ["ava", 0, "First draft is up. Shared calendars moved to the top"],
      ["mia", 34, "Can we do fewer things? Four big ones in a quarter never worked"],
      ["ava", 6, "Down to two, you are right"],
    ],
  },
  {
    title: "Notes from the partner call about billing, taxes and invoices",
    space: 0,
    people: ["priya", "jonas"],
    ago: 2 * DAY + 4 * HOUR,
    older: 6,
    lines: [
      ["priya", 0, "They can send one invoice per month, but only from February"],
      ["jonas", 9, "That is fine, we would not be ready before that anyway"],
    ],
  },
  {
    people: ["theo"],
    ago: 3 * DAY,
    older: 55,
    lines: [
      ["theo", 0, "Which of these two would you choose?", { photo: "square" }],
      ["theo", 0, "", { photo: "square" }],
      ["me", 4, "The second one"],
      ["theo", 1, "Thought so"],
    ],
  },
  {
    title: "Office move",
    emoji: "📦",
    space: 1,
    isPublic: true,
    people: ["sam", "layla", "noah"],
    ago: 4 * DAY,
    older: 95,
    lines: [
      ["sam", 0, "The movers come on the 14th at eight. Please label your boxes"],
      ["noah", 40, "Do plants count as boxes?"],
      ["sam", 2, "Plants go in my car"],
    ],
  },
  {
    title: "Brand refresh",
    space: 0,
    people: ["theo", "mia"],
    ago: 6 * DAY,
    older: 45,
    lines: [
      ["theo", 0, "The new typeface is licensed for the web and the app"],
      ["mia", 8, "Then we can start with the site"],
    ],
  },
  {
    people: ["layla"],
    ago: 8 * DAY,
    older: 30,
    lines: [
      ["layla", 0, "Thank you for the flowers, that was really kind"],
      ["layla", 1, "أمي تقول إن من اختارها عنده ذوق رفيع"],
      ["me", 21, "Ha, tell her thank you! And get well soon"],
    ],
  },
  {
    title: "Old website",
    space: 0,
    isPublic: true,
    people: ["theo", "jonas"],
    ago: 40 * DAY,
    archived: true,
    older: 60,
    lines: [
      ["theo", 0, "Is anybody still reading the old help pages?"],
      ["jonas", 14, "About ten people a day, and all of them come from one search result"],
      ["theo", 3, "Then let's send them to the new page and be done with it"],
      ["jonas", 95, "Redirects are in place, we can turn it off"],
    ],
  },
  {
    title: "Summer offsite",
    emoji: "🏕️",
    space: 1,
    isPublic: true,
    people: ["ava", "noah", "sam"],
    ago: 90 * DAY,
    archived: true,
    older: 110,
    lines: [
      ["ava", 0, "Train at 9:40 from platform 6. I have all the tickets"],
      ["noah", 5, "I have all the snacks"],
      ["me", 2, "The right people in the right jobs"],
      ["sam", 9 * HOUR, "Everybody home? That was a good one", { react: ["❤️", ["ava", "noah", "me"]] }],
    ],
  },
  // The IDs of the chats go by this list: a new one goes last.
  {
    people: ["agent"],
    ago: 3 * HOUR,
    lines: [
      ["me", 0, "What is still open for the launch?"],
      ["agent", 1, "Three things:\n\n1. The changelog. You said you would write it today.\n2. The times in the changelog show as UTC for Kenta.\n3. The pull request that makes checkout fast again in Safari."],
      ["me", 6, "Which of them can wait?"],
      ["agent", 1, "The last two can land after the launch. Only **the changelog** has to be there on the day.", { react: ["👍", ["me"]] }],
    ],
  },
  {
    title: "Supper Club",
    emoji: "🍝",
    space: 2,
    isPublic: true,
    people: ["sam", "ava", "kenta", "priya"],
    ago: DAY + 20 * HOUR,
    lines: [
      ["sam", 0, "Welcome! One of us cooks on the last Friday of the month, everybody else brings something to drink"],
      ["kenta", 25, "I take January. Does everybody eat fish?"],
      ["ava", 4, "Yes!"],
      ["priya", 11, "I don't, but I eat everything around it"],
    ],
  },
  {
    title: "New prices",
    space: 0,
    isPublic: true,
    people: ["priya", "ava", "layla"],
    ago: 74 * DAY,
    archived: true,
    older: 40,
    lines: [
      ["layla", 0, "Two weeks in: 9 customers asked about it, 1 left"],
      ["ava", 12, "That is far better than I feared"],
      ["priya", 4, "The mail a month before did it. Let's do that every time"],
    ],
  },
  {
    title: "Office printer",
    emoji: "🖨️",
    space: 1,
    isPublic: true,
    people: ["jonas", "theo", "sam"],
    ago: 52 * DAY,
    archived: true,
    lines: [
      ["jonas", 0, "It prints again. It was out of yellow, for a black and white page"],
      ["theo", 6, "I respect its principles"],
      ["sam", 31, "There are two spare sets in the cupboard now, top shelf"],
    ],
  },
  {
    title: "Hiring: support lead",
    space: 0,
    people: ["ava", "priya"],
    ago: 61 * DAY,
    archived: true,
    older: 25,
    lines: [
      ["ava", 0, "Layla said yes! She starts on the first"],
      ["priya", 3, "Best news of the month"],
      ["me", 8, "I'll set up her accounts and order the laptop"],
    ],
  },
  {
    people: ["jonas"],
    ago: 35 * DAY,
    archived: true,
    older: 20,
    lines: [
      ["jonas", 0, "Did you find the adapter?"],
      ["me", 17, "In my bag the whole time. Sorry for the search party"],
      ["jonas", 2, "We had a nice walk through the building"],
    ],
  },
  {
    title: "Calendar export",
    space: 0,
    isPublic: true,
    people: ["kenta", "noah"],
    ago: 9 * DAY,
    closed: true,
    older: 30,
    lines: [
      ["kenta", 0, "Export works for shared calendars now, private events are left out"],
      ["noah", 22, "Tried it with my own, all 340 events are there"],
      ["me", 5, "Then this one is done. Thank you both"],
    ],
  },
  {
    title: "Partner logos",
    space: 0,
    isPublic: true,
    people: ["mia", "ava"],
    ago: 12 * DAY,
    closed: true,
    lines: [
      ["mia", 0, "Six of eight sent theirs as an SVG. The other two sent a photo of a screen"],
      ["ava", 9, "I'll write to them again, nicely"],
      ["mia", 3 * HOUR, "All eight are on the page"],
    ],
  },
  {
    people: ["mia"],
    ago: 10 * DAY,
    closed: true,
    older: 35,
    lines: [
      ["mia", 0, "Do you still have the photos from the workshop?"],
      ["me", 13, "Yes, they are in the shared folder"],
      ["mia", 2, "Found them, you are an archive"],
    ],
  },
  {
    title: "Coffee machine",
    emoji: "☕",
    space: 1,
    isPublic: true,
    people: ["sam", "layla", "kenta"],
    ago: 16 * DAY,
    closed: true,
    older: 15,
    lines: [
      ["sam", 0, "It needs descaling every second Monday. I put a list on the door"],
      ["layla", 7, "I signed up for the next one"],
      ["kenta", 40, "The one after is mine"],
    ],
  },
  {
    title: "Status page wording",
    space: 0,
    people: ["layla", "priya"],
    ago: 20 * DAY,
    closed: true,
    lines: [
      ["layla", 0, "Can we say what is broken before we say that we are sorry?"],
      ["priya", 6, "Yes please. What, since when, and when we write next"],
      ["layla", 18, "I changed all four templates to that"],
    ],
  },
]

/** For the messages the demo's controls ask for. */
const LIVE_LINES = [
  "Works for me",
  "I'll have a look after lunch",
  "Thanks!",
  "Can you send me the link again?",
  "The new build is on staging, please try it on your phone",
  "I moved our call to three, the morning filled up",
  "Good point, I had not thought about that",
  "Let's keep it simple and see if anybody asks for more",
  "Done",
  "The numbers look a little better than last week",
  "Who can take the support shift tomorrow?",
  "I can",
  "Two customers wrote about the same thing today, so it is probably worth fixing now",
  "Nice work on this one",
  "Sorry, I was on the train. Reading up now",
  "Could we write this down somewhere, so we don't have the same talk in March?",
  "I put it in the notes",
  "The invoice went out this morning",
  "It broke for me when I had no connection, then it was fine again",
  "Yes, that is the plan",
  "I would rather do one thing well than three halfway",
  "Agreed",
  "Can somebody read this before I send it?",
  "Looks good, I only changed one word",
  "I'll be offline from four, back tomorrow",
  "Have a good weekend everyone",
] as const


/** `**bold**`, `` `code` ``, `@name` and links, as text with entities (UTF-16 offsets). */
const marked = (source: string, byName: ReadonlyMap<string, DemoUser>): { text: string; entities: MessageEntity[] } => {
  const entities: MessageEntity[] = []
  let text = ""
  let from = 0
  for (const match of source.matchAll(/\*\*(.+?)\*\*|`(.+?)`|@([a-z]+)|https:\/\/\S+/g)) {
    text += source.slice(from, match.index)
    from = match.index + match[0].length
    const [whole, bold, code, name] = match
    const person = name ? byName.get(name) : undefined
    const shown = bold ?? code ?? (person ? `@${person.firstName}` : whole)
    const range = { offset: BigInt(text.length), length: BigInt(shown.length) }
    text += shown
    if (bold) entities.push({ type: MessageEntity_Type.BOLD, ...range, entity: { oneofKind: undefined } })
    else if (code) entities.push({ type: MessageEntity_Type.CODE, ...range, entity: { oneofKind: undefined } })
    else if (person) {
      entities.push({ type: MessageEntity_Type.MENTION, ...range, entity: { oneofKind: "mention", mention: { userId: person.id } } })
    } else if (!name) entities.push({ type: MessageEntity_Type.URL, ...range, entity: { oneofKind: undefined } })
  }
  return { text: text + source.slice(from), entities }
}

const FIRST_CHAT = 1_001n
const FIRST_SPACE = 100n

export const createTeamAccount = ({ seed, anchor, selfUserId = 1n }: DemoAccountOptions): DemoAccount => {
  const users: DemoUser[] = Object.values(PEOPLE)
  const usersById = new Map(users.map((user) => [user.id, user]))
  const byName = new Map<string, DemoUser>([...Object.entries(PEOPLE), ["me", { id: selfUserId, ...SELF }]])
  const idOf = (who: Who) => (who === "me" ? selfUserId : PEOPLE[who].id)
  const written = new Map<bigint, readonly Line[]>()
  const chatIdOf = (title: string) => FIRST_CHAT + BigInt(CHATS.findIndex((chat) => chat.title === title))

  let pins = 0
  const rank = new Map(CHATS.toSorted((left, right) => left.ago - right.ago).map((chat, index) => [chat, index]))
  const orderOf = (chat: Chat) => `o${rank.get(chat)!.toString(36).padStart(4, "0")}`
  const folder = { id: 1n, title: FOLDER.title, emoji: FOLDER.emoji, order: orderOf(CHATS.find(({ title }) => title === FOLDER.chats[0])!) }
  const chats: DemoChatPlan[] = CHATS.map((chat, index) => {
    const place = FOLDER.chats.indexOf(chat.title ?? "")
    const id = FIRST_CHAT + BigInt(index)
    const others = chat.people.map(idOf)
    const older = chat.older ?? 0
    const count = older + chat.lines.length
    written.set(id, chat.lines)
    const pinnedLines = chat.lines.flatMap((line, at) => (line[3]?.pinned ? BigInt(older + at + 1) : [])).reverse()
    const parent = chat.parent && {
      chatId: chatIdOf(chat.parent[0]),
      messageId: BigInt((CHATS.find((other) => other.title === chat.parent![0])?.older ?? 0) + chat.parent[1] + 1),
    }
    return {
      id,
      title: chat.title ?? "",
      ...(chat.emoji ? { emoji: chat.emoji } : {}),
      ...(chat.space != null ? { spaceId: FIRST_SPACE + BigInt(chat.space), isPublic: chat.isPublic ?? false } : {}),
      ...(chat.title == null ? { peerUserId: others[0]! } : {}),
      ...(parent ? { parent } : {}),
      ...(chat.people.includes("agent") ? { agent: true } : {}),
      ...(chat.title != null ? { createdBy: others[0]! } : {}),
      participants: [selfUserId, ...others],
      others,
      count,
      ...(pinnedLines.length > 0 ? { pins: pinnedLines } : {}),
      lastDate: anchor - chat.ago * 60,
      gap: 60,
      readMaxId: BigInt(count - (chat.unread ?? 0)),
      pinned: chat.pinned ?? false,
      ...(chat.pinned ? { pinnedOrder: `p${pins++}` } : {}),
      archived: chat.archived ?? false,
      open: !chat.archived && !chat.closed,
      ...(chat.archived || chat.closed ? {} : { order: place < 0 ? orderOf(chat) : `${folder.order}${place + 1}` }),
      ...(place < 0 ? {} : { folderId: folder.id }),
      voice: 0,
    }
  })
  const spaces = demoSpaces({
    seed,
    selfUserId,
    anchor,
    spaces: SPACES.map((name, index) => ({ id: FIRST_SPACE + BigInt(index), name })),
    chats,
    users: [],
  }).map((space, index) =>
    index === SUPPER_CLUB
      ? { ...space, handle: "supperclub", invite: "supper-club", members: space.members.filter((member) => member.userId !== selfUserId) }
      : space,
  )
  const groups = GROUPS.map((group, index) => ({
    id: BigInt(index + 1),
    spaceId: FIRST_SPACE,
    name: group.name,
    description: group.description,
    userIds: group.people.map(idOf),
    threads: group.threads.map(chatIdOf),
  }))

  const streamFor = (chat: DemoChatPlan, id: number) => new SeededRandom(mixSeed(seed, 0x7ea4, Number(chat.id), id))

  /** The date of written line `index`, counted back from the last one. */
  const lineDate = (chat: DemoChatPlan, lines: readonly Line[], index: number) => {
    let date = chat.lastDate
    for (let later = lines.length - 1; later > index; later -= 1) date -= lines[later]![1] * 60
    return date
  }

  const olderByChat = new Map<bigint, OlderMessage[]>()
  const olderOf = (chat: DemoChatPlan) => {
    let messages = olderByChat.get(chat.id)
    if (!messages) {
      const lines = written.get(chat.id)!
      messages = olderMessages({
        seed,
        chatId: chat.id,
        count: chat.count - lines.length,
        before: lineDate(chat, lines, 0),
        selfUserId,
        others: chat.others.filter((other) => other !== AGENT_USER_ID),
        talk: chat.spaceId === FIRST_SPACE + 1n ? OLDER_TALK.house : OLDER_TALK.work,
      })
      olderByChat.set(chat.id, messages)
    }
    return messages
  }

  const messageAt = (chat: DemoChatPlan, id: bigint): DemoModelMessage => {
    const lines = written.get(chat.id) ?? []
    const older = chat.count - lines.length
    const position = Number(id)
    const line = lines[position - older - 1]
    if (!line) {
      const { reaction, ...message } = olderOf(chat)[position - 1]!
      return {
        ...message,
        id,
        chatId: chat.id,
        date: BigInt(message.date),
        reactions: reaction ? [{ ...reaction, date: BigInt(message.date + 30) }] : [],
      }
    }
    const [who, , source, more = {}] = line
    const from = more.forward && chats.find((other) => other.title === more.forward![0])
    const original = from && written.get(from.id)?.[more.forward![1]]
    const date = BigInt(lineDate(chat, lines, position - older - 1))
    const random = streamFor(chat, position)
    const bot = more.bot ? botMessage(more.bot, random) : undefined
    const { text, entities } = marked(original?.[2] ?? source, byName)
    const media: DemoExtras["media"] = more.photo
      ? photoSpec(random.int(1, 1_000_000), more.photo)
      : more.file
        ? { kind: "document", seed: random.int(1, 1_000_000), fileName: more.file[0], mimeType: more.file[1], size: more.file[2] }
        : more.voice
          ? { kind: "voice", seed: random.int(1, 1_000_000), duration: more.voice }
          : more.video
            ? { kind: "video", seed: random.int(1, 1_000_000), w: 1_920, h: 1_080, duration: more.video, size: more.video * 90_000 }
            : undefined
    const extras: DemoExtras = {
      ...bot?.extras,
      ...(entities.length > 0 ? { entities } : {}),
      ...(media ? { media } : {}),
      ...(from && original
        ? {
            fwdFrom: {
              fromPeerId: { type: { oneofKind: "chat", chat: { chatId: from.id } } },
              fromId: idOf(original[0]),
              fromMessageId: BigInt(from.count - written.get(from.id)!.length + more.forward![1] + 1),
            },
          }
        : {}),
      ...(more.preview
        ? { attachments: linkPreview(chat.id * 10_000n + id, date, { ...more.preview, url: /https:\S+/.exec(source)![0] }) }
        : {}),
    }
    return {
      id,
      chatId: chat.id,
      fromId: idOf(who),
      text: bot?.text ?? text,
      date,
      ...(more.edited ? { editDate: date + 40n } : {}),
      ...(more.reply ? { replyToMsgId: id - BigInt(more.reply) } : {}),
      reactions: (more.react?.[1] ?? []).map((by, index) => ({
        userId: idOf(by),
        emoji: more.react![0],
        date: date + BigInt(30 * (index + 1)),
      })),
      ...(more.ack ? { acks: more.ack.map((by) => ({ userId: idOf(by), revision: 0, cleared: false })) } : {}),
      ...(Object.keys(extras).length > 0 ? { extras } : {}),
    }
  }

  return {
    seed,
    scale: "team",
    anchor,
    selfUserId,
    agentUserId: AGENT_USER_ID,
    self: SELF,
    agentAtWork: chatIdOf("Checkout is slow in Safari"),
    agentThreads: [{ chatId: chatIdOf("Checkout is slow in Safari") }],
    users,
    spaces,
    groups,
    folders: [folder],
    chats,
    totalMessages: chats.reduce((sum, chat) => sum + chat.count, 0),
    voices: [LIVE_LINES],
    messageAt,
    holeAt: () => false,
    authorAt: (chat, id) => messageAt(chat, id).fromId,
    user: (id) => usersById.get(id),
    textFor: (_chat, random) => random.pick(LIVE_LINES),
  }
}
