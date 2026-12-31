package chat.inline.android

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.SystemClock
import android.util.Log

/**
 * Keeps the app connected while nobody looks at it, on phones that Google can't wake. Android wants to show that it runs, and
 * lets it sleep with the phone unless the person makes an exception for it.
 */
class Standby : Service() {
    private val core get() = (application as InlineApp).core
    override fun onBind(intent: Intent) = null

    override fun onStartCommand(intent: Intent?, flags: Int, id: Int): Int {
        try { if (Build.VERSION.SDK_INT >= 34) startForeground(ID, core.bell.standing(), ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING) else startForeground(ID, core.bell.standing()) }
        // Android doesn't let it begin from the background every time. It does once the app is opened.
        catch (trouble: RuntimeException) { Log.w("Inline", "standby: ${trouble.javaClass.simpleName}"); stopSelf(); return START_NOT_STICKY }
        core.staying(true); beat(this); return START_STICKY
    }
    override fun onDestroy() { core.staying(false); getSystemService(AlarmManager::class.java).cancel(beating(this)); super.onDestroy() }

    companion object {
        const val ID = 9
        fun start(context: Context) { try { context.startForegroundService(Intent(context, Standby::class.java)) } catch (trouble: IllegalStateException) { Log.w("Inline", "standby: ${trouble.javaClass.simpleName}") } }
        fun stop(context: Context) { context.stopService(Intent(context, Standby::class.java)) }
        /** A connection that ended while the phone slept isn't noticed by itself. */
        fun beat(context: Context) = context.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + OFTEN, beating(context))
        private fun beating(context: Context) = PendingIntent.getBroadcast(context, 0, Intent(context, Wakes::class.java).setAction(Wakes.BEAT), PendingIntent.FLAG_IMMUTABLE)
        private const val OFTEN = 14 * 60_000L
    }
}

/** The phone was started, the app is a new one, or it is time to look whether the connection is still there. */
class Wakes : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val beat = intent.action == BEAT; if (!beat && intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val end = goAsync(); (context.applicationContext as InlineApp).core.awake(beat) { end.finish() }
    }
    companion object { const val BEAT = "chat.inline.BEAT" }
}
