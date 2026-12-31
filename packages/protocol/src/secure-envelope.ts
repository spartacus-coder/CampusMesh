/**
 * CampusMesh SecureEnvelope v1
 *
 * Canonical CBOR-encoded, Ed25519-signed, E2EE envelope carried over all transports
 * (WebRTC DataChannels, LAN TCP, Wi-Fi Direct, BLE, Hyperswarm, Cloudflare, DTN, LoRa).
 */

import type { SecureEnvelopeKind } from "@campusmesh/shared-types";
import {
  signMessage,
  verifySignature,
  computeFingerprint,
  bytesToHex,
  hexToBytes,
  type RatchetHeader,
} from "@campusmesh/crypto";
import { encodeCbor, decodeCbor, type CborValue } from "./cbor";

export interface RatchetEnvelopeHeader {
  mode: "ratchet";
  dh: string; // hex 32-byte X25519 public key
  pn: number;
  n: number;
}

export interface SealedEnvelopeHeader {
  mode: "sealed";
  epk: string; // hex 32-byte ephemeral X25519 public key
  nonce: string; // hex 24-byte XChaCha20 nonce
}

export type SecureEnvelopeHeader = RatchetEnvelopeHeader | SealedEnvelopeHeader;

export interface SecureEnvelope {
  v: 1;
  id: string;
  senderEdPk: Uint8Array; // 32-byte Ed25519 public key
  recipientFp: string; // SHA-256 hex fingerprint (or group id for group envelopes)
  ts: number;
  kind: SecureEnvelopeKind;
  header: SecureEnvelopeHeader;
  ciphertext: Uint8Array;
  iv?: Uint8Array | undefined; // 12-byte IV when mode === "ratchet" (AES-GCM)
  sig: Uint8Array; // 64-byte Ed25519 signature over canonical CBOR of all fields above
}

export interface SecureEnvelopeDebugJson {
  v: 1;
  id: string;
  senderEdPk: string;
  recipientFp: string;
  ts: number;
  kind: SecureEnvelopeKind;
  header: SecureEnvelopeHeader;
  ciphertext: string;
  iv?: string | undefined;
  sig: string;
}

const VALID_KINDS = new Set<SecureEnvelopeKind>([
  "chat",
  "ack",
  "call",
  "file-meta",
  "group",
  "dtn",
]);

function headerToCbor(header: SecureEnvelopeHeader): {
  [key: string]: CborValue;
} {
  if (header.mode === "ratchet") {
    return {
      mode: "ratchet",
      dh: header.dh,
      pn: header.pn,
      n: header.n,
    };
  }
  return {
    mode: "sealed",
    epk: header.epk,
    nonce: header.nonce,
  };
}

function unsignedToCborMap(env: Omit<SecureEnvelope, "sig">): {
  [key: string]: CborValue;
} {
  const map: { [key: string]: CborValue } = {
    v: env.v,
    id: env.id,
    senderEdPk: env.senderEdPk,
    recipientFp: env.recipientFp,
    ts: env.ts,
    kind: env.kind,
    header: headerToCbor(env.header),
    ciphertext: env.ciphertext,
  };
  if (env.iv !== undefined) {
    map["iv"] = env.iv;
  }
  return map;
}

/**
 * Computes canonical associated data bytes (all immutable metadata except ciphertext/sig)
 * suitable for binding AEAD decryption to envelope identity and sender/recipient.
 */
export function computeEnvelopeAad(params: {
  v: 1;
  id: string;
  senderEdPk: Uint8Array;
  recipientFp: string;
  ts: number;
  kind: SecureEnvelopeKind;
}): Uint8Array {
  return encodeCbor({
    v: params.v,
    id: params.id,
    senderEdPk: params.senderEdPk,
    recipientFp: params.recipientFp,
    ts: params.ts,
    kind: params.kind,
  });
}

export function createRatchetHeader(h: RatchetHeader): RatchetEnvelopeHeader {
  return {
    mode: "ratchet",
    dh: h.dhPublicKey,
    pn: h.previousChainLength,
    n: h.messageIndex,
  };
}

export function toCryptoRatchetHeader(h: RatchetEnvelopeHeader): RatchetHeader {
  return {
    dhPublicKey: h.dh,
    previousChainLength: h.pn,
    messageIndex: h.n,
  };
}

