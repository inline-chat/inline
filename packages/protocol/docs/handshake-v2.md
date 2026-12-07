# Inline Protocol handshake v2 (suite 1)

The wire-level specification of the post-quantum handshake. Section 16 says what is implemented.

The post-quantum work has three steps. Step 1 is this handshake. Step 2 is a new record layer and a device key. Step 3 is refusing the old handshake.

## 1. Scope

Step 1 replaces the six-message RSA and Diffie-Hellman exchange (`packages/protocol/src/secure/handshakeState.ts`) with a three-message exchange. Everything above it stays as it is today:

| Layer | Step 1 |
|---|---|
| WebSocket `/realtime/v3`, obfuscated abridged carrier | unchanged |
| Unencrypted record framing for handshake messages (`encodeUnencryptedRecord`) | unchanged, carries the new messages |
| Handshake | **new: v2, suite 1** |
| Output: 256-byte `auth_key`, 8-byte key ID, server salt, permanent or 24-hour temporary | same shape, derived differently |
| Encrypted records (AES-256-IGE, `msg_key`), service messages, salts | unchanged |
| Temporary keys, `auth.bindTempAuthKey`, login, RPCs | unchanged, plus one rule (section 9.4) |
| Moving an existing device to a v2 key | **new: one RPC** (section 10) |

v2 runs over the WebSocket carrier only: the server keeps handshake state between ServerHello and ClientFinished on one connection. v1 keeps working next to v2 until Step 3. Records, the device key chain and retiring temporary keys are Step 2 and are not specified here, except that the fields and key-schedule stage the device key needs are reserved (section 11).

Naming: the public docs call today's transport "Inline Protocol v1". This document calls the two handshakes v1 and v2. The record layer is still v1 after Step 1.

## 2. Notation and primitives

- `‖` is concatenation. `0^n` is n zero bytes. Integers in messages are little-endian, as in the rest of the protocol. Lengths inside the key schedule are big-endian where stated.
- `H(x)` = SHA-384 (FIPS 180-4). `L` = 48.
- `HMAC(k, m)` = HMAC-SHA-384 (RFC 2104).
- `Extract(salt, ikm)` = HKDF-Extract = `HMAC(salt, ikm)` (RFC 5869).
- `Expand(prk, info, n)` = HKDF-Expand with SHA-384 (RFC 5869).
- `ExpandLabel(secret, label, context, n)` = `Expand(secret, info, n)` with
  `info = uint16_be(n) ‖ uint8(len(full)) ‖ full ‖ uint8(len(context)) ‖ context`, `full = "inline v2 " ‖ label` in ASCII. This is the TLS 1.3 `HkdfLabel` layout (RFC 8446, section 7.1) with a different prefix.
- `lp(x)` = `uint32_le(len(x)) ‖ x`.
- `KEM` = MLKEM1024-P384 (section 3). `KEM.Encaps(ek) → (ss, ct)`, `KEM.Decaps(dk, ct) → ss`.
- TL types as in `tl.ts`: `int` 4 bytes, `long` 8 bytes, `int256` 32 raw bytes, `int384` 48 raw bytes, `bytes` with the TL length header and zero padding to 4 bytes.
- Comparisons of MACs are constant-time.

No RSA, no finite-field Diffie-Hellman, no SHA-1 and no AES appear in the v2 handshake. SHA-1 remains only where the unchanged record layer uses it (the key ID and the binding proof).

## 3. The KEM: MLKEM1024-P384

Normative reference: `draft-irtf-cfrg-concrete-hybrid-kems-04` section 4.3, which instantiates the CG framework of `draft-irtf-cfrg-hybrid-kems-12`. The suite is pinned to this revision. If a later revision changes any byte, that is a new suite number, not an edit of suite 1.

Components: ML-KEM-1024 (FIPS 203), ECDH over P-384, SHA3-256 as the combiner, SHAKE256 for seed expansion.

| Value | Bytes | Layout |
|---|---|---|
| Encapsulation key `ek` | 1665 | ML-KEM-1024 key (1568) ‖ P-384 point (97, SEC1 uncompressed `04 ‖ X ‖ Y`) |
| Ciphertext `ct` | 1665 | ML-KEM-1024 ciphertext (1568) ‖ ephemeral P-384 point (97) |
| Shared secret `ss` | 32 | `SHA3-256(ss_PQ(32) ‖ ss_T(48) ‖ ct_T(97) ‖ ek_T(97) ‖ "MLKEM1024-P384")` |
| Seed (stored form of a key pair) | 32 | `SHAKE256(seed, 112)` → ML-KEM `d ‖ z` (64) ‖ P-384 scalar (48, big-endian) |

`ss_T` is the X coordinate of the ECDH result. The P-384 scalar must be in `[1, n-1]`; a seed whose scalar is not is discarded and regenerated (probability about 2^-194).

Rules on top of the draft:

1. **Checks before use.** The encapsulating side checks the length (exactly 1665), runs the ML-KEM encapsulation-key check of FIPS 203 section 7.2 (the modulus check), and validates the P-384 point (prefix `04`, coordinates below `p`, on the curve). The decapsulating side validates the P-384 point in the ciphertext the same way. A failed check aborts the handshake. These checks are not optional for the server's pinned key: its P-384 scalar is reused across handshakes, so an unvalidated point would allow an invalid-curve attack.
2. **ML-KEM decapsulation never reports failure** (implicit rejection, FIPS 203). A wrong ciphertext gives a different secret and the handshake fails at Finished.
3. **One-time keys are used once.** A client generates a new one-time key pair for every ClientHello and erases the private half as soon as it has processed the ServerHello or abandoned the attempt.
4. **One-time key pairs may be generated as two independent component keys** (an ML-KEM-1024 key pair and a P-384 key pair from the platform generator) and concatenated. Only the server's pinned key must come from a 32-byte seed. Reason: CryptoKit has no SHAKE256, and the two ways of generating are indistinguishable on the wire.
5. A key pair made for this KEM is never used with ML-KEM or ECDH alone.

