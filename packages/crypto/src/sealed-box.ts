/**
 * Sealed Box & X3DH-style Initial Key Agreement
 *
 * Uses ephemeral X25519 + HKDF-SHA256 + XChaCha20-Poly1305 (@noble/ciphers, MIT)
 * for first-contact encrypted payloads before a Double Ratchet session exists.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { generateX25519FromSeed, computeX25519SharedSecret } from "./x25519";

const SEALED_BOX_INFO = new TextEncoder().encode("CampusMesh-SealedBox-v1");
const X3DH_INIT_INFO = new TextEncoder().encode("CampusMesh-X3DH-RootKey-v1");

export interface SealedBoxPayload {
  ephemeralPublicKey: Uint8Array; // 32 bytes X25519
  nonce: Uint8Array; // 24 bytes XChaCha20 nonce
  ciphertext: Uint8Array; // ciphertext + 16-byte Poly1305 tag
}

function deriveSealedBoxKey(
  sharedSecret: Uint8Array,
  ephemeralPub: Uint8Array,
  recipientPub: Uint8Array,
): Uint8Array {
  const salt = new Uint8Array(
    ephemeralPub.byteLength + recipientPub.byteLength,
  );
  salt.set(ephemeralPub, 0);
  salt.set(recipientPub, ephemeralPub.byteLength);
  return hkdf(sha256, sharedSecret, salt, SEALED_BOX_INFO, 32);
}

/**
 * Encrypts plaintext to a recipient's X25519 public key using an ephemeral keypair.
 */
export function sealBox(
  plaintext: Uint8Array,
  recipientX25519PublicKey: Uint8Array,
  associatedData?: Uint8Array,
): SealedBoxPayload {
  const ephSeed = randomBytes(32);
  const eph = generateX25519FromSeed(ephSeed);
  ephSeed.fill(0);

  const shared = computeX25519SharedSecret(
    eph.privateKey,
    recipientX25519PublicKey,
  );
  const key = deriveSealedBoxKey(
    shared,
    eph.publicKey,
    recipientX25519PublicKey,
  );
  eph.privateKey.fill(0);
  shared.fill(0);

  const nonce = randomBytes(24);
  const cipher = xchacha20poly1305(key, nonce, associatedData);
  const ciphertext = cipher.encrypt(plaintext);
  key.fill(0);

  return {
    ephemeralPublicKey: eph.publicKey,
    nonce,
    ciphertext,
  };
}

/**
 * Decrypts a sealed box using the recipient's X25519 private and public keys.
 */
export function openSealedBox(
  box: SealedBoxPayload,
  recipientX25519PrivateKey: Uint8Array,
  recipientX25519PublicKey: Uint8Array,
  associatedData?: Uint8Array,
): Uint8Array {
  if (box.ephemeralPublicKey.byteLength !== 32) {
    throw new Error("Invalid sealed box ephemeral public key length");
  }
  if (box.nonce.byteLength !== 24) {
    throw new Error("Invalid sealed box nonce length");
  }

  const shared = computeX25519SharedSecret(
    recipientX25519PrivateKey,
    box.ephemeralPublicKey,
  );
  const key = deriveSealedBoxKey(
    shared,
    box.ephemeralPublicKey,
    recipientX25519PublicKey,
  );
  shared.fill(0);

  try {
    const cipher = xchacha20poly1305(key, box.nonce, associatedData);
    return cipher.decrypt(box.ciphertext);
  } catch {
    throw new Error(
      "Sealed box decryption failed: invalid key or tampered data",
    );
  } finally {
    key.fill(0);
  }
}

/**
 * Derives a symmetric 32-byte Double Ratchet initial root key using static X25519 DH
 * between two identity keys exchanged in QR/invite links, with a domain-separated salt.
 * Both peers derive the exact same root key regardless of call order.
 */
export function deriveInitialRootKey(
  localX25519PrivateKey: Uint8Array,
  localX25519PublicKey: Uint8Array,
  remoteX25519PublicKey: Uint8Array,
): Uint8Array {
  const shared = computeX25519SharedSecret(
    localX25519PrivateKey,
    remoteX25519PublicKey,
  );
  // Sort public keys lexicographically so salt is identical on both sides
  let localFirst = true;
  for (
    let i = 0;
    i < Math.min(localX25519PublicKey.length, remoteX25519PublicKey.length);
    i++
  ) {
    const a = localX25519PublicKey[i] ?? 0;
    const b = remoteX25519PublicKey[i] ?? 0;
    if (a !== b) {
      localFirst = a < b;
      break;
    }
  }
  const salt = new Uint8Array(
    localX25519PublicKey.byteLength + remoteX25519PublicKey.byteLength,
  );
  if (localFirst) {
    salt.set(localX25519PublicKey, 0);
    salt.set(remoteX25519PublicKey, localX25519PublicKey.byteLength);
  } else {
    salt.set(remoteX25519PublicKey, 0);
    salt.set(localX25519PublicKey, remoteX25519PublicKey.byteLength);
  }

  const rootKey = hkdf(sha256, shared, salt, X3DH_INIT_INFO, 32);
  shared.fill(0);
  return rootKey;
}

/**
 * Deterministic role tie-breaker: returns true if localFingerprint should act as
 * the initiator ("Alice") in the initial Double Ratchet session.
 */
export function isRatchetInitiator(
  localFingerprint: string,
  remoteFingerprint: string,
): boolean {
  return localFingerprint < remoteFingerprint;
}
