package chat.inline.core.engine.secure

import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.util.Base64

private fun key(modulus: String, exponent: String, fingerprint: String): ServerKey {
    val key = try { ServerKey(Base64.getUrlDecoder().decode(modulus), Base64.getUrlDecoder().decode(exponent)) } catch (_: IllegalArgumentException) { throw Broken("no key") }
    need(key.modulus.size == 256 && key.modulus[0] < 0 && key.exponent.size in 1..8 && key.fingerprint.toString() == fingerprint, "not the key it says it is")
    return key
}

/** Those of api.inline.chat, as in `packages/protocol/trust-roots/inline-protocol-production.json`. A new one has to be in the app before the server uses it. */
internal val PINNED by lazy {
    listOf(
        key(
            "y4mCEOAFrQU02g6WBGLvsy6hBh9jOfV6Hg6lvKvnRKj2vybdLTISXilcYbN2ItUfXhFf7Tk660OLhD7lBv2Pme9YVmWswHJ9j7PyyIa6klTiBLSADPPCuknvID1X7bX-Ut5IwmJDciSITHy0Qxf5yGnhRWPWOgxWDt4EdwHiOd9uHwCxLn9k8LfIXN2DOT8aPH306IB0IWMsTlnXBZ7om8nZniJG0NWG1u-BJDEk4Hz8eko1cF4wc-naVY4qcDh9zD9iXrbMJ5b8aw2JG11dvJGEBmWqjPcPJy1VqFNAZOxGUf-LXWRTnNuwECRpgvqm5oO_CFfwXUvM5W1Tw7lIVQ",
            "AQAB", "-8339382514522710386",
        ),
        key(
            "mHcArJ0brV69p-pgk5aHpEGWMw1sp-fB7CIxqNTQU9_cTBTUzsBykiEEkZfSj1bCYuTkyhPmlsrf4yA9vP8I5rQqf7UGD1Za_W2qbbv3Wv4C3w4yV-bNJUlxG4qokDHszKgDcNumLJq8uIItXnzeg64UzKW2Bm9KikLtJTB-tq18rrNZ43xS5sZK9HHjvO3i--PdpqB0JVSD4VmjIbXHgq7v9czsYbuqlDn4mCj0rCKylQPxCKVrxbtcuP_brwW-foIkjjX8T7Q5Mi_0Zqx-VZZY7AkT8L7LJH5Lgje_IxYQp2zcLjCQf_ZNioCR0xCPMySvJnBTmVwa65wH0alkPQ",
            "AQAB", "-3957383261870667958",
        ),
    )
}

/**
 * Whom to trust as [server]. One on this computer has keys of its own and says which. Only a [debug] build believes that, and
 * only without TLS and only from this computer, so nobody can talk a released app into trusting someone else.
 */
internal suspend fun serverKeys(http: OkHttpClient, server: String, debug: Boolean): List<ServerKey> {
    val url = server.toHttpUrl()
    if (!debug || url.isHttps || url.host !in setOf("localhost", "127.0.0.1", "::1")) return PINNED
    val said = CompletableDeferred<String>()
    val call = http.newBuilder().followRedirects(false).build().newCall(Request.Builder().url(url.newBuilder("/.well-known/inline-protocol")!!.build()).header("Cache-Control", "no-cache").build())
    call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { said.completeExceptionally(e) }
        override fun onResponse(call: Call, response: Response) {
            try { response.use { need(it.isSuccessful, "a server without V3"); said.complete(it.body.string()) } } catch (e: IOException) { said.completeExceptionally(e) }
        }
    })
    return try { readServerKeys(said.await()) } finally { call.cancel() }
}

internal fun readServerKeys(text: String): List<ServerKey> {
    val said = try { Json.parseToJsonElement(text) as? JsonObject } catch (_: IllegalArgumentException) { null } ?: throw Broken("no list of keys")
    fun JsonObject.text(name: String) = (this[name] as? JsonPrimitive)?.contentOrNull
    need(said.text("protocol") == "Inline Protocol" && said.text("protocolVersion") == "1" && said.text("applicationContract") == "Realtime V3" && said.text("applicationContractVersion") == "3", "another protocol")
    need(said.text("status") == "ready" && said.text("websocketPath") == "/realtime/v3", "a server without V3")
    val keys = (said["rsaPublicKeyRing"] as? JsonArray).orEmpty().map { it as? JsonObject ?: throw Broken("no key") }
    return keys.map { key(it.text("modulus").orEmpty(), it.text("exponent").orEmpty(), it.text("fingerprint").orEmpty()) }.also { need(it.isNotEmpty(), "no key") }
}
