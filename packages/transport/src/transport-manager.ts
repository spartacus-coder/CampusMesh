/**
 * CampusMesh Hexagonal TransportManager & ITransportPort
 *
 * Unifies all physical and overlay transports (WebRTC, LAN TCP, Wi-Fi Direct, BLE,
 * Hyperswarm/Autobase, Cloudflare signaling, Nostr, DTN, Acoustic, LoRa) behind
 * a single cost-ranked, deduplicating, fragmenting interface.
 */

export interface SendResult {
  ok: boolean;
  adapterId: string;
  bytesSent: number;
  fragments: number;
  error?: string;
}

export type ReceiveCallback = (
  senderHint: string,
  bytes: Uint8Array,
  adapterId: string,
) => void;

export interface ITransportPort {
  readonly id: string;
  /** Lower is preferred (e.g., 10 = LAN TCP, 20 = WebRTC, 30 = Wi-Fi Direct, 50 = Hyperswarm, 60 = BLE, 70 = Cloudflare, 80 = Nostr, 90 = DTN) */
  readonly costRank: number;
  readonly maxPayloadBytes: number;
  readonly supportsRealtime: boolean;
  readonly supportsStoreAndForward: boolean;
  isAvailable(): boolean;
  canReach(peerFingerprint: string): boolean;
  send(peerFingerprint: string, bytes: Uint8Array): Promise<SendResult>;
  onReceive(cb: ReceiveCallback): void;
}

export interface TransportManagerOptions {
  /** Time to wait for realtime ACK before escalating to store-and-forward adapters (ms) */
  escalationTimeoutMs?: number;
  maxSeenIds?: number;
}

const FRAG_MAGIC = 0xcf;
const FRAG_HEADER_BYTES = 9; // [magic(1), fragId(4), index(2), total(2)]

export function fragmentPayload(
  bytes: Uint8Array,
  maxPayloadBytes: number,
  fragId?: number,
): Uint8Array[] {
  if (bytes.byteLength <= maxPayloadBytes) {
    return [bytes];
  }
  const chunkSize = maxPayloadBytes - FRAG_HEADER_BYTES;
  if (chunkSize <= 0) {
    throw new Error(
      `maxPayloadBytes (${maxPayloadBytes}) too small for fragmentation header (${FRAG_HEADER_BYTES})`,
    );
  }
  const total = Math.ceil(bytes.byteLength / chunkSize);
  if (total > 0xffff) {
    throw new Error(`Payload requires too many fragments: ${total}`);
  }
  const id = fragId ?? Math.floor(Math.random() * 0xffffffff) >>> 0;
  const frames: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const start = i * chunkSize;
    const slice = bytes.slice(
      start,
      Math.min(start + chunkSize, bytes.byteLength),
    );
    const frame = new Uint8Array(FRAG_HEADER_BYTES + slice.byteLength);
    const view = new DataView(frame.buffer);
    frame[0] = FRAG_MAGIC;
    view.setUint32(1, id, false);
    view.setUint16(5, i, false);
    view.setUint16(7, total, false);
    frame.set(slice, FRAG_HEADER_BYTES);
    frames.push(frame);
  }
  return frames;
}

interface PendingReassembly {
  total: number;
  chunks: Map<number, Uint8Array>;
  createdAt: number;
}

export class TransportManager {
  private adapters = new Map<string, ITransportPort>();
  private seenIds = new Map<string, number>();
  private reassembly = new Map<string, PendingReassembly>();
  private pendingEscalations = new Map<string, ReturnType<typeof setTimeout>>();
  private receiveListeners = new Set<ReceiveCallback>();
  private escalationTimeoutMs: number;
  private maxSeenIds: number;

  constructor(options: TransportManagerOptions = {}) {
    this.escalationTimeoutMs = options.escalationTimeoutMs ?? 8_000;
    this.maxSeenIds = options.maxSeenIds ?? 4096;
  }

  public registerAdapter(adapter: ITransportPort): void {
    this.adapters.set(adapter.id, adapter);
    adapter.onReceive((senderHint, bytes, adapterId) => {
      this.handleInbound(senderHint, bytes, adapterId);
    });
  }

  public unregisterAdapter(id: string): void {
    this.adapters.delete(id);
  }

  public getAdapters(): ITransportPort[] {
    return Array.from(this.adapters.values()).sort(
      (a, b) => a.costRank - b.costRank,
    );
  }

  public onReceive(cb: ReceiveCallback): () => void {
    this.receiveListeners.add(cb);
    return () => this.receiveListeners.delete(cb);
  }

  /**
   * Marks an envelope ID as acknowledged, cancelling any pending store-and-forward escalation.
   */
  public markAcknowledged(envelopeId: string): void {
    const timer = this.pendingEscalations.get(envelopeId);
    if (timer) {
      clearTimeout(timer);
      this.pendingEscalations.delete(envelopeId);
    }
  }

