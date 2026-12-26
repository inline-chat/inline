import { MessageEntity_Type } from "@inline-chat/protocol/core"
import { extrasOf, mediaKindOf, type DemoModelMessage } from "./demo-content"
import type { DemoServerModel } from "./demo-server-model"
import type { SeededRandom } from "./rng"

/**
 * People and the agent answer what the account writes, in the team demo: the
 * other person of a direct message, and in a thread whoever is named or
 * replied to. A person types for a while and writes one short line; the agent
 * shows that it works and writes its answer word by word.
 *
 * Nobody says anything without being written to, so a test or a measurement
 * that sends nothing sees nothing. One that does turns this off with
 * `{ kind: "activity", level: "off" }`.
 */

type World = {
  model: DemoServerModel
  random: SeededRandom
  later: (delayMs: number, run: () => void) => void
  showTyping: (chatId: bigint, userId: bigint, ms: number, action: "typing" | "working") => void
  isOff: () => boolean
}

const READ_MS = 1_000
const TYPING_MS = 2_000
const WORKING_MS = 2_500
const WORDS_MS = 70

const GREETING = ["Hey! What's up?", "Hi! I was just about to write to you", "Hello!"]
const HERE = ["Here! What's up?", "Yes, tell me", "I am now, sorry"]
const THANKS = ["Any time", "You're welcome!", "Sure, no problem"]
const PICTURE = ["Oh, I like that one", "Looks great", "Can I use this for the site?"]
const FILE = ["Got it, I'll read it this afternoon", "Thanks, saved it with the others"]
const VOICE = ["Heard it, makes sense", "Listening now. Okay, yes"]
const QUESTION = [
  "Good question. Let me look and come back to you",
  "Yes, I think so",
  "Give me ten minutes, I'm just finishing something",
  "I'd say yes, but let's ask the others too",
]
const OTHERWISE = ["Makes sense", "Okay, I'm on it", "Good to know, thanks", "Sounds good to me", "Ha, I was about to write the same"]

const AGENT_ANSWERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(thanks|thank you)\b(?!.*\?)/i, "You're welcome. I'm here if something else comes up."],
  [
    /safari|firefox|chrome|browser|slow|fast|checkout/i,
    "I tried it in Safari, Chrome and Firefox, with 40 items in the cart. Checkout opens in under half a second in all three.\n\nOne thing I noticed on the way: the total jumps a little while the prices load. It is a small fix, and I can do it next if you like.",
  ],
  [
    /^\/draft|draft|write|changelog|announce/i,
    "Here is a first version:\n\nCheckout is fast again in Safari, and bookings now show your guest's own time zone next to yours. Shared calendars can be printed, one page per week.\n\nI kept it to what people will notice. Shall I make it shorter?",
  ],
  [
    /^\/todo|to ?do|open|left|launch|status|plan/i,
    "Three things are open:\n\n1. The changelog has to be there on the day of the launch.\n2. The pull request for checkout waits for a yes.\n3. Kenta still sees UTC times.\n\nThe last two can land after the launch if the day gets full.",
  ],
  [
    /^\/summary|summar|what happened|catch.*up|missed/i,
    "In short: the press kit and the pricing page are done, 412 people signed up for the beta since Monday, and checkout is fast again.\n\nWhat still needs you is the changelog.",
  ],
]
const AGENT_OTHERWISE =
  "I read the thread again to be sure. Short answer: yes, and nothing else has to change for it.\n\nThe details are in the notes, so you can send them on as they are. Tell me when I should start."

const repliesTo = (message: DemoModelMessage): readonly string[] => {
  const kind = mediaKindOf(extrasOf(message))
  if (kind === "photo" || kind === "video") return PICTURE
  if (kind === "document") return FILE
  if (kind === "voice") return VOICE
  const text = message.text
  if (/\b(are you (there|here|around|free|awake)|you there|got a (minute|moment|second))\b.*\?/i.test(text)) return HERE
  if (text.includes("?")) return QUESTION
  if (/\b(thanks|thank you)\b/i.test(text)) return THANKS
  if (/^(hi|hey|hello|good morning|morning)\b/i.test(text)) return GREETING
  return OTHERWISE
}

export class DemoColleagues {
  /** The last message of the account in each chat: several in a row get one answer. */
  private readonly waiting = new Map<bigint, bigint>()
  private lastSaid = ""

  constructor(private readonly world: World) {}

  /** The account sent a message. */
  heard(message: DemoModelMessage) {
    const { model, later, showTyping, isOff } = this.world
    const { chatId, id } = message
    const userId = isOff() ? undefined : this.whoAnswers(message)
    if (userId == null) return
    this.waiting.set(chatId, id)
    const then = (delayMs: number, run: () => void) =>
      later(delayMs, () => {
        if (!isOff() && this.waiting.get(chatId) === id && model.hasAccess(chatId)) run()
      })
    const agent = userId === model.account.agentUserId
    const ms = agent ? WORKING_MS : TYPING_MS
    then(READ_MS, () => {
      showTyping(chatId, userId, ms, agent ? "working" : "typing")
      then(ms, () => {
        this.waiting.delete(chatId)
        if (agent) this.write(chatId, AGENT_ANSWERS.find(([asked]) => asked.test(message.text))?.[1] ?? AGENT_OTHERWISE)
        else model.postMessage({ chatId, fromId: userId, text: this.say(repliesTo(message)) })
      })
    })
  }

  private whoAnswers(message: DemoModelMessage): bigint | undefined {
    const { model } = this.world
    const people = model.participantsOf(message.chatId).flatMap(({ userId }) => {
      const user = model.demoUser(userId)
      // Somebody invited is not here yet, and a bot of the account's own has nobody behind it.
      const here = userId !== model.selfUserId && user != null && !user.pending && !user.deleted
      return here && (!user.bot || userId === model.account.agentUserId) ? [userId] : []
    })
    if (model.plan(message.chatId)?.peerUserId != null) return people[0]
    const named = extrasOf(message)?.entities?.flatMap(({ type, entity }) =>
      type === MessageEntity_Type.MENTION && entity.oneofKind === "mention" ? [entity.mention.userId] : [],
    )
    const repliedTo = message.replyToMsgId != null ? model.storedMessage(message.chatId, message.replyToMsgId)?.fromId : undefined
    return named?.find((userId) => people.includes(userId)) ?? people.find((userId) => userId === repliedTo)
  }

  /** Never the same line twice in a row. */
  private say(lines: readonly string[]) {
    this.lastSaid = this.world.random.pick(lines.filter((line) => line !== this.lastSaid))
    return this.lastSaid
  }

  private write(chatId: bigint, answer: string) {
    const { model, random, later, isOff } = this.world
    const words = answer.split(/(?<=\s)/)
    const take = () => words.splice(0, isOff() ? words.length : random.int(1, 3)).join("")
    let text = take()
    const { id } = model.postMessage({ chatId, fromId: model.account.agentUserId, text: text.trimEnd() })
    const more = () => {
      if (words.length === 0 || !model.storedMessage(chatId, id)) return
      text += take()
      model.editMessage(chatId, id, text.trimEnd())
      later(WORDS_MS, more)
    }
    later(WORDS_MS, more)
  }
}
