import { describe, it, expect, beforeEach } from "vitest";
import {
  generateEd25519FromSeed,
  generateX25519FromSeed,
  computeFingerprint,
  randomBytes,
} from "@campusmesh/crypto";
import { InMemoryStorageAdapter } from "@campusmesh/storage";
import {
  encodeSecureEnvelopeCbor,
  decodeSecureEnvelopeCbor,
} from "@campusmesh/protocol";
import { SessionManager } from "./session-manager";
import { createLogger } from "./logger";

function createIdentity() {
  const ed = generateEd25519FromSeed(randomBytes(32));
  const x = generateX25519FromSeed(randomBytes(32));
  const fp = computeFingerprint(ed.publicKey);
  return { ed, x, fp };
}

describe("@campusmesh/messaging SessionManager (Real E2EE Wiring)", () => {
  let aliceId: ReturnType<typeof createIdentity>;
  let bobId: ReturnType<typeof createIdentity>;
  let malloryId: ReturnType<typeof createIdentity>;
  let aliceStorage: InMemoryStorageAdapter;
  let bobStorage: InMemoryStorageAdapter;
  let alice: SessionManager;
  let bob: SessionManager;

  beforeEach(() => {
    aliceId = createIdentity();
    bobId = createIdentity();
    malloryId = createIdentity();
    aliceStorage = new InMemoryStorageAdapter();
    bobStorage = new InMemoryStorageAdapter();

    const silentLogger = createLogger("test", "silent");
    alice = new SessionManager({
      storage: aliceStorage,
      localFingerprint: aliceId.fp,
      ed25519KeyPair: aliceId.ed,
      x25519KeyPair: aliceId.x,
      logger: silentLogger,
    });
    bob = new SessionManager({
      storage: bobStorage,
      localFingerprint: bobId.fp,
      ed25519KeyPair: bobId.ed,
      x25519KeyPair: bobId.x,
      logger: silentLogger,
    });

    alice.registerPeerKeys({
      fingerprint: bobId.fp,
      ed25519PublicKey: bobId.ed.publicKey,
      x25519PublicKey: bobId.x.publicKey,
    });
    bob.registerPeerKeys({
      fingerprint: aliceId.fp,
      ed25519PublicKey: aliceId.ed.publicKey,
      x25519PublicKey: aliceId.x.publicKey,
    });
  });

  it("should leak ZERO plaintext bytes into transport mocks across chat, reply, and call signals", async () => {
    const wirePackets: Uint8Array[] = [];
    const secretChat = "SUPER_SECRET_CAMPUS_MESSAGE_99182";
    const secretReply = "CONFIDENTIAL_REPLY_88421";
    const secretSdp =
      "v=0 o=- 12345 2 IN IP4 127.0.0.1 a=fingerprint:sha-256 AA:BB";

    // 1. Alice -> Bob chat
    const p1 = await alice.encryptJson({
      recipientFingerprint: bobId.fp,
      kind: "chat",
      payload: { content: secretChat, senderDisplayName: "Alice" },
    });
    wirePackets.push(p1.cborBytes);

    const r1 = await bob.decryptEnvelopeBytes(p1.cborBytes, aliceId.fp);
    expect(r1).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(r1!.plaintext)).content).toBe(
      secretChat,
    );

    // 2. Bob -> Alice reply (persisted ratchet steps)
    const p2 = await bob.encryptJson({
      recipientFingerprint: aliceId.fp,
      kind: "chat",
      payload: { content: secretReply },
    });
    wirePackets.push(p2.cborBytes);

    const r2 = await alice.decryptEnvelopeBytes(p2.cborBytes, bobId.fp);
    expect(r2).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(r2!.plaintext)).content).toBe(
      secretReply,
    );

    // 3. Call signal (sealed box signed by Ed25519)
    const p3 = await alice.encryptJson({
      recipientFingerprint: bobId.fp,
      kind: "call",
      payload: { type: "call_offer", sdp: secretSdp },
    });
    wirePackets.push(p3.cborBytes);

    const r3 = await bob.decryptEnvelopeBytes(p3.cborBytes, aliceId.fp);
    expect(r3).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(r3!.plaintext)).sdp).toBe(
      secretSdp,
    );

    // Assert NO secret plaintext substring appears anywhere in any wire packet
    const textDecoder = new TextDecoder("latin1");
    for (const pkt of wirePackets) {
      const asText = textDecoder.decode(pkt);
      expect(asText).not.toContain(secretChat);
      expect(asText).not.toContain(secretReply);
      expect(asText).not.toContain(secretSdp);
      expect(asText).not.toContain("AA:BB");
      expect(asText).not.toContain("Alice");
    }
  });

  it("should persist and restore Double Ratchet sessions across restarts", async () => {
    // Ensure initiator -> responder direction so Double Ratchet session is exercised
    const [initMgr, respMgr, initId, respId, initStore, respStore] =
      aliceId.fp < bobId.fp
        ? [alice, bob, aliceId, bobId, aliceStorage, bobStorage]
        : [bob, alice, bobId, aliceId, bobStorage, aliceStorage];

    const p1 = await initMgr.encryptJson({
      recipientFingerprint: respId.fp,
      kind: "chat",
      payload: { text: "before restart" },
    });
    expect(p1.envelope.header.mode).toBe("ratchet");
    const r1 = await respMgr.decryptEnvelopeBytes(p1.cborBytes, initId.fp);
    expect(r1).not.toBeNull();

    // Simulate app restart with fresh SessionManager instances backed by same storage
    const silentLogger = createLogger("test", "silent");
    const init2 = new SessionManager({
      storage: initStore,
      localFingerprint: initId.fp,
      ed25519KeyPair: initId.ed,
      x25519KeyPair: initId.x,
      logger: silentLogger,
    });
    const resp2 = new SessionManager({
      storage: respStore,
      localFingerprint: respId.fp,
      ed25519KeyPair: respId.ed,
      x25519KeyPair: respId.x,
      logger: silentLogger,
    });
    expect(await init2.loadPersistedSessions()).toBe(1);
    expect(await resp2.loadPersistedSessions()).toBe(1);

    const p2 = await resp2.encryptJson({
      recipientFingerprint: initId.fp,
      kind: "chat",
      payload: { text: "after restart" },
    });
    expect(p2.envelope.header.mode).toBe("ratchet");
    const r2 = await init2.decryptEnvelopeBytes(p2.cborBytes, respId.fp);
    expect(r2).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(r2!.plaintext)).text).toBe(
      "after restart",
    );
  });

  it("should drop replayed envelopes, invalid signatures, and fingerprint mismatches", async () => {
    const pkt = await alice.encryptJson({
      recipientFingerprint: bobId.fp,
      kind: "chat",
      payload: { text: "authentic" },
    });

    // First delivery succeeds
    expect(
      await bob.decryptEnvelopeBytes(pkt.cborBytes, aliceId.fp),
    ).not.toBeNull();

    // Replay is dropped
    expect(
      await bob.decryptEnvelopeBytes(pkt.cborBytes, aliceId.fp),
    ).toBeNull();
    expect(bob.getMetrics().replayDropped).toBe(1);

    // Fingerprint mismatch is dropped
    expect(
      await bob.decryptEnvelopeBytes(pkt.cborBytes, malloryId.fp),
    ).toBeNull();
    expect(bob.getMetrics().fingerprintMismatch).toBe(1);

    // Tampered ciphertext is dropped
    const decoded = decodeSecureEnvelopeCbor(pkt.cborBytes);
    const badCt = new Uint8Array(decoded.ciphertext);
    badCt[0] = (badCt[0] ?? 0) ^ 0x01;
    const tamperedBytes = encodeSecureEnvelopeCbor({
      ...decoded,
      id: "fresh_id_for_tamper_test",
      ciphertext: badCt,
    });
    expect(
      await bob.decryptEnvelopeBytes(tamperedBytes, aliceId.fp),
    ).toBeNull();
    expect(bob.getMetrics().invalidSignature).toBe(1);

    // Garbage CBOR is dropped
    expect(
      await bob.decryptEnvelopeBytes(new Uint8Array([0xff, 0x01, 0x02])),
    ).toBeNull();
    expect(bob.getMetrics().invalidFormat).toBe(1);
  });

  it("should wrap WebRTC offer/answer/candidate signaling in signed SecureEnvelope and reject tampered SDP", async () => {
    const rtcFrames = [
      {
        rtcSignalType: "offer" as const,
        data: {
          type: "offer",
          sdp: "v=0\r\na=fingerprint:sha-256 11:22:33\r\n",
        },
      },
      {
        rtcSignalType: "answer" as const,
        data: {
          type: "answer",
          sdp: "v=0\r\na=fingerprint:sha-256 44:55:66\r\n",
        },
      },
      {
        rtcSignalType: "candidate" as const,
        data: {
          candidate: "candidate:1 1 UDP 2122252543 10.0.0.5 50000 typ host",
        },
      },
    ];

    for (const frame of rtcFrames) {
      const wrapped = await alice.encryptJson({
        recipientFingerprint: bobId.fp,
        kind: "call",
        payload: frame,
        forceSealedBox: true,
      });

      // No SDP/ICE plaintext in wire bytes
      const wireLatin1 = new TextDecoder("latin1").decode(wrapped.cborBytes);
      expect(wireLatin1).not.toContain("11:22:33");
      expect(wireLatin1).not.toContain("44:55:66");
      expect(wireLatin1).not.toContain("10.0.0.5");

      // Valid unwrap succeeds
      const opened = await bob.decryptEnvelopeBytes(
        wrapped.cborBytes,
        aliceId.fp,
      );
      expect(opened).not.toBeNull();
      expect(JSON.parse(new TextDecoder().decode(opened!.plaintext))).toEqual(
        frame,
      );

      // Tampering with ciphertext fails signature verification
      const env = decodeSecureEnvelopeCbor(wrapped.cborBytes);
      const bad = new Uint8Array(env.ciphertext);
      bad[0] = (bad[0] ?? 0) ^ 0xff;
      const tampered = encodeSecureEnvelopeCbor({
        ...env,
        id: `${env.id}_tampered`,
        ciphertext: bad,
      });
      expect(await bob.decryptEnvelopeBytes(tampered, aliceId.fp)).toBeNull();
    }
  });
});
