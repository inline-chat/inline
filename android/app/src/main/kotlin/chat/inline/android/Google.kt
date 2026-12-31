package chat.inline.android

import android.annotation.SuppressLint
import android.app.Application
import android.content.Context
import android.util.Log
import chat.inline.core.Account
import chat.inline.core.PushKey
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.Link
import chat.inline.core.engine.Refusal
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * Google's push service, which wakes the app when something comes. It is told only that something did: the server encrypts what
 * it is for this phone. Without a project in this build, or on a phone without Google, it does nothing and [Standby] takes over.
 */
class Google(private val context: Application) {
    enum class Way {
        /** This phone can't be woken by it, or the server doesn't do so. */
        Off,
        /** The server hasn't said yes yet. */
        Asking,
        /** What comes is told by it, and by nothing else. */
        On,
    }
    private val kept by lazy { context.getSharedPreferences("push", Context.MODE_PRIVATE) }
    private val project = BuildConfig.PUSH.split(' ').filter { it.isNotEmpty() }
    /** The build knows a project, and the phone has what it needs. */
    private val there by lazy { project.size == 4 && GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS }
    private val installation = MutableStateFlow<String?>(null)
    private val _way = MutableStateFlow(Way.Off)
    val way: StateFlow<Way> = _way.asStateFlow()

    /** Before anything can come from there. */
    fun start() {
        if (project.size != 4) return
        FirebaseApp.initializeApp(context, FirebaseOptions.Builder().setProjectId(project[0]).setApplicationId(project[1]).setApiKey(project[2]).setGcmSenderId(project[3]).build())
        installation.value = kept.getString("installation", null); _way.value = if (kept.contains("told")) Way.On else if (kept.getBoolean("refused", false)) Way.Off else Way.Asking
    }

    fun registered(id: String) { kept.edit { putString("installation", id) }; installation.value = id }
    fun unregistered() { kept.edit { remove("installation"); remove("told") }; installation.value = null; if (_way.value == Way.On) _way.value = Way.Asking }

    /** Keeps the server up to date about how it can wake the phone, for as long as someone is signed in. */
    suspend fun run(account: Account, key: PushKey): Unit = coroutineScope {
        if (!there) { _way.value = Way.Off; return@coroutineScope }
        // Google may have given the phone another number since. It tells the service below.
        try { FirebaseMessaging.getInstance().register() } catch (trouble: RuntimeException) { Log.w("Inline", "push: ${trouble.javaClass.simpleName}") }
        // Some phones have Google's app and it doesn't answer.
        launch { account.link.first { it == Link.Online }; delay(PATIENCE); if (installation.value == null) { kept.edit { putBoolean("refused", true) }; _way.value = Way.Off } }
        installation.filterNotNull().collectLatest { now ->
            val told = "$now ${key.name}"
            // Now and then also without a reason: the server forgets a phone that Google called gone, and nobody tells the phone.
            while (kept.getString("told", null) != told || System.currentTimeMillis() - kept.getLong("when", 0) !in 0..DAY) {
                account.link.first { it == Link.Online }
                try { account.register(now, key); kept.edit { putString("told", told); putLong("when", System.currentTimeMillis()); remove("refused") } } catch (no: CallFailed) {
                    // It can't, or it doesn't know how yet. The next start of the app asks again.
                    if (no is Refusal && !no.passing) { Log.i("Inline", "push: the server says no"); kept.edit { remove("told"); putBoolean("refused", true) }; _way.value = Way.Off; return@collectLatest }
                    delay(30_000)
                }
            }
            _way.value = Way.On
        }
    }

    /** Something came that can't be opened. The server may have an old key, so it is told once more, but not again and again. */
    fun doubt() { val now = System.currentTimeMillis(); if (now - kept.getLong("doubted", 0) > DAY) { kept.edit { putLong("doubted", now); remove("told") }; if (_way.value == Way.On) _way.value = Way.Asking; installation.value.let { installation.value = null; installation.value = it } } }

    /** The account leaves, and nothing may come for it any more. The server stops by itself when the session ends. */
    fun leave() { if (project.size != 4 || kept.all.isEmpty()) return; kept.edit { clear() }; installation.value = null; _way.value = Way.Asking; try { FirebaseMessaging.getInstance().unregister() } catch (trouble: RuntimeException) { Log.w("Inline", "push: ${trouble.javaClass.simpleName}") } }

    private companion object { const val DAY = 24 * 3_600_000L; const val PATIENCE = 60_000L }
}

/** Google starts this when something comes, also when the app isn't running. The phone's number there is its installation, and not the older token. */
@SuppressLint("MissingFirebaseInstanceTokenRefresh")
class FromGoogle : FirebaseMessagingService() {
    private val core get() = (application as InlineApp).core
    override fun onRegistered(id: String) = core.google.registered(id)
    override fun onUnregistered(id: String) = core.google.unregistered()
    override fun onMessageReceived(it: RemoteMessage) = core.woken(it.data, it.sentTime)
    /** So much came while the phone was off that Google didn't keep it. */
    override fun onDeletedMessages() = core.woken(null, 0)
}
