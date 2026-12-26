import { mixSeed } from "./demo-bytes"
import { SeededRandom } from "./rng"

/**
 * The older messages of the team demo: short conversations between two or
 * three people of a chat, in working hours, counted back from its written
 * lines. What a chat holds depends on the seed, the chat and where its written
 * lines begin only, so message 17 is the same whenever it is asked for.
 */

/** Who of those talking (0, 1 or 2), what, and what another of them reacts with. */
type Said = readonly [who: 0 | 1 | 2, text: string, reaction?: string]

type Talk = {
  /** Said then only; at any time without it. */
  when?: "morning" | "afternoon" | "friday"
  said: readonly Said[]
}

const WORK: readonly Talk[] = [
  { said: [[0, "The new build is on staging"], [0, "Please try it on your phone, I only had time for the desktop"], [1, "Works for me"], [1, "The text in the date picker is a little small"], [0, "Fixed, look again"], [1, "Perfect", "🙌"]] },
  { said: [[0, "Can you send me the link to the booking test again?"], [0, "I closed the tab, of course"], [1, "It is at the top of the notes"], [1, "Second line"], [0, "Thanks!"]] },
  { when: "morning", said: [[0, "I moved our call to three, the morning filled up"], [0, "Is that okay for everybody?"], [1, "Fine with me"], [1, "Shall I tell the others?"], [2, "I have to leave at half past, but yes"]] },
  { said: [[0, "Two customers wrote about the same thing today"], [0, "They change a booking and the old time stays in the calendar"], [1, "Can you send me one of them?"], [1, "The mail is enough"], [0, "Just did"], [1, "I see it. It is probably worth fixing now"], [1, "Should be out tomorrow", "❤️"]] },
  { said: [[0, "Who can take the support shift tomorrow?"], [1, "I can"], [1, "But only until two"], [2, "I'll take the rest then"], [2, "And Friday, if nobody else wants it"], [0, "You are the best, both of you"]] },
  { said: [[0, "The numbers look a little better than last week"], [0, "Mostly people who come back, not new ones"], [1, "That is the better kind"], [1, "Do we know why?"], [0, "Not yet, I'll look at it on Monday"]] },
  { said: [[0, "Could we write this down somewhere?"], [0, "Otherwise we have the same talk again in March"], [1, "Good idea, I put it in the notes"], [1, "Under decisions"]] },
  { said: [[0, "It broke for me when I had no connection"], [0, "Then it was fine again"], [1, "Which page?"], [1, "And was it the phone or the computer?"], [0, "The guest list"], [1, "Ah, I know that one. It asks for the photos twice"], [1, "I have a fix, it needs somebody to read it"], [0, "Send it over"]] },
  { said: [[0, "Can somebody read this before I send it?"], [0, "It goes to about two thousand people, so I am a bit nervous"], [1, "Reading"], [1, "Looks good, I only changed one word", "🙏"], [0, "Sent!"]] },
  { when: "morning", said: [[0, "I'll be offline from four, back tomorrow"], [0, "Everything I promised for today is done"], [1, "Enjoy!"], [1, "We won't break anything without you"]] },
  { when: "friday", said: [[0, "That was a good week"], [0, "Have a good weekend everyone"], [1, "You too!"], [2, "See you on Monday"], [2, "I'll bring breakfast"]] },
  { when: "friday", said: [[0, "I'd like to leave the release for Monday"], [0, "Nobody wants to fix things on a Saturday"], [1, "Agreed"], [1, "It can wait"]] },
  { said: [[0, "I would rather do one thing well than three halfway"], [1, "Agreed. Which one?"], [1, "I have a guess"], [0, "The calendar"], [0, "It is what people open first"]] },
  { said: [[0, "Do we still need the export button?"], [0, "Eleven people used it this month"], [1, "Those eleven will write to us, I promise"], [0, "Ha, okay, it stays"], [0, "But I'll move it out of the way"]] },
  { when: "morning", said: [[0, "Sorry, I was on the train"], [0, "Reading up now"], [1, "No hurry, nothing is burning"], [1, "The short version is in the last three messages"]] },
  { said: [[0, "The invoice for the photographer went out this morning"], [1, "Thank you!"], [1, "Did she send the last pictures too?"], [0, "Yes, they are in the folder"], [0, "The one with the dog is going to be everybody's favourite", "😂"]] },
  { said: [[0, "I tried the first run with my sister"], [0, "She stopped at the question about the time zone"], [1, "We could just take it from the browser"], [1, "It is right almost every time"], [0, "Yes, and ask only when it looks wrong"], [1, "I like it"]] },
  { when: "afternoon", said: [[0, "Is anybody else getting signed out on the test server?"], [1, "Yes, since lunch"], [2, "That was me, sorry"], [2, "Try again in five minutes"], [2, "Four, actually"], [0, "Back in, thanks"]] },
  { said: [[0, "I made the button text shorter everywhere"], [0, "\"Save\" instead of \"Save your changes\""], [1, "Much calmer"], [1, "Can we do the same in the mails?"], [0, "Next on my list"], [0, "Tomorrow, I think"]] },
  { said: [[0, "What do we say when somebody asks for a refund after a month?"], [1, "We say yes"], [1, "It happens twice a year and they tell their friends"], [0, "Fair", "💯"]] },
  { when: "afternoon", said: [[0, "The tests are green again"], [0, "It was the clock change, one of them was off by an hour"], [1, "It is always the clock"], [1, "Twice a year, like a birthday"], [2, "Every single time"]] },
  { said: [[0, "I found the slow query"], [0, "It loaded every booking since 2019 to show today's"], [1, "That explains a lot"], [1, "How long did it take before?"], [0, "Page opens in 200 ms now"], [1, "Nice work on this one", "🚀"]] },
  { said: [[0, "Can we talk about the empty calendar for a minute?"], [0, "People think something is broken"], [1, "What if it shows an example week, very light?"], [1, "With one booking in it, not ten"], [0, "Let me try that"], [0, "I'll have something to look at tomorrow"]] },
  { when: "morning", said: [[0, "Morning! Coffee machine is alive again"], [1, "The best news of the week"], [1, "I'm on my way"]] },
  { said: [[0, "The hostel in Lisbon asks for a group price"], [0, "They have six houses"], [1, "I would offer ten percent and see"], [1, "They will ask for fifteen"], [0, "Done, they said yes in four minutes"], [1, "Then it was too much"], [1, "Kidding, great!", "😂"]] },
  { said: [[0, "Who knows how the tax numbers work for Switzerland?"], [1, "I do, sadly"], [1, "Call me, it is faster than writing it down"], [0, "Calling"]] },
  { said: [[0, "I read all the answers to the survey"], [0, "The word that comes up most is \"calm\""], [1, "Really? That makes me happy"], [1, "What is the second?"], [0, "\"Printer\""], [1, "Oh no"]] },
  { when: "afternoon", said: [[0, "I have to pick up my daughter, back in an hour"], [1, "Take your time"], [1, "I'll watch the inbox"]] },
  { said: [[0, "Do we answer reviews in the store?"], [1, "The bad ones, yes"], [1, "And always with a name under it"], [0, "Then I'll do the three from this week"], [0, "One of them is even right"]] },
  { said: [[0, "Dark theme: the borders are too bright on my screen"], [1, "On mine too, I'll take them down a little"], [1, "Better?"], [0, "Better", "👍"]] },
]