The combiner does not hash the ML-KEM key or ciphertext. That is the draft's design, and the draft says protocols should still bind them. Section 5 does: every key and ciphertext byte is in the transcript.

The TypeScript implementation reproduces all ten test vectors of the draft's Appendix B.3 (key generation from the seed, both component private keys, and decapsulation of the vector ciphertext to the vector shared secret).

## 4. Server static keys

A server static key is a KEM key pair whose public half is pinned in every client. Holding the private half is what authenticates the server.

- **Key ID** (8 bytes): `H("inline v2 server key" ‖ int32_le(suite) ‖ ek)[0..8]`, used as those 8 bytes in order everywhere (wire, database, JSON as 16 lowercase hex characters). It is never read as an integer.
- **Storage** (server): the 32-byte seed from the system generator, in the new table of section 12.2, encrypted with AES-256-GCM under the active key of the existing `INLINE_PROTOCOL_AUTH_KEY_KEK_RING_JSON` ring, with associated data `"inline-protocol-server-key" ‖ key_id ‖ kek_id`. That keeps these rows distinct from wrapped authorization keys under the same ring. The seed exists nowhere else; the table is covered by the database's backups.
- **Loading**: on start the server decrypts each unretired seed, re-derives the key pair, and requires the result to equal the stored `public_key` and `key_id`. A mismatch stops the listener. A corrupted or swapped row therefore cannot make the server publish one key and decapsulate with another.
- **Which keys exist**: on start, inside a transaction holding `pg_advisory_xact_lock`, the server generates keys until (a) two unretired suite 1 keys exist and (b) at least one unretired key is not among the pins bundled with the server build. Rule (b) is what makes rotation need no manual step: there is always a "next" key waiting to be pinned. All server processes (Fly, the Hetzner standby) read the same rows.
- **Which keys the server accepts**: every unretired key in the table, pinned or not. In production, every pin bundled with the build must be present and unretired in the table, or the listener does not start (the posture `requireCanonicalPublicRing` gives the RSA ring today).
- **Publication**: the existing verification document (`realtimeV3Host.ts`, next to `rsaPublicKeyRing`) gains
  `"handshakeV2ServerKeys": [{ "suite": 1, "id": "<16 hex>", "publicKey": "<base64url without padding, 1665 bytes>" }]`, listing every unretired key.
- **Pinning**: `packages/protocol/trust-roots/inline-protocol-production.json` gains the same array for the two keys clients should pin, and the Swift and Rust copies follow. A script will write them (it is not in the repository yet). It reads the keys from the verification document **and** from the database through read-only access, and refuses to write if the two disagree, so a forged TLS certificate alone cannot plant a key in a release. Non-production servers publish their own keys and Debug clients take them from configuration, as with the RSA ring today.
- **Rotation**: pins `[A, B]`, next key `C`. A release pins `[B, C]`; the server build carrying those pins generates `D` on start. `A` stays accepted until a later server build lists its ID under `retiredServerKeyIds` in the trust-roots file, at which point the server sets `retired_at` on start. Every step is a code change and a deploy.
- **Rewrapping**: the rewrap job and the "is this key-encryption key still in use" count (`server/scripts/inline-protocol-keys.ts`) include this table, so retiring an old key-encryption key cannot make the seeds unreadable.
- **If a seed is stolen**: the thief can impersonate the server to any client that still pins that key, until that client installs a release without the pin. Retiring the key on the server does not help those clients. Forward secrecy still protects everything recorded before the theft. After such a release, devices replace their permanent keys through section 10, which allows a move between keys of the same suite for this reason.

## 5. Messages

Each message travels as the body of an unencrypted record, exactly as v1 handshake messages do: `0^8 ‖ message_id(8) ‖ length(4) ‖ body`. Message ID rules are unchanged and message IDs are not part of the transcript. A v2 implementation takes no decision from a handshake record's message ID: the clock comes from `server_time`, and the order of messages is fixed by the state machine, where any record other than the expected one ends the handshake.

TL schema. A constructor ID is the CRC32 of its definition written on one line with single spaces, without the `#id` and the final `;`:

```
inline.v2.clientHello#7930a862 version:int suite:int flags:# supported_suites:int dc:int
    expires_in:int client_random:int256 server_key_id:long one_time_key:bytes
    static_ciphertext:bytes psk_id:flags.0?long binder:flags.0?int384 = inline.v2.ClientHello;
inline.v2.serverHello#2c3fc797 version:int suite:int flags:# accepted_suites:int
    server_random:int256 one_time_ciphertext:bytes server_time:long
    verify_data:int384 = inline.v2.ServerHello;
inline.v2.clientFinished#17ff01fb verify_data:int384 = inline.v2.ClientFinished;
inline.v2.handshakeError#c6044e38 code:int = inline.v2.HandshakeError;
```

### 5.1 ClientHello (client → server), 3412 bytes

