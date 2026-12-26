package chat.inline.core

import chat.inline.core.engine.Conditions
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.Link
import chat.inline.core.engine.Refusal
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
        val seeds = System.getenv("INLINE_SEEDS")?.toInt() ?: 150
        val next = AtomicInteger(1); val wrong = ConcurrentLinkedQueue<Pair<Int, Throwable>>()
        List(4) { thread { while (wrong.isEmpty()) { val seed = next.getAndIncrement(); if (seed > seeds) break; try { round(seed) } catch (t: Throwable) { wrong += seed to t } } } }.forEach { it.join() }
        wrong.minByOrNull { it.first }?.let { (seed, t) -> throw AssertionError("seed $seed: ${t.message}", t) }
    }

    private fun round(seed: Int) = world(seed) {
        val dice = Random(seed); val chats = mutableListOf(TEAM, 20L, 21L); val sent = ArrayList<String>()
        server.chat(20, "Two"); server.chat(21, "Three"); server.chat(22, "Thread", parent = 20); chats += 22; server.longest = dice.nextInt(5, 60)
        server.later = { answer -> test.backgroundScope.launch { delay(dice.nextLong(400)); answer() } }
        var refusing = 0; server.refuse = { if (it.method != Method.SEND_MESSAGE && refusing > 0 && refusing-- > 0) RpcError.Code.INTERNAL_ERROR else null }
        val there = chats.associateWithTo(HashMap()) { ArrayList<Long>() }; var watching: Job? = null; var cleared = false
        start()
        repeat(120) { step ->
            val chat = chats.random(dice); val ids = there.getValue(chat)
            when (dice.nextInt(34)) {
                in 0..5 -> ids += server.post(chat, BOB, "s$step").id
                6, 7 -> ids.randomOrNull(dice)?.let { server.edit(chat, it, "e$step") }
                8 -> ids.randomOrNull(dice)?.let { server.delete(chat, it); ids -= it }
                9, 10 -> { sent += "m$step"; account.send(chat, "m$step") }
                11 -> server.pushing = !server.pushing
                12 -> server.disconnect()
                13 -> server.loseAnswerTo = listOf(Method.SEND_MESSAGE, Method.GET_UPDATES, Method.GET_CHAT, Method.GET_CHATS).random(dice)
                14 -> conditions.value = Conditions(if (dice.nextBoolean()) null else dice.nextLong(3), dice.nextInt(4) > 0)
                15 -> { kill(); start() }
                16 -> server.reachable = dice.nextBoolean()
                17 -> refusing = dice.nextInt(12)
                19, 20 -> ids.randomOrNull(dice)?.let { server.react(chat, it, listOf(BOB, 3L).random(dice), listOf("a", "b").random(dice)) }
                21 -> server.readElsewhere(chat, ids.randomOrNull(dice))
                22 -> server.openElsewhere(chat)
                23 -> server.rename(chat, "t$step")
                24 -> server.note(chat, "n$step")
                25 -> server.agentState(chat)
                26 -> if (dice.nextInt(4) == 0) { server.clear(chat, before = if (dice.nextBoolean()) null else clock() / 1000 - 20); cleared = true; ids.clear() }
                // The server never says that of a thread.
                27 -> if (dice.nextInt(4) == 0 && chat != 22L) server.removeAndAdd(chat)
                28 -> { val to = lines(chat).lines.firstOrNull { it.sending == null }?.message?.id; if (to != null) test.backgroundScope.launch { try { account.read(chat, to) } catch (_: CallFailed) {} } }
                29 -> { watching?.cancel(); watching = test.backgroundScope.launch { account.watch(chat) } }
                18 -> { val now = lines(chat, 1000); test.backgroundScope.launch { try { account.older(chat, now) } catch (_: CallFailed) {} } }
                30 -> if (dice.nextInt(3) == 0) { val new = 100L + step; server.chat(new, "New"); server.add(new); chats += new; there[new] = ArrayList() }
                else -> delay(dice.nextLong(20_000))
            }
            if (dice.nextInt(3) == 0) delay(dice.nextLong(300))
        }
        // The trouble is over. Everything has to come together without any help.
        server.pushing = true; server.reachable = true; server.loseAnswerTo = null; refusing = 0
        conditions.value = Conditions(null, true); delay(100); conditions.value = Conditions(9, true); wait(120)
        assertEquals(Link.Online, account.link.value)
        watching?.cancel(); assertEquals(server.told(), ids().toSet()); val told = server.told()
        for (chat in chats) if (chat in told) {
            // Whoever opens it sees the reactions as they are.
            val open = test.backgroundScope.launch { account.watch(chat) }; wait(); open.cancel()
            repeat(20) { val now = lines(chat, 1000); if (!now.complete) account.older(chat, now) }
            val lines = lines(chat, 1000)
            assertTrue(lines.complete, "chat $chat isn't complete"); assertEquals(emptyList(), lines.lines.filter { it.sending != null }.map { "${it.sending} ${it.message.message} ${store.named().find { row -> row.random == it.key }?.message}" }, "still sending in $chat, on the server: ${server.messages(chat).takeLast(30)}, here from ${lines.from}: ${lines.lines.map { it.message.id }}")
            assertEquals(server.messages(chat), lines.lines.map { it.message.id to it.message.message }.reversed())
            assertEquals(server.unread(chat), account.chats.first().single { it.chat.id == chat }.dialog.unread_count, "unread in $chat")
            assertEquals(server.title(chat), account.chats.first().single { it.chat.id == chat }.chat.title)
            assertEquals(server.reactions(chat), lines.lines.associate { it.message.id to it.message.reactions?.reactions.orEmpty().map { r -> r.user_id to r.emoji }.toSet() })
            assertEquals(lines.lines.size, lines.lines.distinctBy { it.key }.size)
        }
        if (!cleared) assertEquals(sent.sorted(), chats.flatMap { server.messages(it) }.mapNotNull { it.second }.filter { it.startsWith("m") }.sorted())
        assertTrue(problems.all { it is Refusal }, problems.toString())
    }
}
