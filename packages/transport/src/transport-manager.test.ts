import { describe, it, expect, vi, afterEach } from "vitest";
import {
  TransportManager,
  fragmentPayload,
  type ITransportPort,
  type ReceiveCallback,
} from "./transport-manager";

function createMockAdapter(opts: {
  id: string;
  costRank: number;
  maxPayloadBytes?: number;
  supportsRealtime?: boolean;
  supportsStoreAndForward?: boolean;
  available?: boolean;
  reachable?: boolean;
  succeed?: boolean;
}): ITransportPort & {
  sent: Uint8Array[];
  emit: (sender: string, bytes: Uint8Array) => void;
} {
  const sent: Uint8Array[] = [];
  let rxCb: ReceiveCallback | null = null;
  return {
    id: opts.id,
    costRank: opts.costRank,
    maxPayloadBytes: opts.maxPayloadBytes ?? 65536,
    supportsRealtime: opts.supportsRealtime ?? true,
    supportsStoreAndForward: opts.supportsStoreAndForward ?? false,
    sent,
    isAvailable: () => opts.available ?? true,
    canReach: () => opts.reachable ?? true,
    async send(_fp, bytes) {
      sent.push(bytes);
      return {
        ok: opts.succeed ?? true,
        adapterId: opts.id,
        bytesSent: bytes.byteLength,
        fragments: 1,
      };
    },
    onReceive(cb) {
      rxCb = cb;
    },
    emit(sender, bytes) {
      rxCb?.(sender, bytes, opts.id);
    },
  };
}

describe("@campusmesh/transport TransportManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should prefer lowest costRank realtime adapter and escalate to store-and-forward only if unacked", async () => {
    vi.useFakeTimers();
    const tm = new TransportManager({ escalationTimeoutMs: 5000 });
    const lan = createMockAdapter({ id: "lan", costRank: 10 });
    const webrtc = createMockAdapter({ id: "webrtc", costRank: 20 });
    const dtn = createMockAdapter({
      id: "dtn",
      costRank: 90,
      supportsRealtime: false,
      supportsStoreAndForward: true,
    });

    tm.registerAdapter(dtn);
    tm.registerAdapter(webrtc);
    tm.registerAdapter(lan);

    const payload = new TextEncoder().encode("ciphertext");

    // 1. Acked before timeout -> DTN never invoked!
    const res1 = await tm.send("peer-1", payload, "env-1");
    expect(res1[0]?.adapterId).toBe("lan");
    expect(webrtc.sent).toHaveLength(0);
    expect(dtn.sent).toHaveLength(0);
    tm.markAcknowledged("env-1");
    await vi.advanceTimersByTimeAsync(6000);
    expect(dtn.sent).toHaveLength(0);

    // 2. Unacked -> escalates to DTN after timeout
    await tm.send("peer-1", payload, "env-2");
    expect(dtn.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5100);
    expect(dtn.sent).toHaveLength(1);
    tm.clearPendingTimers();
  });

  it("should fragment and reassemble oversized payloads out-of-order (e.g. BLE/LoRa MTU)", () => {
    const big = new Uint8Array(500);
    for (let i = 0; i < big.length; i++) big[i] = i % 256;

    const frames = fragmentPayload(big, 180, 0x12345678);
    expect(frames.length).toBeGreaterThan(2);

    const tm = new TransportManager();
    const received: Uint8Array[] = [];
    tm.onReceive((_s, bytes) => received.push(bytes));

    // Deliver out of order
    for (let i = frames.length - 1; i >= 0; i--) {
      tm.handleInbound("peer-lora", frames[i]!, "lora");
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(big);
  });

  it("should deduplicate envelope IDs with bounded cache", () => {
    const tm = new TransportManager({ maxSeenIds: 2 });
    expect(tm.dedupeEnvelopeId("id-1")).toBe(false);
    expect(tm.dedupeEnvelopeId("id-1")).toBe(true);
    expect(tm.dedupeEnvelopeId("id-2")).toBe(false);
    expect(tm.dedupeEnvelopeId("id-3")).toBe(false);
    expect(tm.dedupeEnvelopeId("id-1")).toBe(false); // evicted
  });
});