  /**
   * Checks/records an envelope ID for deduplication. Returns true if already seen.
   */
  public dedupeEnvelopeId(envelopeId: string, now = Date.now()): boolean {
    if (this.seenIds.has(envelopeId)) return true;
    this.seenIds.set(envelopeId, now);
    if (this.seenIds.size > this.maxSeenIds) {
      const oldest = this.seenIds.keys().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    return false;
  }

  /**
   * Sends bytes through the cheapest available realtime adapter(s) that can reach the peer.
   * Escalates to store-and-forward adapters only if no realtime route succeeds OR no ACK
   * arrives within `escalationTimeoutMs`.
   */
  public async send(
    peerFingerprint: string,
    bytes: Uint8Array,
    envelopeId?: string,
  ): Promise<SendResult[]> {
    const sorted = this.getAdapters().filter(
      (a) => a.isAvailable() && a.canReach(peerFingerprint),
    );
    const realtime = sorted.filter((a) => a.supportsRealtime);
    const storeAndForward = sorted.filter(
      (a) => !a.supportsRealtime && a.supportsStoreAndForward,
    );

    const results: SendResult[] = [];
    let anyRealtimeOk = false;

    for (const adapter of realtime) {
      const res = await this.sendViaAdapter(adapter, peerFingerprint, bytes);
      results.push(res);
      if (res.ok) {
        anyRealtimeOk = true;
        break; // Use cheapest working realtime route first
      }
    }

    if (!anyRealtimeOk) {
      for (const adapter of storeAndForward) {
        results.push(
          await this.sendViaAdapter(adapter, peerFingerprint, bytes),
        );
      }
    } else if (envelopeId && storeAndForward.length > 0) {
      const existing = this.pendingEscalations.get(envelopeId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.pendingEscalations.delete(envelopeId);
        for (const adapter of storeAndForward) {
          if (adapter.isAvailable() && adapter.canReach(peerFingerprint)) {
            void this.sendViaAdapter(adapter, peerFingerprint, bytes);
          }
        }
      }, this.escalationTimeoutMs);
      this.pendingEscalations.set(envelopeId, timer);
    }

    return results;
  }

  private async sendViaAdapter(
    adapter: ITransportPort,
    peerFingerprint: string,
    bytes: Uint8Array,
  ): Promise<SendResult> {
    try {
      const frames = fragmentPayload(bytes, adapter.maxPayloadBytes);
      let totalSent = 0;
      for (const frame of frames) {
        const res = await adapter.send(peerFingerprint, frame);
        if (!res.ok) {
          return {
            ok: false,
            adapterId: adapter.id,
            bytesSent: totalSent,
            fragments: frames.length,
            ...(res.error ? { error: res.error } : {}),
          };
        }
        totalSent += frame.byteLength;
      }
      return {
        ok: true,
        adapterId: adapter.id,
        bytesSent: totalSent,
        fragments: frames.length,
      };
    } catch (err) {
      return {
        ok: false,
        adapterId: adapter.id,
        bytesSent: 0,
        fragments: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public handleInbound(
    senderHint: string,
    bytes: Uint8Array,
    adapterId: string,
  ): void {
    // Detect fragmented frame
    if (bytes.byteLength > FRAG_HEADER_BYTES && bytes[0] === FRAG_MAGIC) {
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const fragId = view.getUint32(1, false);
      const index = view.getUint16(5, false);
      const total = view.getUint16(7, false);
      const chunk = bytes.slice(FRAG_HEADER_BYTES);
      const key = `${adapterId}:${senderHint}:${fragId}`;

      let pending = this.reassembly.get(key);
      if (!pending || pending.total !== total) {
        pending = { total, chunks: new Map(), createdAt: Date.now() };
        this.reassembly.set(key, pending);
      }
      pending.chunks.set(index, chunk);
      if (pending.chunks.size < total) return;

      // Reassemble complete payload
      let len = 0;
      for (let i = 0; i < total; i++) {
        const c = pending.chunks.get(i);
        if (!c) return;
        len += c.byteLength;
      }
      const full = new Uint8Array(len);
      let offset = 0;
      for (let i = 0; i < total; i++) {
        const c = pending.chunks.get(i)!;
        full.set(c, offset);
        offset += c.byteLength;
      }
      this.reassembly.delete(key);
      bytes = full;
    }

    for (const cb of this.receiveListeners) {
      cb(senderHint, bytes, adapterId);
    }
  }

  public clearPendingTimers(): void {
    for (const t of this.pendingEscalations.values()) {
      clearTimeout(t);
    }
    this.pendingEscalations.clear();
  }
}
