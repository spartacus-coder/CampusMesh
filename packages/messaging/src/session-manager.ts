/**
 * CampusMesh E2EE SessionManager
 *
 * Pure TypeScript (hexagonal core — no window/document/navigator).
 * Manages:
 * - X3DH-style X25519 Double Ratchet session setup from identity keys exchanged in QR/invite links
 * - Ephemeral X25519 + XChaCha20-Poly1305 sealed boxes for first-contact messages
 * - SecureEnvelope v1 signing, Ed25519 verification, sha256(senderEdPk)===fp binding
 * - CBOR encoding/decoding and replay protection (bounded ID cache)
 * - Ratchet state persistence via IStoragePort
 * - Rejection/drop counters for observability
 */

import {
  DoubleRatchetSession,
  computeFingerprint,
  deriveInitialRootKey,
  isRatchetInitiator,
  sealBox,
  openSealedBox,
  bytesToHex,
  hexToBytes,
  type Ed25519KeyPair,
  type X25519KeyPair,
  type SerializedRatchetState,
} from "@campusmesh/crypto";
import {
  computeEnvelopeAad,
  createRatchetHeader,
  toCryptoRatchetHeader,
  signSecureEnvelope,
  verifySecureEnvelope,
  encodeSecureEnvelopeCbor,
  decodeSecureEnvelopeCbor,
  ReplayDedupeCache,
  type SecureEnvelope,
} from "@campusmesh/protocol";
import type {
  CryptoDropMetrics,
  SecureEnvelopeKind,
} from "@campusmesh/shared-types";
import type { IStoragePort } from "@campusmesh/storage";
import { createLogger, type Logger } from "./logger";

export interface PeerIdentityKeys {
  fingerprint: string;
  ed25519PublicKey: Uint8Array; // 32 bytes
  x25519PublicKey: Uint8Array; // 32 bytes
}

export interface SessionManagerOptions {
  storage: IStoragePort;
  localFingerprint: string;
  ed25519KeyPair: Ed25519KeyPair;
  x25519KeyPair: X25519KeyPair;
  logger?: Logger;
  replayCacheSize?: number;
}

export interface DecryptedEnvelopeResult {
  envelope: SecureEnvelope;
  senderFingerprint: string;
  senderEd25519PublicKey: Uint8Array;
  kind: SecureEnvelopeKind;
  plaintext: Uint8Array;
}

const textEncoder = new TextEncoder();

export class SessionManager {
  private storage: IStoragePort;
  private localFingerprint: string;
  private ed25519KeyPair: Ed25519KeyPair;
  private x25519KeyPair: X25519KeyPair;
  private logger: Logger;
  private replayCache: ReplayDedupeCache;

  private sessions = new Map<string, DoubleRatchetSession>();
  private peerKeys = new Map<string, PeerIdentityKeys>();
  private metrics: CryptoDropMetrics = {
    invalidFormat: 0,
    invalidSignature: 0,
    fingerprintMismatch: 0,
    replayDropped: 0,
    decryptionFailed: 0,
    untrustedPlaintextDropped: 0,
  };

  constructor(options: SessionManagerOptions) {
    this.storage = options.storage;
    this.localFingerprint = options.localFingerprint;
    this.ed25519KeyPair = options.ed25519KeyPair;
    this.x25519KeyPair = options.x25519KeyPair;
    this.logger = options.logger ?? createLogger("SessionManager");
    this.replayCache = new ReplayDedupeCache(options.replayCacheSize ?? 2048);
  }

  public getMetrics(): CryptoDropMetrics {
    return { ...this.metrics };
  }

  public recordUntrustedPlaintextDrop(context: string): void {
    this.metrics.untrustedPlaintextDropped += 1;
    this.logger.warn(`Dropped untrusted plaintext frame (${context})`);
  }

  public registerPeerKeys(peer: PeerIdentityKeys): void {
    const derived = computeFingerprint(peer.ed25519PublicKey);
    if (derived !== peer.fingerprint) {
      this.metrics.fingerprintMismatch += 1;
      throw new Error(
        `Peer key registration failed: sha256(edPk) ${derived} !== ${peer.fingerprint}`,
      );
    }
    this.peerKeys.set(peer.fingerprint, peer);
  }

  public getPeerKeys(fingerprint: string): PeerIdentityKeys | undefined {
    return this.peerKeys.get(fingerprint);
  }

  /**
   * Loads persisted Double Ratchet sessions from IStoragePort.
   */
  public async loadPersistedSessions(): Promise<number> {
    const records = await this.storage.getAllRatchetSessions();
    let loaded = 0;
    for (const rec of records) {
      try {
        const parsed = JSON.parse(rec.stateJson) as SerializedRatchetState;
        const session = DoubleRatchetSession.deserialize(parsed);
        this.sessions.set(rec.peerFingerprint, session);
        if (rec.peerEd25519PublicKey && rec.peerX25519PublicKey) {
          this.peerKeys.set(rec.peerFingerprint, {
            fingerprint: rec.peerFingerprint,
            ed25519PublicKey: hexToBytes(rec.peerEd25519PublicKey),
            x25519PublicKey: hexToBytes(rec.peerX25519PublicKey),
          });
        }
        loaded += 1;
      } catch (err) {
        this.logger.warn(
          `Failed restoring ratchet session for ${rec.peerFingerprint}`,
          err,
        );
      }
    }
    return loaded;
  }

