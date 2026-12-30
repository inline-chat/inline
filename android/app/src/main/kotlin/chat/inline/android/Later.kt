package chat.inline.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.launch

/**
 * What was written without a network goes out when there is one again, also when nobody opens the app. Android stops an app
 * soon after it is left, and starts it again with this. It asks for no permission.
 */
class Later : JobService() {
    private val scope = MainScope()

    override fun onStartJob(about: JobParameters): Boolean {
        scope.launch { (application as InlineApp).core.sendWaiting(); jobFinished(about, false) }
        return true
    }
    /** It took too long, or the network is gone again. True: Android tries it once more. */
    override fun onStopJob(about: JobParameters): Boolean { scope.coroutineContext.cancelChildren(); return true }
    override fun onDestroy() { scope.cancel(); super.onDestroy() }

    companion object {
        fun ask(context: Context) {
            val jobs = context.getSystemService(JobScheduler::class.java)
            fun job(soon: Boolean) = JobInfo.Builder(1, ComponentName(context, Later::class.java)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).apply { if (soon && Build.VERSION.SDK_INT >= 31) setExpedited(true) }.build()
            // Android lets an app hurry only so often in a day.
            if (jobs.schedule(job(soon = true)) != JobScheduler.RESULT_SUCCESS) jobs.schedule(job(soon = false))
        }
    }
}
