import { describe, it, expect } from "vitest";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  generateX25519FromSeed,
  sealBox,
  openSealedBox,
  deriveInitialRootKey,
  DoubleRatchetSession,
} from "./index";

describe("@campusmesh/crypto SealedBox & Ratchet Persistence", () => {
  it("should encrypt and decrypt a sealed box with XChaCha20-Poly1305", () => {
    const bob = generateX25519FromSeed(randomBytes(32));
    const plaintext = new TextEncoder().encode("first contact secret");
    const aad = new TextEncoder().encode("envelope-id-1");

    const box = sealBox(plaintext, bob.publicKey, aad);
    expect(box.ciphertext).not.toEqual(plaintext);
    expect(box.nonce).toHaveLength(24);
    expect(box.ephemeralPublicKey).toHaveLength(32);

    const opened = openSealedBox(box, bob.privateKey, bob.publicKey, aad);
    expect(new TextDecoder().decode(opened)).toBe("first contact secret");
  });

  it("should reject wrong key, tampered ciphertext, or mismatched AAD in sealed box", () => {
    const bob = generateX25519FromSeed(randomBytes(32));
    const eve = generateX25519FromSeed(randomBytes(32));
    const plaintext = new TextEncoder().encode("top secret");
    const aad = new TextEncoder().encode("aad-1");

    const box = sealBox(plaintext, bob.publicKey, aad);

    expect(() =>
      openSealedBox(box, eve.privateKey, eve.publicKey, aad),
    ).toThrow();

    expect(() =>
      openSealedBox(
        box,
        bob.privateKey,
        bob.publicKey,
        new TextEncoder().encode("aad-wrong"),
      ),
    ).toThrow();

    const tampered = new Uint8Array(box.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    expect(() =>
      openSealedBox(
        { ...box, ciphertext: tampered },
        bob.privateKey,
        bob.publicKey,
        aad,
      ),
    ).toThrow();
  });

  it("should derive identical initial root keys for both peers", () => {
    const alice = generateX25519FromSeed(randomBytes(32));
    const bob = generateX25519FromSeed(randomBytes(32));

    const rootA = deriveInitialRootKey(
      alice.privateKey,
      alice.publicKey,
      bob.publicKey,
    );
    const rootB = deriveInitialRootKey(
      bob.privateKey,
      bob.publicKey,
      alice.publicKey,
    );
    expect(rootA).toEqual(rootB);
  });

  it("should persist and restore DoubleRatchetSession state across turns", async () => {
    const aliceId = generateX25519FromSeed(randomBytes(32));
    const bobId = generateX25519FromSeed(randomBytes(32));
    const rootKey = deriveInitialRootKey(
      aliceId.privateKey,
      aliceId.publicKey,
      bobId.publicKey,
    );

    let alice = new DoubleRatchetSession(
      rootKey,
      aliceId,
      bobId.publicKey,
      true,
    );
    let bob = new DoubleRatchetSession(rootKey, bobId, undefined, false);

    const enc1 = await alice.encrypt(new TextEncoder().encode("msg 1"));
    const dec1 = await bob.decrypt(enc1);
    expect(new TextDecoder().decode(dec1)).toBe("msg 1");

    // Serialize and restore both sessions
    alice = DoubleRatchetSession.deserialize(alice.serialize());
    bob = DoubleRatchetSession.deserialize(bob.serialize());

    const enc2 = await bob.encrypt(new TextEncoder().encode("reply 1"));
    const dec2 = await alice.decrypt(enc2);
    expect(new TextDecoder().decode(dec2)).toBe("reply 1");

    const enc3 = await alice.encrypt(new TextEncoder().encode("msg 2"));
    const dec3 = await bob.decrypt(enc3);
    expect(new TextDecoder().decode(dec3)).toBe("msg 2");
  });
});