  private async persistSession(
    peerFp: string,
    session: DoubleRatchetSession,
  ): Promise<void> {
    const peer = this.peerKeys.get(peerFp);
    await this.storage.saveRatchetSession({
      peerFingerprint: peerFp,
      peerEd25519PublicKey: peer ? bytesToHex(peer.ed25519PublicKey) : "",
      peerX25519PublicKey: peer ? bytesToHex(peer.x25519PublicKey) : "",
      stateJson: JSON.stringify(session.serialize()),
      updatedAt: Date.now(),
    });
  }

  /**
   * Ensures a Double Ratchet session exists for a peer with known X25519 identity key.
   */
  public async ensureRatchetSession(
    peerFingerprint: string,
  ): Promise<DoubleRatchetSession | null> {
    const existing = this.sessions.get(peerFingerprint);
    if (existing) return existing;

    const peer = this.peerKeys.get(peerFingerprint);
    if (!peer) return null;

    // Check storage first
    const persisted = await this.storage.getRatchetSession(peerFingerprint);
    if (persisted) {
      try {
        const session = DoubleRatchetSession.deserialize(
          JSON.parse(persisted.stateJson) as SerializedRatchetState,
        );
        this.sessions.set(peerFingerprint, session);
        return session;
      } catch (err) {
        this.logger.warn(
          `Corrupted persisted ratchet session for ${peerFingerprint}; re-initializing`,
          err,
        );
      }
    }

    const rootKey = deriveInitialRootKey(
      this.x25519KeyPair.privateKey,
      this.x25519KeyPair.publicKey,
      peer.x25519PublicKey,
    );
    const alice = isRatchetInitiator(this.localFingerprint, peerFingerprint);
    const localDh: X25519KeyPair = {
      publicKey: new Uint8Array(this.x25519KeyPair.publicKey),
      privateKey: new Uint8Array(this.x25519KeyPair.privateKey),
    };

    const session = alice
      ? new DoubleRatchetSession(rootKey, localDh, peer.x25519PublicKey, true)
      : new DoubleRatchetSession(rootKey, localDh, undefined, false);
    rootKey.fill(0);

    this.sessions.set(peerFingerprint, session);
    await this.persistSession(peerFingerprint, session);
    return session;
  }

