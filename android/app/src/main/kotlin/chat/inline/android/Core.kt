package chat.inline.android

import android.app.Activity
import android.app.Application
import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Bundle
import android.os.StrictMode
import android.os.SystemClock
import android.util.Log
import androidx.room3.Room
import chat.inline.core.Account
import chat.inline.core.Arrived
import chat.inline.core.CodeSent
import chat.inline.core.Device
import chat.inline.core.News
import chat.inline.core.Outbox
import chat.inline.core.Push
import chat.inline.core.Session
import chat.inline.core.SignIn
import chat.inline.core.SignInFailed
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Store
import chat.inline.core.data.ruined
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Link
import chat.inline.core.engine.Refusal
import chat.inline.core.engine.Transport
import chat.inline.core.engine.secure.ChoosingTransport
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.Message
import chat.inline.ui.Notices
import java.io.File
import java.io.IOException
import java.util.TimeZone
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient

class InlineApp : Application() {
    val core by lazy { Core(this) }
    override fun onCreate() {
        super.onCreate()
        // Writes to the log what is slow on the main thread and what is left open.
        if (BuildConfig.DEBUG) StrictMode.enableDefaults()
        core.report.watch()
        core.start()
    }
    override fun onConfigurationChanged(new: Configuration) { super.onConfigurationChanged(new); core.reword() }
}

