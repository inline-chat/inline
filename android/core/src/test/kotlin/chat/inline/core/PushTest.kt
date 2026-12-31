package chat.inline.core

import chat.inline.core.engine.secure.Curve
import java.math.BigInteger
import java.security.KeyFactory
import java.security.interfaces.XECPublicKey
import java.security.spec.NamedParameterSpec
import java.security.spec.XECPrivateKeySpec
import java.security.spec.XECPublicKeySpec
import javax.crypto.KeyAgreement
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What comes encrypted by way of Google. The sealed ones here were made by the server's own code. */
class PushTest {
    private fun bytes(hex: String) = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

    @Test fun `the numbers of RFC 7748`() {
        assertEquals("c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552", Curve.times(bytes("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4"), bytes("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c")).hex())
        assertEquals("95cbde9476e8907d7aade45cb4b873f88b595a68799fa152e6f8f7647aac7957", Curve.times(bytes("4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d"), bytes("e5210f12786811d3f4b7959d0538ae2c31dbe7106fc03c3efc4cd549c715a493")).hex())
        var k = bytes("09" + "00".repeat(31)); var u = k
        for (i in 1..1_000) { val next = Curve.times(k, u); u = k; k = next; if (i == 1) assertEquals("422c8e7a6227d7bca1350b3e2bb7279f7897b87bb6854b783c60e80311ae3079", k.hex()) }
        assertEquals("684cf59ba83309552800ef566f2f4d3c1c3887c49360e3875f2eb94d99532c51", k.hex())
    }

    @Test fun `the same as Java's own`() {
        val dice = Random(7); val keys = KeyFactory.getInstance("X25519"); val curve = NamedParameterSpec.X25519
        repeat(300) { round ->
            // Also numbers that are above the prime, or all but the first bits of it.
            val secret = dice.nextBytes(32); val theirs = if (round % 10 == 0) ByteArray(32) { -1 }.also { it[0] = dice.nextInt().toByte() } else dice.nextBytes(32)
            val number = BigInteger(1, theirs.copyOf().also { it[31] = (it[31].toInt() and 127).toByte() }.reversedArray())
            val expected = try { KeyAgreement.getInstance("X25519").run { init(keys.generatePrivate(XECPrivateKeySpec(curve, secret))); doPhase(keys.generatePublic(XECPublicKeySpec(curve, number)), true); generateSecret() } } catch (_: java.security.InvalidKeyException) { null }
            assertContentEquals(expected, Curve.shared(secret, theirs), "round $round")
        }
        assertIs<XECPublicKey>(keys.generatePublic(XECPublicKeySpec(curve, BigInteger(1, Curve.public(dice.nextBytes(32)).reversedArray()))))
        assertNull(Curve.shared(dice.nextBytes(32), ByteArray(32)), "the same for everyone")
    }

    private val key = PushKey.from(bytes("77076d0a7318a57d3c16c17251b26645deadbeef2a99fbd6f1c1a2b3c4d5e6f7"))!!

    @Test fun `opens what the server sealed`() {
        assertEquals("0dc6f00252702c6c07895aabee3d8e603a743b050fdc0d2154ee78d9af7fef02", key.public.hex()); assertEquals("x25519:cfe06f14b99cfdc3", key.name)
        val said = assertIs<Push.Said>(key.open(SAID))
        assertEquals(listOf(10L, 123456789012, 2L), listOf(said.chat, said.message, said.from)); assertEquals("Bob Çelik", said.name); assertEquals("Launch 🚀", said.title); assertEquals("🚀", said.emoji)
        assertEquals("Are you there? Tüm ekip “hazır”", said.text); assertEquals("https://example.com/a?b=c", said.face); assertTrue(said.silent); assertFalse(said.urgent)
        assertEquals(7L, assertIs<Push.Read>(said.before[0]).upTo); assertEquals(listOf(5L, 6L), assertIs<Push.Deleted>(said.before[1]).messages)
        // Between two people the name isn't put before the words, so what looks like it is theirs.
        val direct = assertIs<Push.Said>(key.open(DIRECT)); assertNull(direct.title); assertEquals("Bob: is a name", direct.text); assertTrue(direct.urgent); assertNull(direct.face)
        assertIs<Push.Told>(key.open(TOLD)).let { assertEquals("Ada", it.title); assertEquals("waits for you", it.text); assertEquals(10L, it.chat) }
        assertIs<Push.Read>(key.open(READ)).let { assertEquals(10L, it.chat); assertEquals(44L, it.upTo) }
        assertIs<Push.Deleted>(key.open(DELETED)).let { assertEquals(listOf(3L, 4L), it.messages) }
    }

    @Test fun `nothing else opens`() {
        assertNull(PushKey.new().open(SAID)); assertNull(PushKey.new().open(SAID.replace(key.name, PushKey.new().name)))
        for (bad in listOf("", "{}", "null", "[]", "{\"version\":1}", SAID.replace("\"version\":1", "\"version\":2"), SAID.replace("AES256", "AES128"), SAID.replace("\"tag\":\"", "\"tag\":\"A"), SAID.replace("\"iv\":\"", "\"iv\":\"%"))) assertNull(key.open(bad), bad.take(60))
        // One sign of it changed, wherever that is.
        val at = SAID.indexOf("ciphertext") + 40; assertNull(key.open(SAID.replaceRange(at, at + 1, if (SAID[at] == 'x') "y" else "x")))
        assertFalse(key.bytes().hex() in key.toString()); assertNull(PushKey.from(ByteArray(31)))
    }

