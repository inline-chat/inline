package chat.inline.core

import chat.inline.core.data.Line
import chat.inline.core.data.Sending
import chat.inline.core.data.acks
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.core.engine.Refusal
import chat.inline.fixtures.person
import chat.inline.protocol.Dialog
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Things happen in any order while the connection fails in every way we know. Whatever happened, both sides end up the same. */
class RandomSyncTest {
    @Test fun `phone and server end up the same`() {
        // One round again: INLINE_FIRST=7 INLINE_SEEDS=7.
        val seeds = System.getenv("INLINE_SEEDS")?.toInt() ?: 150
        val next = AtomicInteger(System.getenv("INLINE_FIRST")?.toInt() ?: 1); val wrong = ConcurrentLinkedQueue<Pair<Int, Throwable>>()
        List(System.getenv("INLINE_THREADS")?.toInt() ?: 4) { thread { while (wrong.isEmpty()) { val seed = next.getAndIncrement(); if (seed > seeds) break; try { round(seed) } catch (t: Throwable) { wrong += seed to t } } } }.forEach { it.join() }
        wrong.minByOrNull { it.first }?.let { (seed, t) -> throw AssertionError("seed $seed: ${t.message}", t) }
    }

    private fun round(seed: Int) = world(seed) {
        val dice = Random(seed); val chats = mutableListOf(TEAM, 20L, 21L); val sent = ArrayList<String>(); val copied = HashMap<String, Long>(); var space: Long? = 5
        // In half of the rounds the server never keeps a change to itself. Then everything has to be right without a new connection.
        val open = dice.nextBoolean()
        server.chat(20, "Two"); server.chat(21, "Three"); server.chat(22, "Thread", parent = 20); chats += 22
        server.chat(23, "In a space", space = 5); server.chat(24, "Its thread", space = 5, parent = 23); chats += listOf(23, 24); server.chat(25, "In a chat of others", parent = 900); server.chat(26, "Its thread", parent = 25); chats += listOf(25, 26); server.person(person(3, "Carol")); server.longest = dice.nextInt(5, 60)
        server.later = { answer -> test.backgroundScope.launch { delay(dice.nextLong(400)); answer() } }
        var refusing = 0; server.refuse = { if (it.method != Method.SEND_MESSAGE && refusing > 0 && refusing-- > 0) RpcError.Code.INTERNAL_ERROR else null }
        val there = chats.associateWithTo(HashMap()) { ArrayList<Long>() }; var watching: Job? = null; var cleared = false
        start()
        repeat(120) { step ->
            val chat = chats.random(dice); val ids = there.getValue(chat)
            when (dice.nextInt(60)) {
                in 0..5 -> ids += server.post(chat, if (dice.nextInt(5) == 0) 1 else BOB, "s$step").id
                6, 7 -> ids.randomOrNull(dice)?.let { server.edit(chat, it, "e$step") }
                8 -> ids.randomOrNull(dice)?.let { server.delete(chat, it); ids -= it }
                9, 10 -> { sent += "m$step"; account.send(chat, "m$step") }
                11 -> if (!open) server.pushing = !server.pushing
                12 -> server.disconnect()
                13 -> server.loseAnswerTo = listOf(Method.SEND_MESSAGE, Method.FORWARD_MESSAGES, Method.GET_UPDATES, Method.GET_CHAT, Method.GET_CHATS).random(dice)
                14 -> conditions.value = Conditions(if (dice.nextBoolean()) null else dice.nextLong(3), dice.nextInt(4) > 0)
                15 -> { kill(); start() }
                16 -> server.reachable = dice.nextBoolean()
                17 -> refusing = dice.nextInt(12)
                19, 20 -> ids.randomOrNull(dice)?.let { server.react(chat, it, listOf(BOB, 3L).random(dice), listOf("a", "b").random(dice)) }
                54, 55 -> ids.randomOrNull(dice)?.let { server.ack(chat, it, listOf(1, BOB, 3L).random(dice), dice.nextBoolean()) }
                56 -> { val id = ids.randomOrNull(dice); val on = dice.nextBoolean(); if (id != null) test.backgroundScope.launch { try { account.ack(chat, id, on) } catch (_: CallFailed) {} } }
                // Each goes on once, to one chat.
                in 57..59 -> { val id = server.post(TEAM, BOB, "q$step").id; test.backgroundScope.launch { delay(dice.nextLong(2_000)); try { account.forward(TEAM, listOf(id), chat); copied["q$step"] = chat } catch (_: CallFailed) {} catch (_: Gone) {} } }
                21 -> server.readElsewhere(chat, ids.randomOrNull(dice))
                22 -> server.openElsewhere(chat, dice.nextInt(3) > 0)
                23 -> server.rename(chat, "t$step")
                24 -> server.note(chat, "n$step")
                25 -> server.agentState(chat)
                34 -> server.joinedBy(chat, 3)
                35 -> if (dice.nextInt(4) == 0) repeat(dice.nextInt(20, 130)) { server.said(chat, BOB, "c$step $it") }
                // An agent writes.
                36, 37 -> ids.randomOrNull(dice)?.let { id -> test.backgroundScope.launch { repeat(dice.nextInt(30)) { if (chat in server.ours()) server.edit(chat, id, "w$step $it"); delay(150) } } }
                38 -> if (23L in chats) server.move(23, space.takeIf { dice.nextBoolean() })
                // The thread is in a chat of others.
                40 -> if (25L in chats && store.toSend().none { it == 25L }) { server.takeOut(25); delay(dice.nextLong(3_000)); server.putBack(25) }
                39 -> if (dice.nextInt(4) == 0 && store.toSend().none { it == 23L || it == 24L }) {
                    val was = chats.associateWith { server.messages(it) }; server.deleteSpace(5); space = null
                    // What was sent there went with it.
                    val gone = (chats - server.ours()).toSet(); chats -= gone; sent -= gone.flatMap { was.getValue(it) }.mapNotNull { it.second }.toSet()
                }
                26 -> if (dice.nextInt(4) == 0) { server.clear(chat, before = if (dice.nextBoolean()) null else clock() / 1000 - 20); cleared = true; ids.clear() }
                // The server never says that of a thread.
                27 -> if (dice.nextInt(4) == 0 && chat != 22L) server.removeAndAdd(chat)
                28 -> { val to = lines(chat).lines.firstOrNull { it.sending == null }?.message?.id; if (to != null) test.backgroundScope.launch { try { account.read(chat, to) } catch (_: CallFailed) {} } }
                29 -> { watching?.cancel(); watching = test.backgroundScope.launch { account.watch(chat) } }
                18 -> { val now = lines(chat, 1000); test.backgroundScope.launch { try { account.older(chat, now) } catch (_: CallFailed) {} } }
                30 -> if (dice.nextInt(3) == 0) { val new = 100L + step; server.chat(new, "New", open = false); server.add(new); chats += new; there[new] = ArrayList() }
                // The server says nothing of a direct chat that was started elsewhere until something is written in it.
                33 -> if (dice.nextInt(3) == 0) { val new = 300L + step; server.chat(new, "", with = person(new, "P$step")); chats += new; there[new] = arrayListOf(server.post(new, if (dice.nextBoolean()) 1 else new, "s$step").id) }
                31 -> server.archiveElsewhere(chat, dice.nextBoolean())
                41 -> server.pinElsewhere(chat, dice.nextBoolean())
                42 -> server.muteElsewhere(chat, dice.nextBoolean())
                // What the person does here, also while there is no connection. Those that come to nothing must leave nothing behind.
                in 43..49 -> {
                    val id = ids.randomOrNull(dice); val on = dice.nextBoolean(); val kind = dice.nextInt(9)
                    test.backgroundScope.launch { try { when (kind) {
                        0 -> account.open(chat, on); 1 -> account.archive(chat, on); 2 -> account.pin(chat, on); 3 -> account.mute(chat, on); 4 -> account.follow(chat, on)
                        5 -> account.unread(chat); 6 -> account.rename(chat, "h$step", if (step % 2 == 0) "🎈" else "")
                        7 -> id?.let { account.react(chat, it, "c", on) }
                        else -> id?.let { account.edit(chat, it, "h$step") }
                    } } catch (_: CallFailed) {} }
                }
                // Its thread goes with it and comes back with it. What waits to be sent there would fail for good.
                32 -> if (store.toSend().none { it == 20L || it == 22L }) { server.removeFrom(20); delay(dice.nextLong(3_000)); server.addAgain(20) }
                else -> delay(dice.nextLong(20_000))
            }
            if (dice.nextInt(3) == 0) delay(dice.nextLong(300))
        }
        // The trouble is over. Everything has to come together without any help.
        server.pushing = true; server.reachable = true; server.loseAnswerTo = null; refusing = 0
        if (!open) { conditions.value = Conditions(null, true); delay(100) }
        conditions.value = Conditions(conditions.value.network ?: 9, true); wait(120)
        assertEquals(Link.Online, account.link.value)
        watching?.cancel(); assertEquals(server.kept(), ids().toSet(), "the main list"); assertEquals(server.ours(), chats.toSet())
        for (chat in chats) {
            // Whoever opens it sees all of it as it is, also one that nobody opened before.
            val watch = test.backgroundScope.launch { account.watch(chat) }; wait(); watch.cancel()
            repeat(20) { val now = lines(chat, 1000); if (!now.complete) account.older(chat, now) }
            // What came to nothing in all the trouble is tried again by hand. If the chat it is from was cleared, that is in vain.
            fun failed(all: List<Line>) = all.filter { it.sending == Sending.Failed && it.message.message.orEmpty().startsWith("q") }
            failed(lines(chat, 1000).lines).let { some -> some.forEach { account.retry(it.key) }; if (some.isNotEmpty()) wait(60) }
            if (cleared) failed(lines(chat, 1000).lines).forEach { account.discard(it.key) }
            val lines = lines(chat, 1000)
            assertTrue(lines.complete, "chat $chat isn't complete"); assertEquals(emptyList(), lines.lines.filter { it.sending != null }.map { "${it.sending} ${it.message.message} ${store.named().find { row -> row.random == it.key }?.message}" }, "still sending in $chat, on the server: ${server.messages(chat).takeLast(30)}, here from ${lines.from}: ${lines.lines.map { it.message.id }}")
            assertEquals(server.messages(chat), lines.lines.map { it.message.id to it.message.message }.reversed())
            assertEquals(server.unread(chat), unread(chat), "unread in $chat")
            fun known(it: Dialog) = listOf(it.pinned == true, it.archived == true, it.open_ == true, it.unread_mark == true, it.notification_settings?.mode, it.follow_mode)
            assertEquals(known(server.dialog(chat)), known(dialog(chat)), "what is set for $chat")
            assertEquals(server.title(chat), account.chat(chat).first()?.chat?.title); assertEquals(server.newest(chat), account.chat(chat).first()?.newest?.id, "what the list shows of $chat")
            // Nobody repeats a reaction that was missed. They come with the newest page, which is read again for whoever opens the chat.
            assertEquals(server.reactions(chat).entries.toList().takeLast(50).associate { it.toPair() }, lines.lines.take(50).associate { it.message.id to it.message.reactions?.reactions.orEmpty().map { r -> r.user_id to r.emoji }.toSet() })
            // Who has seen to a message has a number like any change, so nothing of it is missed.
            for (line in lines.lines) assertEquals(server.acks(chat, line.message.id), line.message.acks.map { it.user_id }.toSet(), "seen to ${line.message.id} in $chat")
            assertEquals(lines.lines.size, lines.lines.distinctBy { it.key }.size)
            // Whoever wrote has a name, if not at once.
            val who = lines.lines.mapTo(HashSet()) { it.message.from_id }; if (account.users(who).size < who.size) wait(); assertEquals(server.names(who), account.users(who).mapValues { it.value.first_name })
        }
        assertEquals(server.kept(), ids().toSet(), "the main list, once every chat was opened")
        if (!cleared) assertEquals(sent.sorted(), chats.flatMap { server.messages(it) }.mapNotNull { it.second }.filter { it.startsWith("m") }.sorted())
        for (chat in chats.filter { it != TEAM }) for ((text, times) in server.messages(chat).groupingBy { it.second }.eachCount()) if (text.orEmpty().startsWith("q")) assertEquals(1, times, "copies of $text in $chat")
        if (!cleared) for ((text, chat) in copied) if (chat in chats) assertEquals(if (chat == TEAM) 2 else 1, server.messages(chat).count { it.second == text }, "copies of $text in $chat")
        assertTrue(problems.all { it is Refusal || it is NoAnswer }, problems.toString())
    }
}