export function signSecureEnvelope(params: {
  id: string;
  senderEdPk: Uint8Array;
  senderEdSk: Uint8Array;
  recipientFp: string;
  ts?: number | undefined;
  kind: SecureEnvelopeKind;
  header: SecureEnvelopeHeader;
  ciphertext: Uint8Array;
  iv?: Uint8Array | undefined;
}): SecureEnvelope {
  const unsigned: Omit<SecureEnvelope, "sig"> = {
    v: 1,
    id: params.id,
    senderEdPk: params.senderEdPk,
    recipientFp: params.recipientFp,
    ts: params.ts ?? Date.now(),
    kind: params.kind,
    header: params.header,
    ciphertext: params.ciphertext,
    ...(params.iv !== undefined ? { iv: params.iv } : {}),
  };

  const payloadToSign = encodeCbor(unsignedToCborMap(unsigned));
  const sig = signMessage(payloadToSign, params.senderEdSk);
  return {
    ...unsigned,
    sig,
  };
}

export type SecureEnvelopeVerifyResult =
  | { ok: true; senderFingerprint: string }
  | {
      ok: false;
      reason: "invalid_format" | "invalid_signature" | "fingerprint_mismatch";
    };

/**
 * Verifies Ed25519 signature over all fields and optionally checks that
 * sha256(senderEdPk) matches a claimed sender fingerprint.
 */
export function verifySecureEnvelope(
  env: SecureEnvelope,
  claimedSenderFingerprint?: string,
): SecureEnvelopeVerifyResult {
  if (
    !env ||
    env.v !== 1 ||
    !env.id ||
    !(env.senderEdPk instanceof Uint8Array) ||
    env.senderEdPk.byteLength !== 32 ||
    !(env.sig instanceof Uint8Array) ||
    env.sig.byteLength !== 64 ||
    !(env.ciphertext instanceof Uint8Array) ||
    !VALID_KINDS.has(env.kind)
  ) {
    return { ok: false, reason: "invalid_format" };
  }

  const derivedFp = computeFingerprint(env.senderEdPk);
  if (claimedSenderFingerprint && derivedFp !== claimedSenderFingerprint) {
    return { ok: false, reason: "fingerprint_mismatch" };
  }

  const unsigned: Omit<SecureEnvelope, "sig"> = {
    v: env.v,
    id: env.id,
    senderEdPk: env.senderEdPk,
    recipientFp: env.recipientFp,
    ts: env.ts,
    kind: env.kind,
    header: env.header,
    ciphertext: env.ciphertext,
    ...(env.iv !== undefined ? { iv: env.iv } : {}),
  };

  const signedBytes = encodeCbor(unsignedToCborMap(unsigned));
  const valid = verifySignature(env.sig, signedBytes, env.senderEdPk);
  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }

  return { ok: true, senderFingerprint: derivedFp };
}

export function encodeSecureEnvelopeCbor(env: SecureEnvelope): Uint8Array {
  const map = unsignedToCborMap(env);
  map["sig"] = env.sig;
  return encodeCbor(map);
}

function parseHeader(raw: unknown): SecureEnvelopeHeader {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("SecureEnvelope header must be an object");
  }
  const h = raw as Record<string, unknown>;
  if (h["mode"] === "ratchet") {
    if (
      typeof h["dh"] !== "string" ||
      typeof h["pn"] !== "number" ||
      typeof h["n"] !== "number"
    ) {
      throw new Error("Invalid ratchet header fields");
    }
    return { mode: "ratchet", dh: h["dh"], pn: h["pn"], n: h["n"] };
  }
  if (h["mode"] === "sealed") {
    if (typeof h["epk"] !== "string" || typeof h["nonce"] !== "string") {
      throw new Error("Invalid sealed header fields");
    }
    return { mode: "sealed", epk: h["epk"], nonce: h["nonce"] };
  }
  throw new Error("Unknown SecureEnvelope header mode");
}