    private companion object {
        const val SAID = """{"version":1,"algorithm":"X25519_HKDF_SHA256_AES256_GCM","keyId":"x25519:cfe06f14b99cfdc3","ephemeralPublicKey":"U-y6aB0bxVrWartfSFxlU82kfk4ObVx481T17ZuCfyE","salt":"hk376l8qp6RTcWdjSozHUw","iv":"BNCq8ijyhctfoG7X","ciphertext":"hk0b7keLAdjVLKX6xVBVeLi4VYk9cMeNAnJ4hDzq_KRSiV5z6R4364NX-o_ePhL1m5U60UhVAISqIDarUxw9ORginT7MSrBTmBjUXYOKgDMBohAZcQJJbu2siNdW-aA3djn_Y9wSQc4r4kSqr2lNDBWxPYQu2_idtHmpl6ggY0q5Qfvgp8y6YPLn3GOcVfpVrKLf6qv0Ojlnjbw4o7NANjaMuNyQQGW7Mxwzc-UKmkjTzsBJh-PsGe8wxvdCq1WLceLBHFPyBWQvE1AKjOmZhtqbpkURkY_GndIW5hUnUY7QZjlfcOrsVKjqPbHGO6snHI_tXlXLFRNyE4Xrw6L2wOPHqeHY2jOQrBKn5ZVKViVy9UTYz75CyNZpUwv982CKvH9vMOB0YIlDC3RjR_FVDq3nBfx1HVxz76iMT8NSptle5Lg7NhhZqMj-nfueoU4Y60rL5T1Qo2UyFCsH1h2cuSlnmdlVQuD4wC9dt_UjAxn6SWKMxSRBqkCIkV26iaG3r86Jwniy9iWOse2vS8oF48iiXjl0MWicaVw0AU3RcMJxwEuy","tag":"x61UzaDlC46tzmhSPqFB2Q"}"""
        const val DIRECT = """{"version":1,"algorithm":"X25519_HKDF_SHA256_AES256_GCM","keyId":"x25519:cfe06f14b99cfdc3","ephemeralPublicKey":"WLSmFiVTOqertNU3XsXawsO3dLmgWEBPU-3BCYwveXU","salt":"5O1G27E6wTYt0Bnh5BLcXg","iv":"NMkF3RoVKZIx6q7V","ciphertext":"cx_7E_fFBGaQ7J_-UYapS4fGCAH77QwcP2HbkxP-DsdGr2yy6fEnq_gT10mnVt_mq2nCNpqy6-lpAz7THoPnHG3JRfRaeNLTcUWlImooBF8PAYPjB8X1lzZxhZau8DDC3W1FrBEmB3OAewcwZJnEj-50qvggxacJSGeE9pNimeeOOIfF38oQ2B2FCb1tDcb3T-mHVL-CUaTQXEHq9QbEp5lTVItT7uE","tag":"WlQIxW6dfET9rnSVJk8_7w"}"""
        const val TOLD = """{"version":1,"algorithm":"X25519_HKDF_SHA256_AES256_GCM","keyId":"x25519:cfe06f14b99cfdc3","ephemeralPublicKey":"6Usix-yMg69Wccx9nqOOHCyySjOYY-U7k2XVSWUeFBo","salt":"1DnEPkZWs_VOCIYlAFW3iw","iv":"Kz6_RLcGgkJaOUBF","ciphertext":"r_o9AVrQIGcTVNRh3yqF5qgayLaa5p0KnMZ7yr63j3Ng6x8xi8us8GK45hv5p6dsqhH8Be8PpmxYLDFGWAfAgOGES4eWwYw4amHUeHu6A0zZKR2XdnpM1IT6","tag":"O2KPiKdk2xw_4RsQdETtng"}"""
        const val READ = """{"version":1,"algorithm":"X25519_HKDF_SHA256_AES256_GCM","keyId":"x25519:cfe06f14b99cfdc3","ephemeralPublicKey":"4RaBShVQXa5V4oC9SU2eboBpp9OAqlDADCyR6j2v0Dc","salt":"ktU9ZNABWenWmWc0VAXyyA","iv":"fWBr909QjVG5VlAR","ciphertext":"Bn0suRieuKRuNl3OfAdP5jdcFBK7gRKD7NnOCIHMr_jKzFPqpKn-rS2ge87VJiG9wOnMwhV46Iy-tVKgsdFEcohOBjjbxQ","tag":"QTkwn2E3lL_9A9cd9l0G3g"}"""
        const val DELETED = """{"version":1,"algorithm":"X25519_HKDF_SHA256_AES256_GCM","keyId":"x25519:cfe06f14b99cfdc3","ephemeralPublicKey":"hR0BTYhwaxjBLcHuOpdpqJs1m-386DAXVcCxYavA33Y","salt":"ggV9SJ-JZZByWMPCQEyPIg","iv":"rlrNKy6qmtEqrFHE","ciphertext":"duAQ8ZOz4KcT0Jl73ST7_zcdKBHqV2p3QkKF9Z9gmdCMkOFd4YKv8ckX4gn3AejY7S5zJcpqvwdTMx0oYTjA8jAchv8j6Q","tag":"g_XOrjisEMhRetk9RTpbNA"}"""
    }
}
