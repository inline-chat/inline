package chat.inline.core

import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** What the server keeps about this phone. Versions are up to four numbers with dots between. */
class Device(val id: String, val name: String, val app: String, val build: Int, val os: String, val timeZone: String)

/** The key to an account. Never log it. [named]: false for a new account, which needs a name before anything else. */
class Session(val user: Long, val token: String, val named: Boolean = true) { override fun toString() = "Session($user)" }

/** The code is on its way. [needsInvite]: this address has no account yet, and making one takes an invite code. */
class CodeSent(val email: String, val challenge: String?, val needsInvite: Boolean)

/** [why] is the server's own name for it, or null when we didn't reach the server. [passing]: the same call can work later. */
class SignInFailed(val why: String?, val passing: Boolean = false, val retryAfterSeconds: Int? = null, cause: Throwable? = null) : Exception(why ?: "no connection", cause)

/** The sign-in calls. Codes and tokens travel in bodies and headers only, and no error carries them. */
class SignIn(http: OkHttpClient, private val server: String, private val device: Device) {
    private val http = http.newBuilder().callTimeout(30, TimeUnit.SECONDS).build()

    suspend fun sendCode(email: String): CodeSent {
        val result = post("sendEmailCode", mapOf("email" to email))
        return CodeSent(email, result["challengeToken"]?.jsonPrimitive?.contentOrNull, result["needsInviteCode"]?.jsonPrimitive?.booleanOrNull == true)
    }

    suspend fun verify(sent: CodeSent, code: String, invite: String? = null): Session {
        val result = post("verifyEmailCode", mapOf("email" to sent.email, "code" to code, "challengeToken" to sent.challenge, "inviteCode" to invite, "timezone" to device.timeZone))
        val user = result["userId"]?.jsonPrimitive?.longOrNull; val token = result["token"]?.jsonPrimitive?.contentOrNull
        if (user == null || token == null) throw SignInFailed("BAD_ANSWER")
        val person = result["user"] as? JsonObject
        val named = (person?.get("firstName") as? JsonPrimitive)?.contentOrNull?.isNotBlank() == true && (person["pendingSetup"] as? JsonPrimitive)?.booleanOrNull != true
        return Session(user, token, named)
    }

    /** Finishes a new account. */
    suspend fun name(session: Session, first: String, last: String) { post("updateProfile", mapOf("firstName" to first, "lastName" to last), session.token) }

    /** Ends the session on the server. */
    suspend fun signOut(session: Session) { post("logout", emptyMap(), session.token) }

    private suspend fun post(method: String, fields: Map<String, String?>, token: String? = null): JsonObject {
        val about = mapOf("deviceId" to device.id, "deviceName" to device.name, "clientType" to "android", "clientVersion" to device.app, "osVersion" to device.os)
        val body = JsonObject((about + fields).filterValues { it != null }.mapValues { JsonPrimitive(it.value) }).toString()
        val request = Request.Builder().url("$server/v1/$method").post(body.toRequestBody("application/json".toMediaType()))
        token?.let { request.header("Authorization", "Bearer $it") }
        val answer = try { http.newCall(request.build()).answer() } catch (e: IOException) { throw SignInFailed(null, passing = true, cause = e) }
        val json = try { Json.parseToJsonElement(answer.body) as? JsonObject } catch (_: IllegalArgumentException) { null } ?: JsonObject(emptyMap())
        if (answer.status in 200..299 && (json["ok"] as? JsonPrimitive)?.booleanOrNull == true) return json["result"] as? JsonObject ?: JsonObject(emptyMap())
        val tooOften = answer.status == 420 || answer.status == 429
        throw SignInFailed(if (tooOften) "FLOOD" else (json["error"] as? JsonPrimitive)?.contentOrNull ?: "HTTP_${answer.status}", tooOften || answer.status >= 500, answer.retryAfter)
    }
}

private class Answer(val status: Int, val body: String, val retryAfter: Int?)

/** Reads all of it on OkHttp's own thread. */
private suspend fun Call.answer(): Answer = suspendCancellableCoroutine { waiting ->
    waiting.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
        override fun onResponse(call: Call, response: Response) {
            val answer = try { response.use { Answer(it.code, it.body.string(), it.header("retry-after")?.toIntOrNull()) } } catch (e: IOException) { return waiting.resumeWithException(e) }
            waiting.resume(answer)
        }
    })
}