const HOUSE: readonly Talk[] = [
  { when: "morning", said: [[0, "Lunch?"], [1, "Yes, where?"], [0, "The curry place, if we go before the queue"], [0, "So half past eleven"], [2, "I'm in"], [2, "Give me two minutes"]] },
  { when: "morning", said: [[0, "I brought too much soup"], [0, "It is on the stove, please help"], [1, "On my way", "❤️"], [2, "Save me a bowl"]] },
  { when: "morning", said: [[0, "Is the bakery open today?"], [1, "Until two"], [1, "I was there on Tuesday"], [1, "They have the ones with cardamom again"], [0, "Say no more"]] },
  { when: "morning", said: [[0, "Four of us are going to the market"], [0, "Does anybody want something?"], [1, "Olives please"], [2, "A bag of oranges, I'll pay you back"], [0, "Got it"]] },
  { said: [[0, "Somebody left a blue umbrella in the kitchen"], [1, "Mine!"], [1, "I thought it was on the bus"], [1, "Thank you, I looked everywhere"]] },
  { said: [[0, "The heating on our floor is making that noise again"], [1, "I called them, they come tomorrow between eight and ten"], [0, "You are a hero"], [0, "I put a coffee on your desk"]] },
  { when: "afternoon", said: [[0, "There is cake in the big room"], [0, "No reason, I just felt like it"], [1, "The best reason"], [2, "Is there any left?"], [0, "One piece, hurry", "🏃"]] },
  { said: [[0, "Who has the key to the bike room?"], [1, "It hangs next to the door now"], [1, "Please put it back, it was gone for two weeks"], [0, "Promise"]] },
  { when: "friday", said: [[0, "Board games tonight, who stays?"], [1, "Me!"], [1, "I can bring the new one"], [2, "Me too, if we don't play the long one again"], [0, "No promises"]] },
  { said: [[0, "The dishwasher is full and clean"], [0, "I emptied it the last three times, just saying"], [1, "Fair, I'll do it"], [1, "Done", "🙏"]] },
  { when: "morning", said: [[0, "Rain all day, so I would order something"], [0, "Pizza or dumplings?"], [1, "Dumplings"], [2, "Dumplings"], [0, "That was quick"], [0, "Tell me what you want before twelve"]] },
  { said: [[0, "Visitors from the design school come at three"], [0, "Can we clear the long table until then?"], [1, "Already half done"], [1, "I put the big monitor in my room"], [0, "Thank you!"]] },
]