  /**
   * Encrypts and signs a plaintext payload into a SecureEnvelope v1 and encodes as CBOR.
   * Uses Double Ratchet if a session exists (or can be initialized and we can encrypt on it);
   * falls back to X25519 sealed box for first-contact or non-chat control/call signals.
   */
  public async encryptEnvelope(params: {
    id?: string;
    recipientFingerprint: string;
    kind: SecureEnvelopeKind;
    plaintext: Uint8Array;
    ts?: number;
    forceSealedBox?: boolean;
  }): Promise<{ envelope: SecureEnvelope; cborBytes: Uint8Array }> {
    const peer = this.peerKeys.get(params.recipientFingerprint);
    if (!peer) {
      throw new Error(
        `Cannot encrypt to ${params.recipientFingerprint}: peer public keys unknown`,
      );
    }

    const id =
      params.id ??
      `se_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
    const ts = params.ts ?? Date.now();
    const aad = computeEnvelopeAad({
      v: 1,
      id,
      senderEdPk: this.ed25519KeyPair.publicKey,
      recipientFp: params.recipientFingerprint,
      ts,
      kind: params.kind,
    });

    // For chat/ack/dtn, prefer Double Ratchet; for call/file-meta or first contact as responder, use sealed box
    let envelope: SecureEnvelope | null = null;
    if (!params.forceSealedBox && params.kind !== "call") {
      const session = await this.ensureRatchetSession(
        params.recipientFingerprint,
      );
      if (session) {
        try {
          const encrypted = await session.encrypt(params.plaintext, aad);
          await this.persistSession(params.recipientFingerprint, session);
          envelope = signSecureEnvelope({
            id,
            senderEdPk: this.ed25519KeyPair.publicKey,
            senderEdSk: this.ed25519KeyPair.privateKey,
            recipientFp: params.recipientFingerprint,
            ts,
            kind: params.kind,
            header: createRatchetHeader(encrypted.header),
            ciphertext: hexToBytes(encrypted.ciphertext),
            iv: hexToBytes(encrypted.iv),
          });
        } catch {
          // Responder before receiving initiator's first ratchet message has no remote DH key yet:
          // use sealed box for this first-contact packet.
          envelope = null;
        }
      }
    }

    if (!envelope) {
      const box = sealBox(params.plaintext, peer.x25519PublicKey, aad);
      envelope = signSecureEnvelope({
        id,
        senderEdPk: this.ed25519KeyPair.publicKey,
        senderEdSk: this.ed25519KeyPair.privateKey,
        recipientFp: params.recipientFingerprint,
        ts,
        kind: params.kind,
        header: {
          mode: "sealed",
          epk: bytesToHex(box.ephemeralPublicKey),
          nonce: bytesToHex(box.nonce),
        },
        ciphertext: box.ciphertext,
      });
    }

    return {
      envelope,
      cborBytes: encodeSecureEnvelopeCbor(envelope),
    };
  }

  /**
   * Convenience wrapper for encrypting a JSON object into CBOR SecureEnvelope bytes.
   */
  public async encryptJson(params: {
    id?: string;
    recipientFingerprint: string;
    kind: SecureEnvelopeKind;
    payload: unknown;
    ts?: number;
    forceSealedBox?: boolean;
  }): Promise<{ envelope: SecureEnvelope; cborBytes: Uint8Array }> {
    return this.encryptEnvelope({
      ...params,
      plaintext: textEncoder.encode(JSON.stringify(params.payload)),
    });
  }

  /**
   * Decodes, verifies signature & fingerprint binding, checks replay cache, and decrypts
   * incoming CBOR SecureEnvelope bytes. Returns null and increments drop counter on any failure.
   */
  public async decryptEnvelopeBytes(
    cborBytes: Uint8Array,
    claimedSenderFingerprint?: string,
  ): Promise<DecryptedEnvelopeResult | null> {
    let envelope: SecureEnvelope;
    try {
      envelope = decodeSecureEnvelopeCbor(cborBytes);
    } catch (err) {
      this.metrics.invalidFormat += 1;
      this.logger.warn("Dropped malformed SecureEnvelope CBOR bytes", err);
      return null;
    }

    return this.decryptEnvelope(envelope, claimedSenderFingerprint);
  }

  public async decryptEnvelope(
    envelope: SecureEnvelope,
    claimedSenderFingerprint?: string,
  ): Promise<DecryptedEnvelopeResult | null> {
    // 1. Verify Ed25519 signature + sha256(senderEdPk) === claimedSenderFingerprint
    const verifyRes = verifySecureEnvelope(envelope, claimedSenderFingerprint);
    if (!verifyRes.ok) {
      if (verifyRes.reason === "invalid_format") {
        this.metrics.invalidFormat += 1;
      } else if (verifyRes.reason === "fingerprint_mismatch") {
        this.metrics.fingerprintMismatch += 1;
      } else {
        this.metrics.invalidSignature += 1;
      }
      this.logger.warn(
        `Dropped SecureEnvelope ${envelope.id}: ${verifyRes.reason}`,
      );
      return null;
    }

    // 2. Ensure this envelope is actually addressed to us
    if (envelope.recipientFp !== this.localFingerprint) {
      this.metrics.decryptionFailed += 1;
      this.logger.warn(
        `Dropped SecureEnvelope ${envelope.id}: recipientFp mismatch`,
      );
      return null;
    }

    // 3. Replay / duplicate protection
    if (this.replayCache.hasOrRecord(envelope.id)) {
      this.metrics.replayDropped += 1;
      this.logger.debug(`Dropped duplicate/replayed envelope ${envelope.id}`);
      return null;
    }

    const aad = computeEnvelopeAad({
      v: envelope.v,
      id: envelope.id,
      senderEdPk: envelope.senderEdPk,
      recipientFp: envelope.recipientFp,
      ts: envelope.ts,
      kind: envelope.kind,
    });

    try {
      let plaintext: Uint8Array;

      if (envelope.header.mode === "sealed") {
        plaintext = openSealedBox(
          {
            ephemeralPublicKey: hexToBytes(envelope.header.epk),
            nonce: hexToBytes(envelope.header.nonce),
            ciphertext: envelope.ciphertext,
          },
          this.x25519KeyPair.privateKey,
          this.x25519KeyPair.publicKey,
          aad,
        );
      } else {
        if (!envelope.iv) {
          this.metrics.invalidFormat += 1;
          return null;
        }
        const session = await this.ensureRatchetSession(
          verifyRes.senderFingerprint,
        );
        if (!session) {
          this.metrics.decryptionFailed += 1;
          this.logger.warn(
            `Dropped ratchet envelope ${envelope.id}: no session/keys for ${verifyRes.senderFingerprint}`,
          );
          return null;
        }
        plaintext = await session.decrypt(
          {
            header: toCryptoRatchetHeader(envelope.header),
            ciphertext: bytesToHex(envelope.ciphertext),
            iv: bytesToHex(envelope.iv),
          },
          aad,
        );
        await this.persistSession(verifyRes.senderFingerprint, session);
      }

      return {
        envelope,
        senderFingerprint: verifyRes.senderFingerprint,
        senderEd25519PublicKey: envelope.senderEdPk,
        kind: envelope.kind,
        plaintext,
      };
    } catch (err) {
      this.metrics.decryptionFailed += 1;
      this.logger.warn(`Decryption failed for envelope ${envelope.id}`, err);
      return null;
    }
  }

  /**
   * Zeros all in-memory ratchet sessions on vault lock.
   */
  public clearInMemoryKeys(): void {
    for (const session of this.sessions.values()) {
      session.zeroize();
    }
    this.sessions.clear();
  }
}