/** Everything that lives as long as the app does, put together by hand. */
class Core(private val context: Application) {
    sealed interface State {
        data object Starting : State
        data object SignedOut : State
        /** Signed in to a new account, which needs a name first. */
        data object Nameless : State
        class SignedIn(val account: Account, val lists: Lists, val drafts: Drafts, private val work: CoroutineScope, internal val core: Core) : State {
            /** What was looked for in all chats. */
            internal val looking = Looking(account)
            /** What is being written, by chat: a draft can't keep the photos in it. */
            internal val writing = HashMap<Long, Writing>()
            /** What bots were told, by chat. */
            internal val told = HashMap<Long, Told>()
            /** On the main thread, for as long as the account is open: what was begun on a page goes on when the page is gone. */
            internal val lasting by lazy { CoroutineScope(work.coroutineContext + Dispatchers.Main.immediate) }
            /** Does something, and says so if it comes to nothing: without a connection, when the server doesn't want it, or on a full phone. */
            suspend fun attempt(work: suspend Account.() -> Unit) {
                try { account.work() } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                    if (trouble !is CallFailed) Log.w("Inline", trouble.javaClass.simpleName)
                    core.notices.show(core.words.value[when {
                        trouble is ConnectionLost -> R.string.no_connection
                        // A phone signed in for less than a day can't sign out the others by itself.
                        trouble is Refusal && trouble.message == "session_too_new_check_email" -> R.string.sign_out_check_email
                        trouble is Refusal && trouble.message == "session_too_new" -> R.string.sign_out_wait
                        else -> R.string.refused
                    }])
                }
            }
            /**
             * The same, for what someone waits for before the next page comes. Without a connection that would take a minute, so
             * after some seconds it is said instead. What is on the phone needs none.
             */
            suspend fun soon(work: suspend Account.() -> Unit) = attempt {
                core.waiting.update { it + 1 }
                try { coroutineScope {
                    val watch = launch { while (true) { if (withTimeoutOrNull(PATIENCE) { link.first { it == Link.Online } } == null) throw ConnectionLost(); link.first { it != Link.Online } } }
                    work(); watch.cancel()
                } } finally { core.waiting.update { it - 1 } }
            }
            /** The same, and it goes on also when its screen is gone. */
            fun act(work: suspend Account.() -> Unit): Job = this.work.launch { attempt(work) }
            /** The same, for what can be taken back. */
            fun act(done: Int, undo: suspend Account.() -> Unit, work: suspend Account.() -> Unit) {
                val doing = act(work)
                this.work.launch { val words = core.words.value; if (core.notices.show(words[done], words[R.string.undo])) { doing.join(); act(undo) } }
            }
        }
    }
    private class Open(val account: Account, val store: Store, /** Everything that runs for it. */ val work: CoroutineScope)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    // Takes long to make, since it reads the phone's certificates. The first screen doesn't need it.
    private val http by lazy { OkHttpClient.Builder().apply { madeUpPictures?.let(::addInterceptor) }.build() }
    val words = MutableStateFlow(Words(context))
    val notices = Notices()
    val photos = Photos({ context.cacheDir }, { http }, scope)
    val files = Files({ context.cacheDir }, { http }, scope)
    val sound = Sound(context, scope) { words.value.length(it) }
    val recorder = Recorder(context, scope) { sound.stop() }
    val attach = Attach(context)
    val loads = Loads(context) { settings }
    /** Bytes that can be had from the server again. */
    fun stored(): Long = photos.size() + files.size()
    fun clearStored(done: () -> Unit) { scope.launch(Dispatchers.IO) { photos.clear(); files.clear(); photos.back.update { it + 1 }; withContext(Dispatchers.Main) { done() } } }
    val emoji = Emoji(context)
    val report = Report(context)
    val google = Google(context)
    val bell = Bell(context, scope, words, photos) { id -> (state.value as? State.SignedIn)?.account?.takeIf { session != null }?.users(setOf(id))?.get(id) }
    /** A page that someone asked for outside of the app: they tapped a notification. It is opened once. */
    val going = MutableStateFlow<Place?>(null)
    /** A link that someone tapped, in the app or outside of it. Without an account it waits until there is one. */
    val door = MutableStateFlow<Door?>(null)
    /** What goes to a chat that is still to be picked. */
    @Volatile var handed: Handed? = null
    /** Goes up when another app shares something. */
    val asked = MutableStateFlow(0)
    /** Up to which of them a chat was asked for. Here, since [asked] begins anew too when Android ended the app. */
    var answered = 0
    /** How many pages are on their way that someone tapped for. */
    val waiting = MutableStateFlow(0)
    private val given = MutableStateFlow<Pair<Long, Handed>?>(null)
    fun handTo(chat: Long, what: Handed) { handed = null; given.value = chat to what }
    /** For the screen of a chat: what someone wants to send there. It is given once. */
    suspend fun given(chat: Long, take: (Handed) -> Unit) { given.collect { if (it?.first == chat) { given.value = null; take(it.second) } } }
    private val settings by lazy { context.getSharedPreferences("settings", Context.MODE_PRIVATE) }
    /** Light or dark, whatever the phone is. Null: as the phone. */
    val dark by lazy {
        // The first picture needs it, so there is no way around waiting for the disk.
        val before = StrictMode.allowThreadDiskReads()
        try { MutableStateFlow(if (settings.contains("dark")) settings.getBoolean("dark", false) else null) } finally { StrictMode.setThreadPolicy(before) }
    }
    fun dark(new: Boolean?) {
        dark.value = new; settings.edit { if (new == null) remove("dark") else putBoolean("dark", new) }
        // For the phone's own part, which is what is seen until the app is there.
        if (Build.VERSION.SDK_INT >= 31) context.getSystemService(UiModeManager::class.java).setApplicationNightMode(when (new) { null -> UiModeManager.MODE_NIGHT_AUTO; true -> UiModeManager.MODE_NIGHT_YES; false -> UiModeManager.MODE_NIGHT_NO })
    }
    /** What a double tap on a message does. */
    enum class Twice { Ack, Reply, Heart, ThumbsUp, Emoji, Nothing }
    val twice by lazy { MutableStateFlow(Twice.entries.find { it.name == settings.getString("twice", null) } ?: Twice.Ack) }
    fun twice(new: Twice) { twice.value = new; settings.edit { putString("twice", new.name) } }
    /** Someone is signed in, and it isn't the made-up account. */
    val real get() = session != null
    /** Whether to ask now if the app may notify. */
    fun mayAsk(): Boolean { val times = settings.getInt("asked", 0); val now = System.currentTimeMillis(); if (times >= 2 || times == 1 && now - settings.getLong("askedAt", 0) < 7 * 86_400_000L) return false; settings.edit { putInt("asked", times + 1); putLong("askedAt", now) }; return true }
    /** Numbers alone don't say how they are read, so it starts with a sign that does. */
    val version = "\u200E${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"
    private val secrets by lazy { Secrets(context) }
    private val conditions = MutableStateFlow(Conditions(null, false))
    private val _state = MutableStateFlow<State>(State.Starting)
    val state: StateFlow<State> = _state.asStateFlow()
    /** There is nothing to show yet. */
    val empty get() = when (val now = _state.value) { State.Starting -> true; is State.SignedIn -> !now.lists.shown.value.ready; else -> false }

    private val device by lazy {
        val kept = context.getSharedPreferences("device", Context.MODE_PRIVATE)
        val id = kept.getString("id", null) ?: UUID.randomUUID().toString().also { kept.edit { putString("id", it) } }
        Device(id, "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}", /* The server takes only numbers with dots between them, and nothing else says which build it is. */ "${BuildConfig.VERSION_NAME}.${BuildConfig.VERSION_CODE}", BuildConfig.VERSION_CODE, Build.VERSION.RELEASE, TimeZone.getDefault().id)
    }
    private val signIn by lazy { SignIn(http, BuildConfig.SERVER, device) }

    private val changing = Mutex()
    private var open: Open? = null
    private var session: Session? = null
    private lateinit var starting: Job

    fun start() {
        // A push can be what started the app, and is given to it right after this.
        google.start()
        watchPhone()
        scope.launch(Dispatchers.IO) { attach.tidy() }
        scope.launch { http }
        starting = scope.launch {
            val kept = try { patiently(read = secrets::session) } catch (_: IOException) { Log.w("Inline", "the session can't be read"); null }
            // Signing out can have been cut short.
            if (secrets.isEmpty) { removeData(); bell.clear(); google.leave() }
            if (kept != null) enter(kept) else _state.value = State.SignedOut
        }
        scope.launch { conditions.map { it.network != null }.distinctUntilChanged().collect { if (it) endSessions() } }
        scope.launch { bell.prepare(); lookAgain(); state.first { it != State.Starting }; standing.collect { if (it) Standby.start(context) else Standby.stop(context) } }
    }

    /** Something that was written waits to be sent. */
    @OptIn(ExperimentalCoroutinesApi::class) private val waits = state.flatMapLatest { now -> when (now) { State.Starting -> emptyFlow(); is State.SignedIn -> now.account.waiting; else -> flowOf(false) } }

    // ---- while nobody looks at the app ----

    /** What the person was told of and isn't here yet, and what they said they have read. By chat, up to which message. */
    private data class Todo(val bring: Map<Long, Long> = emptyMap(), val read: Map<Long, Long> = emptyMap(), /** Google threw away what it had for the phone. */ val missed: Boolean = false) { val nothing get() = bring.isEmpty() && read.isEmpty() && !missed }
    /** What they have read, for as long as the server doesn't know: Android can end the app before there is a network. */
    private val unsaid by lazy { context.getSharedPreferences("read", Context.MODE_PRIVATE) }; private var remembered = false
    private val todo = MutableStateFlow(Todo()); private var busies = 0
    private fun busy(on: Boolean) = synchronized(todo) { busies += if (on) 1 else -1; val now = busies > 0; conditions.update { it.copy(busy = now) } }

    /** Connects, and is done when everything that needs the server is done. False: something is left. */
    suspend fun finish(): Boolean { busy(true); try {
        // The person can answer another notification while this is going on, and no second job is asked for then.
        while (true) { val all = bringAndRead(); waits.first { !it }; if (!all) return false; if (todo.value.nothing) return true }
        @Suppress("UNREACHABLE_CODE") return true
    } finally { busy(false) } }
    private val finishing = Mutex()
    private suspend fun bringAndRead(): Boolean = finishing.withLock {
        if (!remembered) { remembered = true; val old = withContext(Dispatchers.IO) { unsaid.all }; todo.update { it.copy(read = old.entries.mapNotNull { (chat, upTo) -> chat.toLongOrNull()?.let { id -> id to upTo as Long } }.toMap() + it.read, missed = it.missed || MISSED in old) } }
        while (true) {
            val now = todo.value; if (now.nothing) return true
            val account = (state.first { it != State.Starting } as? State.SignedIn)?.account ?: run { todo.value = Todo(); return true }
            // A chat can be gone meanwhile, and then there is nothing to do for it.
            suspend fun all(what: Map<Long, Long>, act: suspend (Long, Long) -> Unit) = withTimeoutOrNull(SOON) { what.all { (chat, message) -> try { act(chat, message); true } catch (no: CallFailed) { no is Refusal && !no.passing } } } == true
            val there = all(now.bring) { chat, message -> account.bring(chat, message) }; val read = all(now.read) { chat, message -> account.read(chat, message) }
            // What came meanwhile is told by the app's own connection, for once.
            val heard = !now.missed || withTimeoutOrNull(SOON) { account.link.first { it == Link.Online }; delay(CATCH_UP); true } == true
            // What couldn't be brought comes with the next connection anyway.
            todo.update { new -> Todo(new.bring.filter { now.bring[it.key] != it.value }, if (read) new.read.filter { now.read[it.key] != it.value } else new.read, new.missed && !heard) }
            if (now.missed && heard) unsaid.edit { remove(MISSED) }
            if (read) unsaid.edit { for ((chat, upTo) in now.read) if (unsaid.getLong("$chat", 0) <= upTo) remove("$chat") }
            if (!there || !read || !heard) return read && heard
        }
        @Suppress("UNREACHABLE_CODE") true
    }

    /** Google woke the app, with something that the server encrypted for it. Null: with nothing, since so much came. On a thread of Google's. */
    fun woken(with: Map<String, String>?, at: Long) {
        val turn = leaves; val mine = try { secrets.push() } catch (_: IOException) { null } ?: return
        if (with != null) {
            // For someone who was signed in here before.
            if (with["recipientUserId"] != "${mine.first}") return
            val push = with["encryptedContent"]?.let(mine.second::open)
            when (push) { null -> google.doubt(); is Push.Said -> { bell.heard(push, if (at > 0) at else System.currentTimeMillis()); todo.update { it.copy(bring = it.bring + (push.chat to maxOf(push.message, it.bring[push.chat] ?: 0))) } }; else -> bell.heard(push, if (at > 0) at else System.currentTimeMillis()) }
            // They signed out while it was opened.
            if (turn != leaves) { bell.clear(); return }
            if (push != null && push !is Push.Said) return
        } else { todo.update { it.copy(missed = true) }; unsaid.edit(now = true) { putBoolean(MISSED, true) } }
        Later.ask(context)
    }

    /** What someone did in a notification: they wrote this, or have read the chat [upTo] a message. [done]: Android may stop the app from then on. */
    fun answer(chat: Long, upTo: Long, text: String?, done: () -> Unit) { scope.launch {
        try {
            val kept = withTimeoutOrNull(SHORT) {
                val account = (state.first { it != State.Starting } as? State.SignedIn)?.account ?: return@withTimeoutOrNull false
                if (text != null) { try { account.send(chat, text) } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { return@withTimeoutOrNull false }; bell.answered(chat, text) } else bell.forget(chat)
                if (upTo > 0) { todo.update { it.copy(read = it.read + (chat to maxOf(upTo, it.read[chat] ?: 0))) }; withContext(Dispatchers.IO) { unsaid.edit().putLong("$chat", todo.value.read[chat] ?: upTo).commit() } }; true
            }
            if (kept != true && text != null) bell.lost(chat)
            Later.ask(context)
            // It doesn't have to wait for Android if the app is connected.
            scope.launch { bringAndRead() }
        } finally { done() }
    } }

    /** On phones that Google can't wake, the app stays connected by itself, as long as it may show something and the person didn't turn it off. */
    val standby by lazy { MutableStateFlow(settings.getBoolean("standby", true)) }
    fun standby(on: Boolean) { standby.value = on; settings.edit { putBoolean("standby", on) } }
    private val allowed = MutableStateFlow(false)
    /** The person may have changed it in the phone's settings. */
    fun lookAgain() { allowed.value = bell.allowed }
    private val standing by lazy { combine(state, google.way, standby, allowed) { now, way, on, allowed -> now is State.SignedIn && session != null && way == Google.Way.Off && on && allowed }.distinctUntilChanged() }
    fun staying(on: Boolean) = conditions.update { it.copy(staying = on) }

    /** The phone was started or the app replaced, or it is time to look at the connection ([beat]). */
    fun awake(beat: Boolean, done: () -> Unit) { scope.launch { try { withTimeoutOrNull(if (beat) LOOK else SHORT) {
        lookAgain(); val account = (state.first { it != State.Starting } as? State.SignedIn)?.account ?: return@withTimeoutOrNull
        // Android forgets with a restart what it was asked to do.
        if (!beat) { Later.ask(context); if (standing.first()) Standby.start(context); return@withTimeoutOrNull }
        if (!conditions.value.staying) return@withTimeoutOrNull
        // The phone sleeps again as soon as this is over, so what came gets a moment to be shown.
        Standby.beat(context); if (conditions.value.network == null) return@withTimeoutOrNull
        account.checked(); account.link.first { it == Link.Online }; delay(2_500)
    } } finally { done() } } }

    /** One change of account at a time. It is finished also when the screen that asked for it is gone. */
    private suspend fun <T> change(work: suspend () -> T): T = scope.async { starting.join(); changing.withLock { work() } }.await()

    suspend fun sendCode(email: String): CodeSent = signIn.sendCode(email)

    suspend fun signIn(sent: CodeSent, code: String, invite: String?) = change {
        if (session != null) return@change
        val new = signIn.verify(sent, code, invite)
        // One that couldn't be read when the app started.
        if (!secrets.isEmpty) secrets.forget(toEnd = true)
        keep(new)
        removeData(but = new.user)
        enter(new)
    }

    suspend fun name(first: String, last: String) = change {
        val nameless = session?.takeIf { !it.named } ?: return@change
        signIn.name(nameless, first, last)
        val named = Session(nameless.user, nameless.token)
        keep(named)
        enter(named)
    }

    /** A session that can't be kept would be lost at the next start, and stay open on the server. */
    private fun keep(new: Session) = try { secrets.keep(new) } catch (trouble: Exception) {
        Log.w("Inline", "the session can't be kept: ${trouble.javaClass.simpleName}")
        scope.launch { try { signIn.signOut(new) } catch (_: SignInFailed) {} }
        session = null; _state.value = State.SignedOut
        throw SignInFailed("NOT_KEPT", cause = trouble)
    }

    private fun enter(new: Session) {
        session = new
        if (!new.named) { _state.value = State.Nameless; return }
        val hello = ConnectionInit(
            token = new.token, build_number = device.build, layer = LAYER, client_version = device.app, os_version = device.os, device_id = device.id, device_name = device.name,
            client_type = "android", time_zone = device.timeZone, supports_working = true,
        )
        val transport = ChoosingTransport(http, BuildConfig.SERVER, new, secrets.keys(), BuildConfig.DEBUG, { Log.i("Inline", "realtime: $it") }, SystemClock::elapsedRealtime)
        open("account-${new.user}", transport, hello, transport::prepare)
    }

    /** An account with a server of its own inside the app. Debug and demo builds only, and never instead of a real one. */
    suspend fun openDemo(server: () -> Transport) = change {
        // `bun run android speed` looks for this line: it would measure some other chat.
        if (session != null) Log.w("Inline", "the made-up account stays closed: someone is signed in")
        else if (open == null) open(null, server(), ConnectionInit(token = "demo"))
    }

    private fun open(name: String?, transport: Transport, hello: ConnectionInit, beside: suspend () -> Unit = {}) {
        val builder = if (name == null) Room.inMemoryDatabaseBuilder<InlineDatabase>(context) else Room.databaseBuilder<InlineDatabase>(context, "$name.db")
        // An error of the database can say what was in it.
        val problem = { trouble: Throwable -> Log.w("Inline", if (BuildConfig.DEBUG) "$trouble" else trouble.javaClass.simpleName); if (name != null && trouble.ruined()) anew(name); Unit }
        val store = Store(InlineDatabase.open(builder, Dispatchers.IO), Dispatchers.Default, problem)
        val connection = Connection(transport, hello, conditions, System::currentTimeMillis)
        val account = Account(store, Engine(connection, store, problem), Outbox(File(context.filesDir, if (name == null) "outbox-demo" else OUTBOX), arrived = ::arrived, copied = ::copied, moved = photos::moved), problem = problem)
        photos.account = account
        val work = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        work.launch { try { store.check() } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { problem(trouble) } }
        work.launch {
            account.run()
            if (account.link.value == Link.Refused) scope.launch { change { if (open?.account === account) { leave(toEnd = false); scope.launch { notices.show(words.value[R.string.signed_out_elsewhere]) } } } }
        }
        work.launch { beside() }
        if (name != null) {
            work.launch { val key = try { patiently { secrets.push(make = true) } } catch (_: IOException) { null }; if (key != null) google.run(account, key.second) else Log.w("Inline", "push: no key") }
            // One of both tells, never the two of them: the server's rules can be newer than this app's.
            work.launch { account.news.collect { new -> if (new is News.Gone || (google.way.value != Google.Way.On || todo.value.missed) && fresh(new)) bell.heard(new, words.value) } }
            // Read on another device, or here.
            work.launch { bell.shown.collectLatest { some -> if (some.isNotEmpty()) account.chats.collect { all -> bell.read(all.filter { it.id in some }.associate { it.id to (it.dialog.read_max_id ?: 0) }) } } }
        }
        // What couldn't be had without a connection is asked for again.
        work.launch { account.link.collect { if (it == Link.Online) photos.back.update { count -> count + 1 } } }
        open = Open(account, store, work)
        val drafts = Drafts(context.getSharedPreferences(if (name == null) DEMO_DRAFTS else "$DRAFTS-${session?.user}", Context.MODE_PRIVATE))
        scope.launch(Dispatchers.IO) { recorder.tidy(drafts.voices()); attach.tidy(drafts.files()) }
        _state.value = State.SignedIn(account, Lists(account, drafts.all, words, work), drafts, work, this)
    }

    /** Whoever opens the app in the morning sees what came in the night, and nothing rings for it. */
    private fun fresh(new: News) = new !is News.Said || System.currentTimeMillis() / 1000 - new.message.date < if (conditions.value.visible) 120 else 86_400

    private var renewed = false
    /** What the phone has of the account can't be used any more, so all of it is brought from the server again. What wasn't sent yet is lost with it. Once is enough: if that doesn't help, nothing here does. */
    private fun anew(name: String) { scope.launch { change {
        val old = open; val whose = session
        if (renewed || old == null || whose == null || name != "account-${whose.user}") return@change
        renewed = true; Log.w("Inline", "the database is ruined, and made anew")
        open = null; photos.account = null; old.work.coroutineContext.job.cancelAndJoin(); old.store.close()
        context.deleteDatabase("$name.db"); File(context.filesDir, OUTBOX).deleteRecursively(); enter(whose)
    } } }

    /** What was sent from here is kept under the names that the server gave it. */
    private suspend fun arrived(one: Arrived) = withContext(Dispatchers.IO) {
        val here = one.here
        here.photo?.let { photos.keep(it, one.file) }
        here.video?.let { video -> files.keep(video.file_unique_id ?: "video-${video.id}", videoName(video), one.file); val first = one.first; val photo = video.photo; if (first != null && photo != null) photos.keep(photo, first) }
        here.document?.let { files.keep(it.file_unique_id ?: "document-${it.id}", it.file_name, one.file) }
        here.voice?.let { files.keep(it.file_unique_id ?: "voice-${it.id}", VOICE, one.file) }
    }

    private suspend fun copied(from: Message, to: Message) = withContext(Dispatchers.IO) {
        val old = from.photos(); val new = to.photos(); if (old.size == new.size) old.zip(new).forEach { (one, other) -> photos.copied(one, other) }
        // A very large one is rather loaded again than kept twice.
        val file = from.kept() ?: return@withContext; val named = to.kept() ?: return@withContext
        files.here(file.first, file.second)?.takeIf { it.length() < 50_000_000 }?.let { files.keep(named.first, named.second, it) }; withContext(Dispatchers.Main) { sound.became(file.first, named.first) }
    }

    /** The names of the message's file among [files]. */
    private fun Message.kept(): Pair<String, String>? = media?.video?.video?.let { (it.file_unique_id ?: "video-${it.id}") to videoName(it) } ?: media?.document?.document?.let { (it.file_unique_id ?: "document-${it.id}") to it.file_name } ?: media?.voice?.voice?.let { (it.file_unique_id ?: "voice-${it.id}") to VOICE }

    /** Ends the session and removes everything of the account from the phone. */
    suspend fun signOut() = change { leave(toEnd = true) }
    /** For a screen that is gone when it is done. */
    fun leave() { scope.launch { signOut() } }

    /** How often someone signed out. */
    @Volatile private var leaves = 0
    private suspend fun leave(toEnd: Boolean) {
        val old = open; val real = session != null
        // First, so that it stays out even if the phone goes off right after.
        if (real) secrets.forget(toEnd); leaves++
        open = null; session = null; photos.account = null; handed = null; given.value = null; going.value = null; todo.value = Todo(); scope.launch(Dispatchers.Main) { sound.stop(); recorder.drop() }
        _state.value = State.SignedOut
        if (real) { bell.clear(); google.leave() }
        old?.let { it.work.coroutineContext.job.cancelAndJoin(); it.store.close() }
        // Something could still come until here.
        if (real) { bell.clear(); unsaid.edit { clear() }; removeData(); scope.launch { endSessions() } }
    }

    /** What is here of accounts. [but]: except of this person, who had one here before. */
    private fun removeData(but: Long? = null) {
        val all = context.databaseList()
        if (but == null || all.none { it == "account-$but.db" }) { unsaid.edit { clear() }; photos.clear(); files.clear(); attach.clear(); File(context.filesDir, OUTBOX).deleteRecursively(); recorder.folder.deleteRecursively() }
        // With the files SQLite and Room keep beside them.
        for (name in all) if (name.startsWith("account-") && !name.startsWith("account-$but.db")) context.getDatabasePath(name).delete()
        for (file in File(context.dataDir, "shared_prefs").list().orEmpty()) file.removeSuffix(".xml").let { if (it.startsWith(DRAFTS) && it != "$DRAFTS-$but" && it != DEMO_DRAFTS) context.deleteSharedPreferences(it) }
    }

    /** Tells the server which sessions are over. Tried again with the next network and the next start. */
    private suspend fun endSessions() = secrets.ended { try { signIn.signOut(it); true } catch (failed: SignInFailed) { !failed.passing } }

    private fun watchPhone() {
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = conditions.update { it.copy(network = network.networkHandle) }
            override fun onLost(network: Network) = conditions.update { if (it.network == network.networkHandle) it.copy(network = null) else it }
        })
        context.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            private var shown = 0
            override fun onActivityStarted(activity: Activity) { shown++; reword(); lookAgain(); scope.launch { if (standing.first()) Standby.start(context) }; conditions.update { it.copy(visible = true) } }
            // One that is only turned is back at once.
            override fun onActivityStopped(activity: Activity) { shown--; if (shown == 0 && !activity.isChangingConfigurations) { conditions.update { it.copy(visible = false) }; scope.launch { if (session != null && waits.first()) Later.ask(context) } } }
            override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    /** The phone's language or its clock is another one now. */
    fun reword() { val new = Words(context); if (new.times != words.value.times || new.locale != words.value.locale) words.value = new }

    private companion object { const val LAYER = 2; /** Beside the chats that were read. */ const val MISSED = "missed"; /** For a look at the connection, and for a new one if that was dead. */ const val LOOK = 25_000L; /** To hear what came while the phone was off. */ const val CATCH_UP = 6_000L; const val DRAFTS = "drafts"; const val DEMO_DRAFTS = "drafts-demo"; const val OUTBOX = "outbox"; /** Milliseconds without a connection. */ const val PATIENCE = 5_000L; /** For all that a push asks to bring. */ const val SOON = 25_000L; /** A receiver has about ten seconds. */ const val SHORT = 8_000L }
}
