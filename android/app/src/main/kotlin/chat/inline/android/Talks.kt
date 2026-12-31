package chat.inline.android

import chat.inline.core.Push

/**
 * What the person was told of and hasn't looked at yet, by chat, and when the phone rings for it. It knows nothing of
 * Android, so that it can be tried without a phone. For one thread at a time.
 */
internal class Talks(/** Only for how long ago something was. It isn't a date. */ private val clock: () -> Long) {
    /** One message. [from] 0: the person's own, written in the notification. */
    data class Word(val message: Long, val from: Long, val name: String, val text: String, val at: Long, val face: String? = null)
    class Talk(val chat: Long) {
        /** Null: two people talk, or the thread has no title. */
        var title: String? = null; var emoji: String? = null; var urgent = false
        /** One of them rang, or would have. Without it all of them came silently. */
        var loud = false
        val words = ArrayList<Word>()
        /** The newest message that it has shown, also when it was taken away since. */
        var newest = 0L
        /** The newest message there when the person answered in the notification. Up to that one it stays until they look at the chat or wipe it away, so that they can go on. */
        var answered = 0L
        internal var rang = Long.MIN_VALUE / 2
        /** When it was put on screen last. */
        internal var put = 0L
        /** Several people write. */
        val many get() = title != null || words.mapNotNullTo(HashSet()) { word -> word.from.takeIf { word.message > 0 } }.size > 1
    }
    enum class Ring { Urgent, Aloud, Quietly }

    private val talks = LinkedHashMap<Long, Talk>()
    /** Both Google and the server can tell of the same one twice. */
    private val had = LinkedHashSet<Pair<Long, Long>>()
    /** Up to where a chat was read, as far as anyone said so. */
    private val seen = HashMap<Long, Long>()
    /** What there was no room for any more, until someone takes it off the screen. */
    val dropped = LinkedHashSet<Long>()
    /** The chat on screen. */
    var looking: Long? = null

    val all: Collection<Talk> get() = talks.values
    operator fun get(chat: Long): Talk? = talks[chat]

    /** Null: there is nothing new to show. */
    fun said(new: Push.Said, at: Long): Ring? {
        if (!had.add(new.chat to new.message)) return null
        if (had.size > REMEMBERED) had.remove(had.first())
        if (new.chat == looking || new.message <= (seen[new.chat] ?: 0)) return null
        val talk = talks.remove(new.chat) ?: Talk(new.chat); talks[new.chat] = talk
        while (talks.size > MOST) talks.keys.first().let { talks -= it; dropped += it }
        talk.title = new.title; talk.emoji = new.emoji; if (new.urgent) talk.urgent = true; if (!new.silent) talk.loud = true
        // A later one can be here first.
        val place = talk.words.indexOfLast { it.message in 1 until new.message || it.message == 0L } + 1
        talk.words.add(place, Word(new.message, new.from, new.name, new.text, at, new.face)); while (talk.words.size > WORDS) talk.words.removeAt(0)
        talk.newest = maxOf(talk.newest, new.message)
        val now = clock(); if (new.urgent) { talk.rang = now; return Ring.Urgent }
        if (new.silent || now - talk.rang < if (talk.many) OFTEN_MANY else OFTEN) return Ring.Quietly
        talk.rang = now; return Ring.Aloud
    }

    /** True: what is shown isn't right any more. */
    fun read(chat: Long, upTo: Long): Boolean {
        if (upTo > (seen[chat] ?: 0)) seen[chat] = upTo
        val talk = talks[chat] ?: return false
        // Answering it reads it. What was there stays, as long as nothing newer was read.
        if (upTo <= talk.answered) return false
        if (!talk.words.removeAll { it.message in 1..upTo }) return false
        if (talk.words.none { it.message > 0 }) talks -= chat
        return true
    }

    fun deleted(chat: Long, messages: Collection<Long>): Boolean {
        messages.forEach { had += chat to it }
        val talk = talks[chat] ?: return false; if (!talk.words.removeAll { it.message in messages }) return false
        if (talk.words.none { it.message > 0 }) talks -= chat
        return true
    }

    /** The person wrote this in the notification. [at] is a date, as for the others: Android throws away what claims to be old. */
    fun answered(chat: Long, text: String, at: Long) { val talk = talks[chat] ?: return; talk.answered = talk.newest; talk.words += Word(0, 0, "", text, at); if (talk.words.size > WORDS) talk.words.removeAt(0) }

    fun forget(chat: Long): Boolean = talks.remove(chat) != null

    /** Those that aren't [there] any more were wiped away. Android needs a moment to say that a new one is. */
    fun keepOnly(there: Set<Long>) { val now = clock(); talks.values.removeAll { it.chat !in there && now - it.put > JUST_PUT } }
    fun put(talk: Talk) { talk.put = clock() }

    /** One that is still on screen from before the app was ended. */
    fun restore(old: Talk) { if (old.chat !in talks) { old.put = clock(); talks[old.chat] = old; old.words.forEach { if (it.message > 0) had += old.chat to it.message } } }
    fun clear() { talks.clear(); had.clear(); seen.clear(); dropped.clear() }

    internal companion object {
        const val WORDS = 25; const val MOST = 20; const val REMEMBERED = 500
        /** Milliseconds between two rings of one chat. */
        const val OFTEN = 5_000L; const val OFTEN_MANY = 20_000L
        const val JUST_PUT = 2_000L
    }
}
