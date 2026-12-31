import { describe, it, expect, vi } from "vitest";
import {
  NostrRelayAdapter,
  DEFAULT_NOSTR_RELAYS,
  type NostrEvent,
  type NostrEventCodec,
} from "./nostr-adapter";

describe("@campusmesh/transport NostrRelayAdapter", () => {
  it("should default to a configurable list of public relays and require wss://", () => {
    const codec: NostrEventCodec = {
      localPubkeyHex: "aa".repeat(32),
      wrapEnvelope: vi.fn(),
      unwrapEnvelope: vi.fn(),
    };
    const adapter = new NostrRelayAdapter({
      codec,
      peerPubkeyLookup: () => undefined,
    });
    expect(adapter.getRelays().length).toBe(DEFAULT_NOSTR_RELAYS.length);
    adapter.setRelays(["wss://custom.relay", "ws://insecure.example"]);
    expect(adapter.getRelays()).toEqual(["wss://custom.relay"]);
  });

  it("should wrap, publish with NIP-40 expiration, receive, and dedupe events", async () => {
    const sentFrames: string[] = [];
    const mockWs = {
      readyState: 1,
      send: vi.fn((f: string) => sentFrames.push(f)),
      close: vi.fn(),
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };

    const sampleBytes = new Uint8Array([10, 20, 30, 40]);
    const codec: NostrEventCodec = {
      localPubkeyHex: "11".repeat(32),
      async wrapEnvelope(recipientPub, bytes, expiration) {
        return {
          id: "evt_1",
          pubkey: "11".repeat(32),
          created_at: Math.floor(Date.now() / 1000),
          kind: 1059,
          tags: [
            ["p", recipientPub],
            ["expiration", String(expiration)],
          ],
          content: btoa(String.fromCharCode(...bytes)),
          sig: "ff".repeat(64),
        };
      },
      async unwrapEnvelope(evt: NostrEvent) {
        const bin = atob(evt.content);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { senderHint: evt.pubkey, bytes };
      },
    };

    const adapter = new NostrRelayAdapter({
      relays: ["wss://relay.example"],
      codec,
      peerPubkeyLookup: (fp) => (fp === "fp-bob" ? "22".repeat(32) : undefined),
      webSocketFactory: () => mockWs as unknown as WebSocket,
    });
    const received: Uint8Array[] = [];
    adapter.onReceive((_s, bytes) => received.push(bytes));

    adapter.connect();
    mockWs.onopen?.();
    expect(adapter.isAvailable()).toBe(true);
    expect(sentFrames[0]).toContain('"REQ"');
    expect(sentFrames[0]).toContain("1059");

    const res = await adapter.send("fp-bob", sampleBytes);
    expect(res.ok).toBe(true);
    expect(sentFrames[1]).toContain('"EVENT"');
    expect(sentFrames[1]).toContain('"expiration"');

    const inboundEvent: NostrEvent = JSON.parse(sentFrames[1]!)[1];
    expect(
      await adapter.handleRelayMessage(
        JSON.stringify(["EVENT", "sub", inboundEvent]),
      ),
    ).toBe(true);
    expect(
      await adapter.handleRelayMessage(
        JSON.stringify(["EVENT", "sub", inboundEvent]),
      ),
    ).toBe(false); // deduped
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(sampleBytes);
  });
});