export function decodeSecureEnvelopeCbor(bytes: Uint8Array): SecureEnvelope {
  const decoded = decodeCbor(bytes);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
    throw new Error("SecureEnvelope CBOR root must be a map");
  }
  const m = decoded as Record<string, unknown>;
  if (m["v"] !== 1) {
    throw new Error(`Unsupported SecureEnvelope version: ${String(m["v"])}`);
  }
  const kind = m["kind"];
  if (
    typeof kind !== "string" ||
    !VALID_KINDS.has(kind as SecureEnvelopeKind)
  ) {
    throw new Error(`Invalid SecureEnvelope kind: ${String(kind)}`);
  }
  if (
    typeof m["id"] !== "string" ||
    !(m["senderEdPk"] instanceof Uint8Array) ||
    typeof m["recipientFp"] !== "string" ||
    typeof m["ts"] !== "number" ||
    !(m["ciphertext"] instanceof Uint8Array) ||
    !(m["sig"] instanceof Uint8Array)
  ) {
    throw new Error("SecureEnvelope CBOR missing or invalid required fields");
  }

  const ivVal = m["iv"];
  if (ivVal !== undefined && !(ivVal instanceof Uint8Array)) {
    throw new Error("SecureEnvelope iv must be Uint8Array");
  }

  return {
    v: 1,
    id: m["id"],
    senderEdPk: m["senderEdPk"],
    recipientFp: m["recipientFp"],
    ts: m["ts"],
    kind: kind as SecureEnvelopeKind,
    header: parseHeader(m["header"]),
    ciphertext: m["ciphertext"],
    ...(ivVal !== undefined ? { iv: ivVal } : {}),
    sig: m["sig"],
  };
}

/**
 * Debug / JSON-transport representation for logs or text-only signaling frames.
 */
export function secureEnvelopeToDebugJson(
  env: SecureEnvelope,
): SecureEnvelopeDebugJson {
  return {
    v: env.v,
    id: env.id,
    senderEdPk: bytesToHex(env.senderEdPk),
    recipientFp: env.recipientFp,
    ts: env.ts,
    kind: env.kind,
    header: env.header,
    ciphertext: bytesToHex(env.ciphertext),
    ...(env.iv !== undefined ? { iv: bytesToHex(env.iv) } : {}),
    sig: bytesToHex(env.sig),
  };
}

export function secureEnvelopeFromDebugJson(raw: unknown): SecureEnvelope {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid SecureEnvelope JSON");
  }
  const m = raw as Record<string, unknown>;
  if (
    m["v"] !== 1 ||
    typeof m["id"] !== "string" ||
    typeof m["senderEdPk"] !== "string" ||
    typeof m["recipientFp"] !== "string" ||
    typeof m["ts"] !== "number" ||
    typeof m["kind"] !== "string" ||
    !VALID_KINDS.has(m["kind"] as SecureEnvelopeKind) ||
    typeof m["ciphertext"] !== "string" ||
    typeof m["sig"] !== "string"
  ) {
    throw new Error("Invalid SecureEnvelope JSON schema");
  }
  const ivStr = m["iv"];
  return {
    v: 1,
    id: m["id"],
    senderEdPk: hexToBytes(m["senderEdPk"]),
    recipientFp: m["recipientFp"],
    ts: m["ts"],
    kind: m["kind"] as SecureEnvelopeKind,
    header: parseHeader(m["header"]),
    ciphertext: hexToBytes(m["ciphertext"]),
    ...(typeof ivStr === "string" ? { iv: hexToBytes(ivStr) } : {}),
    sig: hexToBytes(m["sig"]),
  };
}

/**
 * Bounded LRU-style replay deduplication cache keyed by envelope ID.
 */
export class ReplayDedupeCache {
  private seen = new Map<string, number>();

  constructor(
    private maxEntries = 2048,
    private ttlMs = 7 * 24 * 60 * 60 * 1000,
  ) {}

  /**
   * Returns true if the envelope ID has already been seen (replay/duplicate).
   * Otherwise records it and returns false.
   */
  hasOrRecord(id: string, now = Date.now()): boolean {
    const existing = this.seen.get(id);
    if (existing !== undefined && now - existing < this.ttlMs) {
      return true;
    }
    this.seen.set(id, now);
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    return false;
  }

  size(): number {
    return this.seen.size;
  }

  clear(): void {
    this.seen.clear();
  }
}