| Offset | Bytes | Field | Value in suite 1 |
|---|---|---|---|
| 0 | 4 | constructor | `62 a8 30 79` |
| 4 | 4 | `version` | 2 |
| 8 | 4 | `suite` | 1 |
| 12 | 4 | `flags` | 0. Bit 0 is reserved for the device key (section 11) and must be 0 in Step 1. All other bits must be 0. |
| 16 | 4 | `supported_suites` | bit mask of every suite this build implements and holds pins for (bit *n* = suite *n*; bit 0 is never set). `0x00000002` today. The bit for `suite` must be set. |
| 20 | 4 | `dc` | logical data centre as in v1's inner data. Must equal the server's configured value, which is 1. |
| 24 | 4 | `expires_in` | 0 for a permanent key, 86400 for a temporary key. No other value. |
| 28 | 32 | `client_random` | from the system generator |
| 60 | 8 | `server_key_id` | ID of the pinned key the client encapsulated to: the 8 hash bytes of section 4, in order |
| 68 | 1672 | `one_time_key` | header `fe 81 06 00`, 1665-byte `ek`, 3 zero bytes |
| 1740 | 1672 | `static_ciphertext` | header `fe 81 06 00`, 1665-byte `ct` to the pinned key, 3 zero bytes |

### 5.2 ServerHello (server → client), 1780 bytes

| Offset | Bytes | Field | Value in suite 1 |
|---|---|---|---|
| 0 | 4 | constructor | `97 c7 3f 2c` |
| 4 | 4 | `version` | 2 |
| 8 | 4 | `suite` | 1 |
| 12 | 4 | `flags` | 0. Bit 0 is reserved for "device key accepted" (section 11). All bits must be 0 in Step 1. |
| 16 | 4 | `accepted_suites` | bit mask of the suites this server accepts for new handshakes right now (bit *n* = suite *n*). `0x00000002` today. |
| 20 | 32 | `server_random` | from the system generator |
| 52 | 1672 | `one_time_ciphertext` | header `fe 81 06 00`, 1665-byte `ct` to the client's one-time key, 3 zero bytes |
| 1724 | 8 | `server_time` | Unix seconds, signed 64-bit. In Step 1 a client requires `0 < server_time` and `server_time + 86400 < 2^31` and aborts otherwise, because key expiry and the binding message still carry 32-bit times. The field is 64-bit so that limit can be lifted later without a new message. |
| 1732 | 48 | `verify_data` | server Finished MAC (section 6) |

The two suite masks are how a later suite is added without opening a downgrade (section 9.2). Both are covered by the transcript, so neither can be altered without the Finished MACs failing.

### 5.3 ClientFinished (client → server), 52 bytes

Constructor `fb 01 ff 17`, then the 48-byte client Finished MAC.

### 5.4 HandshakeError (server → client), 8 bytes

Constructor `38 4e 04 c6`, then `code`:

| Code | Name | Sent when |
|---|---|---|
| 1 | `UNSUPPORTED_VERSION` | `version` is not one the server runs |
| 2 | `UNSUPPORTED_SUITE` | `suite` is not one the server runs |
| 3 | `UNKNOWN_SERVER_KEY` | `server_key_id` is not an active key |
| 4 | `MALFORMED` | any other field fails section 7's checks, including an invalid key or point |
| 5 | `UNAVAILABLE` | the server could not store the key (capacity, storage error, key ID collision). Try again with a new handshake. |
| 6 | `HIGHER_SUITE_AVAILABLE` | `supported_suites` and the server's accepted suites share a suite above `suite` |

The server closes the connection after sending it.

This message is **not authenticated**, so anyone on the path can forge it. A client uses it only to choose the next pinned key (code 3), to back off (code 5), and for diagnostics. It never causes a client to use v1 or an unpinned key, and it never by itself makes a client tell the user to update: codes 1 and 2 are treated as a failed connection. A client may answer code 2 by trying a lower suite it implements only under the rules of section 9.2, where the lower suite's own authenticated `accepted_suites` decides.

### 5.5 Strict decoding

A receiver rejects: any length other than the exact sizes above, a `bytes` header other than `fe 81 06 00`, non-zero padding, unknown flag bits, and trailing data. There is one valid encoding of every message. Both sides hash the bytes as they appeared on the wire and never re-encode.

Sizes: 3412 + 1780 + 52 = 5244 bytes of handshake bodies, against about 1.5 KB for v1.

## 6. Transcript and key schedule

Let `ek_S` be the 1665-byte pinned server key named by `server_key_id`. Let `CH`, `SH`, `CF` be the complete message bodies (constructor included), and `SH_head` be `SH` without its last 48 bytes.

```
T0     = lp("inline protocol handshake v2") ‖ lp(ek_S)
th_sh  = H(T0 ‖ lp(CH) ‖ lp(SH_head))
th_sf  = H(T0 ‖ lp(CH) ‖ lp(SH))
th_cf  = H(T0 ‖ lp(CH) ‖ lp(SH) ‖ lp(CF))
```

The transcript covers the version, the suite, the flags, `dc`, the lifetime, both randoms, the server key ID and the full server key, the one-time key, both ciphertexts and the server time.

```
(ss_static, static_ciphertext)      = KEM.Encaps(ek_S)             client; server decapsulates
(ss_one_time, one_time_ciphertext)  = KEM.Encaps(one_time_key)     server; client decapsulates

derived(x) = ExpandLabel(x, "derived", H(""), 48)

early  = Extract(0^48, 0^48)                     # device key goes here in Step 2
static = Extract(derived(early),  ss_static)     # only the holder of the pinned key gets past here
hs     = Extract(derived(static), ss_one_time)   # forward secrecy
ms     = Extract(derived(hs),     0^48)

server verify_data = HMAC(ExpandLabel(hs, "s finished", th_sh, 48), th_sh)
client verify_data = HMAC(ExpandLabel(hs, "c finished", th_sh, 48), th_sf)

auth_key    = ExpandLabel(ms, "auth key",    th_sf, 256)
server_salt = ExpandLabel(ms, "server salt", th_sf, 8)    # 8 bytes, read as a signed little-endian int64
```