export const OLDER_TALK = { work: WORK, house: HOUSE }

const MINUTE = 60
const FRIDAY = 5

export type OlderMessage = { fromId: bigint; text: string; date: number; reaction?: { userId: bigint; emoji: string } }

/** A working day's mornings and afternoons, latest first, from the last one before the day `date` is on. In the time of whoever looks. */
const workingHours = function* (date: number) {
  const day = new Date(date * 1_000)
  day.setHours(12, 0, 0, 0)
  while (true) {
    day.setDate(day.getDate() - 1)
    if (day.getDay() === 0 || day.getDay() === 6) continue
    const at = (hour: number, minute: number) => Math.floor(new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime() / 1_000)
    yield { from: at(13, 30), to: at(17, 45), when: day.getDay() === FRIDAY ? ["afternoon", "friday"] : ["afternoon"] }
    yield { from: at(9, 5), to: at(11, 20), when: ["morning"] }
  }
}

/** The `count` messages before `before`, oldest first. The first of them may be in the middle of a conversation. */
export const olderMessages = (options: {
  seed: number
  chatId: bigint
  count: number
  before: number
  selfUserId: bigint
  /** Everybody else who writes. */
  others: readonly bigint[]
  talk: readonly Talk[]
}): OlderMessage[] => {
  const random = new SeededRandom(mixSeed(options.seed, 0x7a1c, Number(options.chatId), 0))
  const fits = options.talk.filter(({ said }) => said.every(([who]) => who <= options.others.length))
  const newestFirst: OlderMessage[] = []
  let deck: Talk[] = []
  for (const hours of workingHours(options.before)) {
    if (newestFirst.length >= options.count) break
    const next = (cards: Talk[]) => cards.findIndex(({ when }) => when == null || hours.when.includes(when))
    if (next(deck) < 0) deck = [...deck, ...random.shuffle(fits)]
    const [talk] = deck.splice(next(deck), 1)
    const people = random.shuffle(options.others)
    // The account takes part in every other conversation at least.
    const seats = Math.max(...talk!.said.map(([who]) => who)) + 1
    people.splice(random.int(0, random.bool(0.6) ? Math.min(seats, people.length + 1) - 1 : people.length), 0, options.selfUserId)
    let date = random.int(hours.from, hours.to)
    const said = talk!.said.map(([who, text, emoji], index): OlderMessage => {
      const samePerson = index > 0 && talk!.said[index - 1]![0] === who
      date += samePerson ? random.int(12, 90) : random.int(MINUTE, 4 * MINUTE)
      return { fromId: people[who]!, text, date, ...(emoji ? { reaction: { userId: people[who === 0 ? 1 : 0]!, emoji } } : {}) }
    })
    newestFirst.push(...said.reverse())
  }
  return newestFirst.slice(0, options.count).reverse()
}
