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
import chat.inline.core.Outbox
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
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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
                    core.notices.show(core.words.value[if (trouble is ConnectionLost) R.string.no_connection else R.string.refused])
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
    val attach = Attach(context)
    val emoji = Emoji(context)
    val report = Report(context)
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
        watchPhone()
        scope.launch(Dispatchers.IO) { attach.tidy() }
        scope.launch { http }
        starting = scope.launch {
            val kept = try { patiently(read = secrets::session) } catch (_: IOException) { Log.w("Inline", "the session can't be read"); null }
            // Signing out can have been cut short.
            if (secrets.isEmpty) removeData()
            if (kept != null) enter(kept) else _state.value = State.SignedOut
        }
        scope.launch { conditions.map { it.network != null }.distinctUntilChanged().collect { if (it) endSessions() } }
    }

    /** Something that was written waits to be sent. */
    @OptIn(ExperimentalCoroutinesApi::class) private val waits = state.flatMapLatest { now -> when (now) { State.Starting -> emptyFlow(); is State.SignedIn -> now.account.waiting; else -> flowOf(false) } }
    /** Connects without anyone looking at the app, and is done when all of it is sent. */
    suspend fun sendWaiting() { conditions.update { it.copy(busy = true) }; try { waits.first { !it } } finally { conditions.update { it.copy(busy = false) } } }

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
        // What couldn't be had without a connection is asked for again.
        work.launch { account.link.collect { if (it == Link.Online) photos.back.update { count -> count + 1 } } }
        open = Open(account, store, work)
        val drafts = Drafts(context.getSharedPreferences(if (name == null) DEMO_DRAFTS else "$DRAFTS-${session?.user}", Context.MODE_PRIVATE))
        _state.value = State.SignedIn(account, Lists(account, drafts.all, words, work), drafts, work, this)
    }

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

    private suspend fun leave(toEnd: Boolean) {
        val old = open; val real = session != null
        // First, so that it stays out even if the phone goes off right after.
        if (real) secrets.forget(toEnd)
        open = null; session = null; photos.account = null; handed = null; given.value = null; scope.launch(Dispatchers.Main) { sound.stop() }
        _state.value = State.SignedOut
        old?.let { it.work.coroutineContext.job.cancelAndJoin(); it.store.close() }
        if (real) { removeData(); scope.launch { endSessions() } }
    }

    /** What is here of accounts. [but]: except of this person, who had one here before. */
    private fun removeData(but: Long? = null) {
        val all = context.databaseList()
        if (but == null || all.none { it == "account-$but.db" }) { photos.clear(); files.clear(); attach.clear(); File(context.filesDir, OUTBOX).deleteRecursively() }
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
            override fun onActivityStarted(activity: Activity) { shown++; reword(); conditions.update { it.copy(visible = true) } }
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

    private companion object { const val LAYER = 2; const val DRAFTS = "drafts"; const val DEMO_DRAFTS = "drafts-demo"; const val OUTBOX = "outbox"; /** Milliseconds without a connection. */ const val PATIENCE = 5_000L }
}