`th_cf` is used only by the reserved device-key output (section 11).

What each part gives:

- **Server authentication.** `ss_static` is known only to the client and the holder of the pinned private key. The server's Finished MAC is keyed from `hs`, which depends on it. No signature and no certificate are involved, so authentication is post-quantum from the first release.
- **Forward secrecy.** `ss_one_time` is encapsulated to a key the client erases. Stealing the server's pinned seed later does not recover it.
- **Hybrid.** Each of the two secrets needs both ML-KEM-1024 and P-384 broken.
- **Binding.** Every output and both MACs take a transcript hash that covers every public value. We do not rely on the KEM's own binding.
- **No replay.** A replayed ClientHello gets a fresh `server_random` and a fresh encapsulation, and the recorded ClientFinished no longer verifies.
- **Key confirmation, both ways**, before any key is stored or used.

One property to be plain about: both KEM secrets can be computed from the client's randomness alone (it encapsulates one and owns the private key for the other). A client with a broken random generator gets no secrecy, even against a passive recorder. That is inherent to authenticating with a KEM instead of a signature, and v1 has the same dependence on the client's `new_nonce`.

Finished messages are sent as plain MACs. Nothing in the handshake is secret except the KEM secrets, so the handshake needs no cipher.

## 7. Flow

```
Client                                                   Server
  one-time key pair; Encaps(ek_S)
  ClientHello  ───────────────────────────────────────▶  checks, Decaps, Encaps
               ◀───────────────────────────────────────  ServerHello (with server Finished)
  Decaps; verify server Finished
  ClientFinished ─────────────────────────────────────▶  verify; store the key
  first encrypted record (may follow at once) ────────▶
```

One round trip before the client may send encrypted records. v1 needs three.

### 7.1 Client

1. Use the highest suite this build implements (section 9.2) and the first pinned key for it. Set `supported_suites`. Generate the one-time key pair and `client_random`. `Encaps(ek_S)`. Send ClientHello.
2. On ServerHello: strict decode. `version` and `suite` must equal what was sent and `flags` must be 0. Decapsulate `one_time_ciphertext` (abort if its P-384 point is invalid). Compute the schedule. Verify `verify_data`; on mismatch, close and report failure. Then, and only then, read `accepted_suites`: the bit for `suite` must be set, and no bit above `suite` may be set for a suite this build implements. If one is, abort and use that suite: someone tried to push this client down.
3. Send ClientFinished. The key is established: `auth_key`, key ID `SHA1(auth_key)[12..20]` (unchanged record-layer rule), `server_salt`, and for a temporary key `expires_at = server_time + 86400`. Take the clock offset from `server_time` only now, after the MAC verified.
4. Erase the one-time private key, the KEM secrets and every schedule value except the outputs.
5. On HandshakeError 3, reconnect and use the next pinned key. On anything else unexpected, close. One handshake attempt per connection.
6. If a HandshakeError arrives after ClientFinished was sent (error 5), discard the key and do not persist it.

A client never sends application data before step 3 and never accepts a v1 message in answer to a ClientHello.

### 7.2 Server

In the initial state the server accepts either v1's `req_pq_multi` or a ClientHello, chosen by constructor. After a ClientHello, only ClientFinished is accepted.

1. Strict decode, in exactly this order so that every implementation reports the same error: constructor and at least 12 bytes (else close); `version` (else error 1); `suite` (else 2); total length and `flags` (else 4); `supported_suites` (the bit for `suite` not set, or bit 0 set: 4; a common suite above `suite`: 6); the two `bytes` headers and their padding (else 4); `dc` and `expires_in` (else 4); `server_key_id` (else 3).
2. Run the KEM checks on `one_time_key` (else 4): the FIPS 203 encapsulation-key checks (length, and every coefficient below q) and P-384 point validation. Refuse a `one_time_key` equal to any of the server's own static keys (4): the server never encapsulates to its own long-term key. Decapsulate `static_ciphertext` (invalid point: 4). The ML-KEM ciphertext needs only its length checked, which strict decoding did; a wrong ciphertext gives ML-KEM's implicit-rejection secret and the handshake then fails at the client's Finished check. The server takes **no branch on any secret-dependent result**: it always answers a well-formed ClientHello with a ServerHello. The decapsulation key is re-derived from the seed at start (section 4), which stands in for FIPS 203's decapsulation-key hash check.
3. `Encaps(one_time_key)`, `server_random`, `server_time`. Send ServerHello. Keep the schedule in connection memory only.
4. On ClientFinished: verify. On mismatch, close without a message. On success, store the key through the existing store (`create`): a temporary key in process memory, a permanent key in `inline_protocol_auth_keys` with `suite = 1`, and send nothing. If the store reports a collision or throws (a full temporary store and database errors throw), send error 5 and close. The host sends a queued error record before it closes the connection.
5. Erase the KEM secrets and the schedule.

Nothing is written to the database before ClientFinished verifies, so a replayed or forged ClientHello costs about 1.3 ms of server CPU (measured) and no storage. A whole v2 handshake costs about 2.8 ms across both sides, against about 11 ms for v1 (section 17). Existing connection admission limits apply unchanged, and they are what stands in for the cookie WireGuard and Rosenpass use: those protect UDP, where a sender's address can be forged, while a ClientHello here arrives on an established WebSocket. Because every ClientHello is also a chosen-ciphertext query against the long-lived static key, the server must count ClientHellos per address and per pinned key, and the decapsulation must run in constant time (section 15).

