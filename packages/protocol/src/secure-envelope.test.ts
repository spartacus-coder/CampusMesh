import { describe, it, expect } from "vitest";
import {
  generateEd25519FromSeed,
  computeFingerprint,
  randomBytes,
} from "@campusmesh/crypto";
import {
  signSecureEnvelope,
  verifySecureEnvelope,
  encodeSecureEnvelopeCbor,
  decodeSecureEnvelopeCbor,
  secureEnvelopeToDebugJson,
  secureEnvelopeFromDebugJson,
  ReplayDedupeCache,
  encodeCbor,
  decodeCbor,
} from "./index";

describe("@campusmesh/protocol CBOR & SecureEnvelope v1", () => {
  it("should round-trip CBOR primitives and reject prototype pollution keys", () => {
    const sample = {
      a: 1,
      b: -42,
      c: "campusmesh",
      d: new Uint8Array([1, 2, 3, 255]),
      e: true,
      f: null,
      g: [1, "two", { nested: false }],
    };
    const encoded = encodeCbor(sample);
    const decoded = decodeCbor(encoded);
    expect(decoded).toEqual(sample);

    // Crafted map containing "__proto__"
    const bad = new Uint8Array([
      0xa1,
      0x69,
      ...new TextEncoder().encode("__proto__"),
      0x01,
    ]);
    expect(() => decodeCbor(bad)).toThrow(/forbidden map key/);
  });

  it("should sign, encode to CBOR, decode, and verify a SecureEnvelope", () => {
    const senderEd = generateEd25519FromSeed(randomBytes(32));
    const senderFp = computeFingerprint(senderEd.publicKey);
    const ciphertext = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);

    const env = signSecureEnvelope({
      id: "env_1",
      senderEdPk: senderEd.publicKey,
      senderEdSk: senderEd.privateKey,
      recipientFp: "deadbeef".repeat(8),
      ts: 1700000000000,
      kind: "chat",
      header: {
        mode: "sealed",
        epk: "aa".repeat(32),
        nonce: "bb".repeat(24),
      },
      ciphertext,
    });

    const cborBytes = encodeSecureEnvelopeCbor(env);
    const decoded = decodeSecureEnvelopeCbor(cborBytes);
    expect(decoded).toEqual(env);

    const check = verifySecureEnvelope(decoded, senderFp);
    expect(check).toEqual({ ok: true, senderFingerprint: senderFp });

    // JSON debug form round-trip
    const debugJson = secureEnvelopeToDebugJson(env);
    const fromJson = secureEnvelopeFromDebugJson(debugJson);
    expect(verifySecureEnvelope(fromJson, senderFp)).toEqual({
      ok: true,
      senderFingerprint: senderFp,
    });
  });

  it("should reject tampered fields, wrong key, and fingerprint mismatch", () => {
    const aliceEd = generateEd25519FromSeed(randomBytes(32));
    const malloryEd = generateEd25519FromSeed(randomBytes(32));
    const aliceFp = computeFingerprint(aliceEd.publicKey);
    const malloryFp = computeFingerprint(malloryEd.publicKey);

    const env = signSecureEnvelope({
      id: "env_tamper",
      senderEdPk: aliceEd.publicKey,
      senderEdSk: aliceEd.privateKey,
      recipientFp: "cafe".repeat(16),
      kind: "call",
      header: {
        mode: "sealed",
        epk: "11".repeat(32),
        nonce: "22".repeat(24),
      },
      ciphertext: new Uint8Array([1, 2, 3, 4]),
    });

    // Tamper ciphertext
    const badCt = new Uint8Array(env.ciphertext);
    badCt[0] = 0xff;
    expect(
      verifySecureEnvelope({ ...env, ciphertext: badCt }, aliceFp),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    // Tamper timestamp
    expect(verifySecureEnvelope({ ...env, ts: env.ts + 1 }, aliceFp)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    // Wrong claimed fingerprint
    expect(verifySecureEnvelope(env, malloryFp)).toEqual({
      ok: false,
      reason: "fingerprint_mismatch",
    });

    // Swap public key to Mallory's
    expect(
      verifySecureEnvelope({ ...env, senderEdPk: malloryEd.publicKey }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("should deduplicate replayed envelope IDs", () => {
    const cache = new ReplayDedupeCache(2, 10_000);
    expect(cache.hasOrRecord("a", 100)).toBe(false);
    expect(cache.hasOrRecord("a", 200)).toBe(true);
    expect(cache.hasOrRecord("b", 300)).toBe(false);
    expect(cache.hasOrRecord("c", 400)).toBe(false); // evicts "a"
    expect(cache.hasOrRecord("a", 500)).toBe(false);
  });
});
