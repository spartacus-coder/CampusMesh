/**
 * Decentralized Fallback Transport: Nostr Public Relays Adapter
 *
 * Implements ITransportPort as a secondary, independent, zero-cost offline mailbox
 * and signaling fallback so the Cloudflare worker is optional.
 *
 * Design rules:
 * - Runtime-configurable relay pool (default 6 public relays, user-editable).
 * - Carries ONLY encrypted, signed SecureEnvelope bytes (base64 inside event content).
 * - Adds NIP-40 `expiration` tag (24h TTL) to minimize relay retention.
 * - Uses pluggable NostrEventCodec / signer for NIP-17 (NIP-44 + NIP-59 gift wrap)
 *   so @campusmesh/transport stays pure, zero-dep, and hexagonal.
 */

import type {
  ITransportPort,
  ReceiveCallback,
  SendResult,
} from "./transport-manager";

export const DEFAULT_NOSTR_RELAYS: readonly string[] = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://nostr.mom",
  "wss://relay.nostr.band",
];

export const NOSTR_EXPIRATION_SECONDS = 86_400; // 24h NIP-40 TTL

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface NostrEventCodec {
  readonly localPubkeyHex: string;
  /** Wrap encrypted SecureEnvelope bytes into a signed Nostr event (e.g. NIP-17 kind 1059 gift wrap). */
  wrapEnvelope(
    recipientNostrPubkeyHex: string,
    envelopeBytes: Uint8Array,
    expirationUnixSec: number,
  ): Promise<NostrEvent>;
  /** Unwrap an incoming Nostr event back into raw SecureEnvelope bytes, or null if not for us / invalid. */
  unwrapEnvelope(
    event: NostrEvent,
  ): Promise<{ senderHint: string; bytes: Uint8Array } | null>;
}

export interface NostrRelayAdapterOptions {
  relays?: string[];
  codec: NostrEventCodec;
  peerPubkeyLookup: (peerFingerprint: string) => string | undefined;
  expirationSeconds?: number;
  webSocketFactory?: (url: string) => WebSocket;
}

export class NostrRelayAdapter implements ITransportPort {
  public readonly id = "nostr";
  public readonly costRank = 80; // Fallback behind LAN/WebRTC/Swarm/Cloudflare
  public readonly maxPayloadBytes = 32_768;
  public readonly supportsRealtime = false;
  public readonly supportsStoreAndForward = true;

  private relays: string[];
  private sockets = new Map<string, WebSocket>();
  private codec: NostrEventCodec;
  private peerPubkeyLookup: (fp: string) => string | undefined;
  private expirationSeconds: number;
  private webSocketFactory: (url: string) => WebSocket;
  private rxCallbacks = new Set<ReceiveCallback>();
  private seenEventIds = new Set<string>();

  constructor(options: NostrRelayAdapterOptions) {
    this.relays = [...(options.relays ?? DEFAULT_NOSTR_RELAYS)];
    this.codec = options.codec;
    this.peerPubkeyLookup = options.peerPubkeyLookup;
    this.expirationSeconds =
      options.expirationSeconds ?? NOSTR_EXPIRATION_SECONDS;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url: string) => new WebSocket(url));
  }

  public getRelays(): string[] {
    return [...this.relays];
  }

  public setRelays(nextRelays: string[]): void {
    this.disconnect();
    this.relays = nextRelays.filter((r) => r.startsWith("wss://"));
  }

  public connect(): void {
    if (typeof WebSocket === "undefined" && !this.webSocketFactory) return;
    for (const url of this.relays) {
      if (this.sockets.has(url)) continue;
      try {
        const ws = this.webSocketFactory(url);
        this.sockets.set(url, ws);
        ws.onopen = () => {
          // Subscribe to NIP-17 gift-wrapped DMs addressed to our Nostr pubkey
          const sub = [
            "REQ",
            `cm_${this.codec.localPubkeyHex.slice(0, 8)}`,
            {
              kinds: [1059],
              "#p": [this.codec.localPubkeyHex],
              since: Math.floor(Date.now() / 1000) - this.expirationSeconds,
            },
          ];
          ws.send(JSON.stringify(sub));
        };
        ws.onmessage = (ev) => {
          void this.handleRelayMessage(String(ev.data));
        };
        ws.onclose = () => {
          this.sockets.delete(url);
        };
        ws.onerror = () => {
          this.sockets.delete(url);
        };
      } catch {
        this.sockets.delete(url);
      }
    }
  }

  public disconnect(): void {
    for (const ws of this.sockets.values()) {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
    }
    this.sockets.clear();
  }

  public isAvailable(): boolean {
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) return true;
    }
    return false;
  }

  public canReach(peerFingerprint: string): boolean {
    return Boolean(this.peerPubkeyLookup(peerFingerprint));
  }

  public onReceive(cb: ReceiveCallback): void {
    this.rxCallbacks.add(cb);
  }

  public async send(
    peerFingerprint: string,
    bytes: Uint8Array,
  ): Promise<SendResult> {
    const recipientPubkey = this.peerPubkeyLookup(peerFingerprint);
    if (!recipientPubkey) {
      return {
        ok: false,
        adapterId: this.id,
        bytesSent: 0,
        fragments: 0,
        error: "Recipient Nostr pubkey unknown",
      };
    }

    const expiration = Math.floor(Date.now() / 1000) + this.expirationSeconds;
    const event = await this.codec.wrapEnvelope(
      recipientPubkey,
      bytes,
      expiration,
    );
    const frame = JSON.stringify(["EVENT", event]);

    let published = 0;
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) {
        try {
          ws.send(frame);
          published += 1;
        } catch {
          // Skip failing relay; other relays remain active
        }
      }
    }

    return {
      ok: published > 0,
      adapterId: this.id,
      bytesSent: published > 0 ? bytes.byteLength : 0,
      fragments: 1,
      ...(published === 0 ? { error: "No connected Nostr relays" } : {}),
    };
  }

  public async handleRelayMessage(raw: string): Promise<boolean> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!Array.isArray(parsed) || parsed[0] !== "EVENT" || !parsed[2]) {
      return false;
    }
    const event = parsed[2] as NostrEvent;
    if (!event?.id || this.seenEventIds.has(event.id)) {
      return false;
    }
    this.seenEventIds.add(event.id);
    if (this.seenEventIds.size > 4096) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest) this.seenEventIds.delete(oldest);
    }

    const unwrapped = await this.codec.unwrapEnvelope(event);
    if (!unwrapped) return false;
    for (const cb of this.rxCallbacks) {
      cb(unwrapped.senderHint, unwrapped.bytes, this.id);
    }
    return true;
  }
}