Permanent keys that are never bound to a session are to be deleted after 24 hours, so anonymous handshakes cannot grow the table without limit. This is **not in the server yet**: the Apple session-upgrade path keeps an unbound key and retries with it, so that client must first learn to replace a key the server no longer knows. v1 has the same exposure today.

A client that sent ClientFinished and then finds the connection closed cannot know whether the key was stored. That is safe: an unused permanent key carries no authority until login or key move succeeds on it, and the existing "authorization invalidated" path replaces a key the server does not know.

## 8. What the handshake produces

`EstablishedAuthorizationKey` gains one field, `suite` (0 for v1, 1 for v2 suite 1). The suite has to travel with the key everywhere the rules of sections 9 and 10 are enforced: `LoadedServerAuthorizationKey`, `ServerApplicationAuthorization`, the permanent repository's `create` and `getActive` (`create` must write the column, or the default silently stores 0), and the in-memory temporary-key entry. Otherwise the key is filled as today:

| Field | v2 value |
|---|---|
| `key` | `auth_key`, 256 bytes |
| `keyId` | `SHA1(auth_key)[12..20]`, unchanged |
| `temporary`, `expiresAt` | from `expires_in`; `server_time + 86400` on both sides |
| `serverSalt` | `server_salt` |
| `suite` | 1 |

The record layer, salts, sessions, acknowledgements and `auth.bindTempAuthKey` then run exactly as they do on a v1 key.

## 9. Suites, downgrade, rollout, retirement

### 9.1 What a suite is

A suite number names **everything cryptographic about a key**: the handshake (KEM, hash, key schedule, messages), the record layer that key is used with, and the key ID rule. A key has one suite for its whole life, stored with it on both sides.

| Suite | Handshake | Record layer | Status |
|---|---|---|---|
| 0 | v1: RSA_PAD and 2048-bit Diffie-Hellman | MTProto 2.0 records as today | current; refused in Step 3 |
| 1 | v2: MLKEM1024-P384, HKDF-SHA-384 (this spec) | the same records as suite 0 | this spec |
| 2 | the same v2 handshake with the device key | new records (Step 2) | planned |

Suites are ordered by number and a higher number is always preferred. Because the server finds a key by its ID and the key's row carries the suite, the server knows the record format before it decrypts anything. MTProto had no such field when it moved from 1.0 to 2.0, and its server infers the version from the first record on each connection.

Server static keys belong to one suite (the suite is hashed into the key ID), so a key pair is never used with two algorithms.

Three things are fixed for every future version, and only these:

1. The first 8 bytes of every record are a key ID, and all zero means a handshake message in the unencrypted framing of section 5.
2. A ClientHello starts with its constructor, then `version`, then `suite`.
3. A server answers a `version` or `suite` it does not run with HandshakeError 1 or 2 and closes.

Everything else, including every other field of every message, may change with a new `version` or `suite`.

### 9.2 No downgrade

- **Nothing falls back to v1.** A build that uses v2 for new keys never runs a v1 handshake, whatever happens on the network. v1 has no authenticated way to say "this server also runs v2", so a fallback could be forced by anyone who blocks v2.
- **Between v2 suites, the lists decide.** A client tries its highest suite first. It may try a lower one only after the higher one was refused, and it accepts the lower handshake only if the authenticated `accepted_suites` shows the server really does not accept the higher one. The server refuses (error 6) a handshake below the highest suite both sides list. So a forged error cannot push either side down. This protection is only as strong as the lower suite's handshake: if that suite is broken outright, its lists can be forged, which is what the floor and retirement are for.
- **Floor.** A device stores, next to its credentials, the highest suite of any permanent key it has committed. It never makes or uses a key below that. The floor is written in the same two-phase commit as the key and nothing from the network lowers it.
- The server refuses to bind, move or otherwise treat a key as if it had a lower suite than it was made with.
- On one connection, a client that sent a ClientHello never accepts a v1 message in answer.

### 9.3 Rollout order

Shadow, then default, then key move. Which of these a client does is a property of its build, not a remote flag.

In shadow, a build uses v1 as today and also runs one v2 handshake per launch on its own connection, up to verifying the server's Finished. It then closes without sending ClientFinished, so the server stores nothing, and reports the outcome through existing telemetry. The server counts ServerHellos sent and ClientFinished results. `supported_suites` gives the server the share of the fleet that could use each suite, which is what a retirement date is decided from.

Since nothing falls back, rollout safety comes from three things instead: the shadow phase shows v2 working across the fleet before any build depends on it; a production server build that carries v2 pins refuses to start with v2 disabled; and the Hetzner standby must run a v2 build before the first "v2 by default" client ships. If the server's v2 breaks after that, the fix is a server deploy.

### 9.4 Temporary keys

`auth.bindTempAuthKey` gains one rule: the temporary key's suite must be at least the permanent key's suite. A v2 permanent key cannot authorize traffic under a key that RSA and Diffie-Hellman produced. The rule also lets a v2 build protect its traffic with v2 temporary keys before its permanent key has moved.

