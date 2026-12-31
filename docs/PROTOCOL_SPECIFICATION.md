# CampusMesh Wire Protocol & Cryptographic Specification

## 1. Cryptographic Key Derivation Hierarchy

All cryptographic keypairs are deterministically derived from a 24-word BIP-39 mnemonic seed using standard HKDF-SHA256 with explicit domain separation strings:

```text
24-Word BIP-39 Mnemonic
           │
           ▼ PBKDF2-HMAC-SHA512 (iterations=2048)
   512-bit Master Seed
           │
           ▼ HKDF-Extract-SHA256
  Master Identity Secret (256-bit)
           │
           ├─► HKDF-Expand (info="CampusMesh-Ed25519-IdentityKey-v1") ──► Ed25519 Identity Keypair (IK_A)
           ├─► HKDF-Expand (info="CampusMesh-X25519-SignedPreKey-v1") ──► X25519 Signed Prekey (SPK_A) + Sig
           ├─► HKDF-Expand (info="CampusMesh-Device-Binding-v1") ────────► Device UUID Key
           └─► HKDF-Expand (info="CampusMesh-OneTimePreKey-Batch-v1") ────► Pool of One-Time Prekeys (OPK_A)
```

---

## 2. Asynchronous Session Establishment (X3DH / PQXDH)

### 2.1 Out-of-Band Invitation Exchange (Option A - Primary MVP)

User A creates a secure invitation containing:

- $IK_A$: User A's Ed25519 Identity Public Key.
- $SPK_A$: User A's X25519 Signed Prekey.
- $Sig(IK_A, SPK_A)$: Ed25519 signature over $SPK_A$.
- $OPK_A$: Optional single-use One-Time Prekey.

When User B imports this invitation (via QR code or deep link `campusmesh://invite/...`), User B generates an ephemeral keypair $EK_B$ and computes:

- $DH_1 = X25519(IK_B, SPK_A)$
- $DH_2 = X25519(EK_B, IK_A)$
- $DH_3 = X25519(EK_B, SPK_A)$
- $DH_4 = X25519(EK_B, OPK_A)$ (if $OPK_A$ is present)

The master shared secret is derived via:
$$SK = \text{HKDF-Extract-SHA256}(DH_1 \parallel DH_2 \parallel DH_3 \parallel DH_4)$$

$SK$ initializes the root key of the Double Ratchet engine.

---

## 3. SecureEnvelope v1 (CBOR Binary Wire Format)

Every direct chat message, delivery acknowledgement, call signal, and DTN bundle is carried inside a canonical **RFC 8949 CBOR-encoded, Ed25519-signed `SecureEnvelope` v1** (`packages/protocol/src/secure-envelope.ts`):

```ts
{
  v: 1,
  id: string,                    // Unique message/envelope ID (replay dedupe key)
  senderEdPk: Uint8Array,        // 32-byte Ed25519 public key
  recipientFp: string,           // SHA-256 hex fingerprint of recipient Ed25519 key
  ts: number,                    // Unix epoch ms
  kind: "chat" | "ack" | "call" | "file-meta" | "group" | "dtn",
  header:
    | { mode: "ratchet"; dh: string; pn: number; n: number }
    | { mode: "sealed"; epk: string; nonce: string },
  ciphertext: Uint8Array,        // AES-256-GCM (ratchet) or XChaCha20-Poly1305 (sealed box)
  iv?: Uint8Array,               // 12-byte GCM IV when mode === "ratchet"
  sig: Uint8Array,               // 64-byte Ed25519 signature over canonical CBOR of all fields above
}
```

### Verification Pipeline (Receiver)

1. Decode canonical CBOR (strictly rejecting trailing bytes and forbidden keys).
2. Verify `sig` with Ed25519 over the canonical CBOR encoding of `{v, id, senderEdPk, recipientFp, ts, kind, header, ciphertext, iv?}`.
3. Assert `SHA-256(senderEdPk) === claimedSenderFingerprint` and `recipientFp === localFingerprint`.
4. Reject duplicates via bounded `ReplayDedupeCache` keyed by `id`.
5. Decrypt using either:
   - **Double Ratchet** (`AES-256-GCM` with AAD bound to `{v, id, senderEdPk, recipientFp, ts, kind}`), persisting updated session state via `IStoragePort`; or
   - **Sealed Box** (ephemeral X25519 + HKDF-SHA256 + `XChaCha20-Poly1305`, AAD bound) for first-contact messages and call signals.

---

## 3.1 Authenticated WebSocket Signaling Handshake

The Cloudflare Durable Object signaling server **never trusts the `?fp=` query parameter alone**:

1. Client connects to `/api/room/<roomId>/ws?fp=<claimedFp>`.
2. Server responds with `{ type: "challenge", data: { nonce, roomId } }` and starts a **5-second auth timeout**.
3. Client signs `${nonce}|${roomId}|${ts}` with its Ed25519 identity key and sends `{ type: "auth", data: { edPk, sig, ts } }`.
4. Server verifies `SHA-256(edPk) === claimedFp`, asserts owner-only access on `user_<fp>` rooms, verifies the Ed25519 signature via WebCrypto, and only then replies `auth_ok`, announces room peers, or delivers queued mailbox messages.

---

## 3.2 Legacy WireEnvelope Schema (Deprecated Reference)

> **Note:** Previous v1.0.x builds used a JSON `WireEnvelope` format without active `network.ts` wiring. `SecureEnvelope` v1 replaces plaintext JSON on all active transports.

---

## 4. Manual Signaling Token Specification (Base45)

When serverless signaling is unreachable, clients exchange manual connection tokens:

1. Client initializes `RTCPeerConnection` with STUN candidates and waits until `iceGatheringState === 'complete'`.
2. The entire SDP and candidate list is serialized into JSON:
   `{"v":1,"t":"OFFER","sdp":"...","c":[...],"ts":1793923200}`
3. The payload is compressed with DEFLATE (`pako`) and encoded as **Base45**.
4. Resulting string is prefixed with `CMESH1:` and displayed as a QR code or copyable token.
5. Tokens expire after 10 minutes and are wiped from memory after import.
