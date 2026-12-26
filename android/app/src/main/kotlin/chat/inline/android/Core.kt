package chat.inline.android

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.util.Log
import androidx.core.content.edit
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.room3.Room
import chat.inline.core.Account
import chat.inline.core.CodeSent
import chat.inline.core.Device
import chat.inline.core.Session
import chat.inline.core.SignIn
import chat.inline.core.SignInFailed
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Listed
import chat.inline.core.data.Store
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.KotlinEngine
import chat.inline.core.engine.Link
import chat.inline.core.engine.PlainTransport
import chat.inline.core.engine.Transport
import chat.inline.protocol.ConnectionInit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import java.util.TimeZone
import java.util.UUID

class InlineApp : Application() {
    val core by lazy { Core(this) }
    override fun onCreate() { super.onCreate(); core.start() }
}

/** Everything that lives as long as the app does, put together by hand. */
class Core(private val context: Context) {
    sealed interface State {
        data object Starting : State
        data object SignedOut : State
        /** Signed in to a new account, which needs a name first. */
        data object Nameless : State
        class SignedIn(val account: Account, /** As it was last, at once. */ val chats: StateFlow<List<Listed>>) : State
    }
    private class Open(val account: Account, val store: Store, /** Everything that runs for it. */ val work: CoroutineScope)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val http = OkHttpClient()
    private val secrets by lazy { Secrets(context) }
    private val conditions = MutableStateFlow(Conditions(null, false))
    private val _state = MutableStateFlow<State>(State.Starting)
    val state: StateFlow<State> = _state.asStateFlow()

    private val device by lazy {
        val kept = context.getSharedPreferences("device", Context.MODE_PRIVATE)
        val id = kept.getString("id", null) ?: UUID.randomUUID().toString().also { kept.edit { putString("id", it) } }
        Device(id, "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}", BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, Build.VERSION.RELEASE, TimeZone.getDefault().id)
    }
    private val signIn by lazy { SignIn(http, BuildConfig.SERVER, device) }

    private val changing = Mutex()
    private var open: Open? = null
    private var session: Session? = null
    private lateinit var starting: Job

    fun start() {
        watchPhone()
        starting = scope.launch {
            val kept = secrets.session()
            // Signing out can have been cut short.
            if (secrets.isEmpty) removeDatabases()
            if (kept != null) enter(kept) else _state.value = State.SignedOut
        }
        scope.launch { conditions.map { it.network != null }.distinctUntilChanged().collect { if (it) endSessions() } }
    }

    /** One change of account at a time. It is finished also when the screen that asked for it is gone. */
    private suspend fun <T> change(work: suspend () -> T): T = scope.async { starting.join(); changing.withLock { work() } }.await()

    suspend fun sendCode(email: String): CodeSent = signIn.sendCode(email)

    suspend fun signIn(sent: CodeSent, code: String, invite: String?) = change {
        if (session != null) return@change
        val new = signIn.verify(sent, code, invite)
        keep(new)
        removeDatabases(but = new.user)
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
            client_type = "android", time_zone = device.timeZone,
        )
        open("account-${new.user}", PlainTransport(http, BuildConfig.SERVER.replaceFirst("http", "ws") + "/realtime"), hello)
    }

    /** An account with a server of its own inside the app. Debug and demo builds only, and never instead of a real one. */
    suspend fun openDemo(server: () -> Transport) = change {
        // `bun run android compare` looks for this line: it would measure some other chat.
        if (session != null) Log.w("Inline", "the made-up account stays closed: someone is signed in")
        else if (open == null) open(null, server(), ConnectionInit(token = "demo"))
    }

    private fun open(name: String?, transport: Transport, hello: ConnectionInit) {
        val builder = if (name == null) Room.inMemoryDatabaseBuilder<InlineDatabase>(context) else Room.databaseBuilder<InlineDatabase>(context, "$name.db")
        val store = Store(InlineDatabase.open(builder, Dispatchers.IO), Dispatchers.Default)
        val connection = Connection(transport, hello, conditions, System::currentTimeMillis)
        val problem = { trouble: Throwable -> Log.w("Inline", "${trouble.javaClass.simpleName}: ${trouble.message}"); Unit }
        val account = Account(store, KotlinEngine(connection, store, problem), problem = problem)
        val work = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        work.launch {
            account.run()
            if (account.link.value == Link.Refused) scope.launch { change { if (open?.account === account) leave(toEnd = false) } }
        }
        open = Open(account, store, work)
        _state.value = State.SignedIn(account, account.chats.stateIn(work, SharingStarted.WhileSubscribed(), emptyList()))
    }

    /** Ends the session and removes everything of the account from the phone. */
    suspend fun signOut() = change { leave(toEnd = true) }

    private suspend fun leave(toEnd: Boolean) {
        val old = open; val real = session != null
        // First, so that it stays out even if the phone goes off right after.
        if (real) secrets.forget(toEnd)
        open = null; session = null
        _state.value = State.SignedOut
        old?.let { it.work.coroutineContext.job.cancelAndJoin(); it.store.close() }
        if (real) { removeDatabases(); scope.launch { endSessions() } }
    }

    private fun removeDatabases(but: Long? = null) {
        // With the files SQLite and Room keep beside them.
        for (name in context.databaseList()) if (name.startsWith("account-") && !name.startsWith("account-$but.db")) context.getDatabasePath(name).delete()
    }

    /** Tells the server which sessions are over. Tried again with the next network and the next start. */
    private suspend fun endSessions() = secrets.ended { try { signIn.signOut(it); true } catch (failed: SignInFailed) { !failed.passing } }

    private fun watchPhone() {
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = conditions.update { it.copy(network = network.networkHandle) }
            override fun onLost(network: Network) = conditions.update { if (it.network == network.networkHandle) it.copy(network = null) else it }
        })
        ProcessLifecycleOwner.get().lifecycle.addObserver(LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_START) conditions.update { it.copy(visible = true) }
            if (event == Lifecycle.Event.ON_STOP) conditions.update { it.copy(visible = false) }
        })
    }

    private companion object { const val LAYER = 2 }
}