Temporary keys still last 24 hours and clients still replace them at 80% of that, now through v2. The binding message itself is unchanged in suite 1 (it is MTProto's, encrypted under the permanent key with the 1.0 construction). Replacing it with a MAC over the temporary key's handshake, which is what the 2025 analysis of Telegram's key exchange recommends, is exactly what the reserved device-key binder of section 11 does, in suite 2.

### 9.5 Retiring a suite

Each suite is in one of three states on the server. The state is a constant in the server build, changed by a deploy.

| State | New handshakes | Existing keys | Key move from it |
|---|---|---|---|
| accepted | yes (listed in `accepted_suites`) | used | yes |
| deprecated | refused (error 2) | still used | yes |
| distrusted | refused | refused, as an unknown key is today | **no**: the device logs in again |

"Distrusted" is for a suite broken badly enough that holding one of its keys proves nothing, because an attacker could have computed the key from a recording. A key move out of such a suite would hand the session to whoever computed the key first, so the only safe path is a new login on a new key.

How a build without the newer suite learns it must update: only from something authenticated. While its suite is still accepted or deprecated, that is an application-level notice over its existing session. Once its suite is refused it can only see failed connections, and it says so in those words.

### 9.6 What each kind of fix costs

| What is wrong | Fix | Reaches users by | Login again? |
|---|---|---|---|
| A bug in the server's implementation | fix it; if a static key may have leaked, pin new keys | server deploy; a client release for new pins | no |
| A bug in one client implementation | fix it | that client's release | no |
| The KEM or its combiner is weakened | new suite with another KEM; deprecate the old one | server deploy, client release, then devices move by themselves (section 10) | no |
| The key schedule or a message is wrong | new `version` or suite | the same | no |
| The record layer is wrong | new suite with new records (suite 2 is this) | the same | no |
| A suite is broken so that recorded keys can be computed | new suite; distrust the old one | the same | **yes** |
| Telegram changes MTProto's records or handshake checks | adopt the change in a new suite's record layer, or as an implementation fix where the bytes do not change | as above | no |

Two limits no design removes. Traffic already recorded under a suite that is later broken cannot be protected after the fact. And every row above that needs a client release is only as fast as users update, which is why some messengers expire their builds after a fixed time; Inline has no such rule today (section 16).

## 10. Moving an existing device to a v2 key

Every permanent key in use today came from RSA and Diffie-Hellman. A device replaces it without a new login. The same call later replaces a v2 key made under a server key that has since been dropped from the pins.

### 10.1 Client

1. Run a v2 handshake for a new permanent key (the destination). **Persist it as pending**, next to the current key, before going further.
2. Connect with the destination and send `auth_move_key` (section 12.1) with the ID of the old key (the source) and the proof below. Do this at connection start, before admitting application work, so no request is in flight on the old key's temporary keys.
3. On `authorized`: commit the destination as the device's key together with the floor, delete the source, then make a v2 temporary key and bind it as usual.
4. After a crash or a lost reply: a device that finds a pending destination retries step 2 on it **before using the source for anything**. The retry returns the same answer.
5. On `declined`: discard the pending destination and keep using the source.
6. If the server no longer knows the pending destination (section 7.2 plans to delete unbound keys after 24 hours): discard it and start again from step 1.

```
k_src = Extract(0^48, source_auth_key)
k_dst = Extract(0^48, destination_auth_key)
proof = HMAC(ExpandLabel(k_src, "key move", "", 48),
             "inline v2 key move" ‖ source_key_id(8) ‖ destination_key_id(8)
             ‖ ExpandLabel(k_dst, "key move binding", "", 48))
```

### 10.2 Server

Cheap checks first, without locks, as `upgradeSession.ts` does: the connection's key must be permanent with suite ≥ 1 (this is the destination; the caller cannot name another), and the source ID must be 8 bytes naming an existing permanent key. Then one transaction, with that file's lock order (`lockGridMutations`, the user row, then both key rows `FOR UPDATE` in ascending key-ID order, then the session row), and **every condition is checked again inside it**:

1. Verify the proof against the source key's bytes, whether the source is active or already moved. On mismatch: `declined(SOURCE_REJECTED)`.
2. If the source row says it was moved to this destination (`moved_to_auth_key_id`): answer `authorized` with the destination's session. This is the retry.
3. Otherwise the destination must be unbound, and the source must be active (not revoked, not moved, not expired), authorized, with suite ≤ the destination's and not distrusted (section 9.5), its user not deleted and its account session not revoked. If the source fails: `declined(SOURCE_REJECTED)`. If the destination is already bound or the suite rule fails: `declined(INELIGIBLE)`.
4. Bind the destination to the source's user and account session. On the source set `revoked_at` and `moved_to_auth_key_id`. **Do not call the existing `revoke`**: it also revokes the account session (`models/inlineProtocol.ts`), which would log the device out of the session it just moved.
5. Re-point the rows that name the source as their owner to the destination: `inline_protocol_uploads.permanent_auth_key_id` and `inline_uploads.permanent_auth_key_id`. Otherwise in-flight uploads fail and their retries hit the `(account_session_id, client_upload_id)` unique index.

After commit, drop the source's temporary keys and cached authority in this process. Other processes notice within the existing 30-second authority cache bound (`AUTHORITY_CACHE_TTL_MS`), since no session revocation event fires.

A moved key must not look like a revoked session. Today a client that proves possession of a revoked permanent key is told "session revoked" and logs out (`serverSession.ts` `#bindTemporary` → `loadRevokedForBinding`). `loadRevokedForBinding` must skip rows with `moved_to_auth_key_id` set, so a holder of a moved key gets the ordinary recoverable "authorization invalidated" answer and re-reads its credential store.

### 10.3 What the move does and does not give

The account session, push registration, device identity and permissions are untouched; only the credential changes. The proof names both keys and a value derived from the destination key, so it cannot be replayed for another destination, and the row locks mean one source can be moved once. Nothing sent before the move is protected by it, and an attacker who later computes a recorded v1 key could run the move first. That is why the move should happen as soon as a device runs a v2 build and why Step 3 refuses v1 keys.

## 11. Reserved for Step 2: the device key

The wire format and schedule leave room for it so Step 2 does not change the handshake layout. In Step 1 a client never sets flag bit 0 and a server rejects it (error 4).

- With ClientHello flag bit 0: `psk_id` (8 bytes) and `binder` (48 bytes) follow `static_ciphertext`; ClientHello is 3468 bytes.
- ServerHello flag bit 0 says the server used the device key. A server that does not know the `psk_id` leaves it clear and both sides continue as if no device key was offered, so a lost device key costs nothing but its protection.
- `early = Extract(0^48, device_key)`.
- `binder = HMAC(ExpandLabel(ExpandLabel(early, "binder", H(""), 48), "finished", "", 48), H(T0 ‖ lp(CH without its last 48 bytes)))`.
- `next_device_key = ExpandLabel(ms, "device next", th_cf, 48)`.
- A device key never replaces the two KEM exchanges.

Which key is used, how it advances in two phases, and its storage are Step 2's spec. The vector file includes this path to confirm the layout holds together.

## 12. Changes outside the handshake

### 12.1 `proto/core.proto` (one call)

```proto
// in RealtimeV3Request.body
AuthMoveKeyRequest auth_move_key = 11;

// in RealtimeV3Response.body
AuthMoveKeyResult auth_move_key = 11;

// Moves an account session from an older permanent key to the permanent key
// of this connection, and retires the older key. The caller proves it holds
// the older key. The destination is always this connection's key.
message AuthMoveKeyRequest {
  // 8-byte ID of the key being replaced.
  bytes source_auth_key_id = 1;
  // 48-byte HMAC-SHA-384 proof.
  bytes proof = 2;
}

message AuthMoveKeyResult {
  oneof state {
    AuthAuthorized authorized = 1;
    // Reuses the existing reasons: SOURCE_REJECTED, INELIGIBLE.
    AuthUpgradeDeclined declined = 2;
  }
}
```

Additive: two messages and two oneof arms, no new enum. Old clients never send it.

### 12.2 Database (`server/drizzle/0188_handshake-v2-keys.sql`)

```sql
create table inline_protocol_server_keys (
  key_id                bytea primary key,
  suite                 smallint not null,
  public_key            bytea not null,
  seed_encrypted        bytea not null,
  key_encryption_key_id varchar(32) not null,
  created_at            timestamptz not null default now(),
  retired_at            timestamptz,
  constraint inline_protocol_server_keys_id_length     check (octet_length(key_id) = 8),
  constraint inline_protocol_server_keys_seed_length   check (octet_length(seed_encrypted) = 60),
  constraint inline_protocol_server_keys_public_length check (suite <> 1 or octet_length(public_key) = 1665)
);

alter table inline_protocol_auth_keys
  add column suite smallint not null default 0,
  add column moved_to_auth_key_id bytea;
```

`seed_encrypted` is 12-byte IV ‖ 16-byte tag ‖ 32-byte seed, the layout `keyCipher.ts` uses. Existing rows get `suite = 0` and no `moved_to_auth_key_id`. That second column is set only by a key move and is what separates "moved" from "revoked" (section 10.2). Timestamps have millisecond precision, as elsewhere in these tables.

### 12.3 Handshake schema, vectors, published documents

- The four TL constructors of section 5 (`src/secure/handshakeV2Schema.ts`).
- `handshakeV2ServerKeys` in the verification document, and `handshakeV2ServerKeys` plus `retiredServerKeyIds` in the pinned trust-root copies (section 4).
- A shared vector file, `vectors/inline-protocol-handshake-v2.json`, written by `scripts/generate-handshake-v2-vectors.ts`. The Swift and Rust copies come with those implementations.
- `suite` on the key types listed in section 8, in `@inline-chat/protocol` (additive; a missing value means 0).

No change to records, service messages, `ConnectionInit`, uploads, or any existing RPC.

## 13. Vectors and tests

The vector file holds, with fixed randomness:

1. KEM: the ten CFRG Appendix B.3 vectors, plus rejected inputs (ML-KEM key with a coefficient ≥ q, P-384 point off the curve, wrong prefix, coordinate ≥ p, wrong lengths) and an altered ML-KEM ciphertext with the implicit-rejection secret it must produce.
2. Key schedule: inputs and every intermediate value.
3. Messages: each message in hex, and each strict-decoding rejection.
4. Two full transcripts (permanent, temporary) with all outputs.
5. Key-move proofs.
6. Reserved device-key transcript (Step 2 will turn it on).

Every implementation must: reproduce 1 to 5; reject a one-bit change at every byte of every message (5244 positions); reject version and suite rewrites; refuse a handshake below the highest common suite on both sides; refuse the server's own static key as a one-time key; reject a replayed ClientHello's ClientFinished; fail against a server holding a different static key; refuse a v1 answer; and interoperate pairwise (TypeScript, Swift and Rust clients against the TypeScript server). Parsers are fuzzed in TypeScript and Rust. The altered-ciphertext vector matters: an ML-KEM implementation that compares only part of the re-encrypted ciphertext leaks its key to chosen ciphertexts.

## 14. Formal model

The design was modelled in ProVerif 2.05; the models are not in this repository yet. An unbounded number of clients and servers, an active attacker who controls the network, one honest pinned key and a second pinned key whose private half the attacker holds from the start.

| Property | Result |
|---|---|
| Data a client sends under a key made with the honest pin stays secret | proved |
| Server authentication: a client that accepts did so with a server holding the pinned key, with the same pinned key, both messages and key, one server run per client run | proved |
| Key confirmation: a server that finishes a handshake an honest client started agrees with that client on both messages and the key, once | proved |
| The key the server stores for an honest client's handshake is secret | proved |
| Forward secrecy: all of the above when the pinned private key leaks after the handshakes | proved |
| The above when every one-time private key leaks afterwards and the pinned key does not | proved |
| With the KEM replaced by the weakest possible one (the sender picks the secret; nothing ties it to a key or ciphertext) | all proved, with and without the later static-key leak |
| Sanity: when both the pinned key and the one-time keys leak, the attacker gets the data | attack found, as it must be |
| Sanity: the handshake can complete | yes |
| Key move: the server moves an honest device's key only to the destination that device asked for, even with the proof published in clear | proved |

Because the two suite masks are inside the two hello messages, agreement on those messages is also agreement on the masks.

What the model found: with no rule against it, an attacker can hand the server its own static key as the "one-time key", get back a valid ciphertext for that static key, and feed it in again as a static ciphertext, without end. No secret leaks that way, but the proof search did not terminate until the rule in section 7.2 (refuse the server's own keys as one-time keys) was added. It is cheap and it keeps each key in one role.

What a symbolic model does not show: anything about the strength of ML-KEM, P-384 or the hashes; timing and other side channels; the byte-level parsing; the database rules of the key move (one source moves once, moved is not revoked); and v1 running next to v2. Not yet modelled: the reserved device-key path.

## 15. Implementations

| Platform | ML-KEM-1024 | P-384 | SHA3-256 | SHA-384, HMAC, HKDF |
|---|---|---|---|---|
| Server and SDK on Bun (implemented) | WebCrypto `ML-KEM-1024` (seed import, modulus check enforced: measured) | `node:crypto` ECDH `secp384r1` (rejects invalid points: measured) | `node:crypto` | `node:crypto` |
| SDK on other runtimes (implemented) | `@noble/post-quantum` | `@noble/curves` | `@noble/hashes` (already a dependency) | `@noble/hashes` |
| Apple, every OS version (planned) | bundled `mlkem-native` (C, ML-KEM-1024 only), the same code on iOS 18 and iOS 27 | CryptoKit `P384.KeyAgreement` | the FIPS 202 code that ships inside `mlkem-native` | CryptoKit |
| Rust (CLI, SDK, bridge; planned) | `libcrux-ml-kem`, with its explicit public-key check | `p384` | `sha3` | `sha2`, `hmac`, `hkdf` |

SHAKE256 is needed only by the server (seed expansion) and by vector generation.

**Apple: one bundled implementation.** Apple's own ML-KEM and SHA-3 exist only on OS 26 and later, so the Apple clients are planned to carry one implementation and use it on every OS version: older systems get v2 on the same day as everyone else and there is one code path to test. The intended choice is `mlkem-native`, plain C that drops into a Swift package. On OS 26 and later the tests would also run CryptoKit's `MLKEM1024` and `SHA3_256` against the bundled code.

The server's ML-KEM is Bun's WebCrypto (BoringSSL). Because the static key answers unlimited chosen ciphertexts, the server starts only with the runtime's native ML-KEM (never the portable JavaScript one), and its tests include the altered-ciphertext vectors of section 13 and a coarse timing check of decapsulation with valid against altered ciphertexts. That BoringSSL's decapsulation is constant-time is its documented design; it has not been measured here.

## 16. Status

Implemented:

- `packages/protocol`: the KEM with a native and a portable backend, the messages, the key schedule, client and server state machines, the key-move proof, and the shared vectors (`src/secure/kem.ts`, `kemNode.ts`, `handshakeV2Schema.ts`, `handshakeV2.ts`; tests in `tests/handshake-v2*.test.ts`).
- Server: static keys (section 4), the suite stored with every key, the temporary-key rule (section 9.4), the key move (section 10), the published key list, and counters for ClientHellos per server key, supported-suite masks and handshake results.

Not yet:

1. The Swift and Rust client handshakes, and with them the pairwise interoperability tests and parser fuzzing in Rust.
2. The pin-writing script and the first pins. Until a release pins keys, the trust-root arrays are empty and no shipped client runs v2.
3. The shadow phase of section 9.3 in the clients.
4. Deleting unbound permanent keys (section 7.2).
5. A build-expiry or forced-update rule. Every fix that needs a client release is as fast as users update. Not needed for Step 1; needed before Step 3 can set a date.

## 17. Measured

TypeScript implementation in Bun 1.4.4:

- CFRG MLKEM1024-P384 vectors: 10 of 10, on both KEM backends, which also interoperate with each other.
- Message sizes: 3412, 1780, 52 (5244 in all, against about 1.5 KB for v1); 3468 for a ClientHello with the reserved device-key fields.
- Client and server derive the same `auth_key`, salt and reserved device key.
- One bit flipped at any of the 5244 byte positions of the three messages is rejected.
- A handshake below the highest common suite is refused by the server, and a ClientHello rewritten to hide the higher suite fails at the server's Finished. The server's own static key as a one-time key is refused.
- A client pinned to a different key fails at the server's Finished. A replayed ClientHello's recorded ClientFinished is rejected.
- CPU per handshake, measured on an earlier prototype of the same schedule: server about 1.3 ms, client about 1.5 ms.

Not checked: Swift and Rust implementations of this layout; constant-time behaviour of any implementation beyond the coarse server test of section 15.

## 18. Not in this spec

Symmetric push keys over v2, the dual-signed CLI manifest, AES-256-GCM records and the device key chain (Step 2), refusing v1 (Step 3), suite 2.
