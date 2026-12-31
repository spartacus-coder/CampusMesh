import { describe, it, expect, vi } from "vitest";
import worker, {
  RoomCoordinator,
  validateSignalingMessage,
  SIGNALING_LIMITS,
  type DurableObjectStateLike,
  type MailboxRecord,
  type WebSocketWithAttachment,
} from "./index";

async function generateEd25519Identity() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    await crypto.subtle.exportKey("raw", kp.publicKey),
  );
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", rawPub as unknown as ArrayBuffer),
  );
  const toHex = (b: Uint8Array) =>
    Array.from(b)
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
  return {
    keyPair: kp,
    edPkHex: toHex(rawPub),
    fp: toHex(digest),
    async sign(msg: string): Promise<string> {
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          kp.privateKey,
          new TextEncoder().encode(msg) as unknown as ArrayBuffer,
        ),
      );
      return toHex(sig);
    },
  };
}

function createMockWebSocket() {
  const sent: string[] = [];
  let attachment: unknown = null;
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    readyState: 1,
    sent,
    send: vi.fn((msg: string) => sent.push(msg)),
    close: vi.fn(function (this: { readyState: number }) {
      this.readyState = 3;
    }),
    accept: vi.fn(),
    serializeAttachment(att: unknown) {
      attachment = structuredClone(att);
    },
    deserializeAttachment() {
      return attachment ? structuredClone(attachment) : null;
    },
    addEventListener: vi.fn((event: string, cb: (ev: unknown) => void) => {
      const arr = listeners.get(event) ?? [];
      arr.push(cb);
      listeners.set(event, arr);
    }),
  } as unknown as WebSocketWithAttachment & {
    sent: string[];
    close: ReturnType<typeof vi.fn>;
  };
}

function createMockDoState() {
  const store = new Map<string, unknown>();
  const acceptedSockets: Array<{ ws: WebSocket; tags: string[] }> = [];
  let lastAlarm: number | null = null;
  let deleteAllCalls = 0;

  const state: DurableObjectStateLike = {
    acceptWebSocket(ws: WebSocket, tags: string[] = []) {
      acceptedSockets.push({ ws, tags });
    },
    getWebSockets() {
      return acceptedSockets
        .filter((e) => e.ws.readyState === 1)
        .map((e) => e.ws);
    },
    getTags(ws: WebSocket) {
      return acceptedSockets.find((e) => e.ws === ws)?.tags ?? [];
    },
    storage: {
      async get<T>(key: string) {
        return store.get(key) as T | undefined;
      },
      async put(key: string, value: unknown) {
        store.set(key, value);
      },
      async delete(key: string) {
        return store.delete(key);
      },
      async list<T>(options?: { prefix?: string }) {
        const out = new Map<string, T>();
        const prefix = options?.prefix ?? "";
        for (const [k, v] of store.entries()) {
          if (k.startsWith(prefix)) {
            out.set(k, v as T);
          }
        }
        return out;
      },
      async setAlarm(time: number) {
        lastAlarm = time;
      },
      async deleteAll() {
        deleteAllCalls += 1;
        store.clear();
      },
    },
  };

  return {
    state,
    store,
    acceptedSockets,
    getLastAlarm: () => lastAlarm,
    getDeleteAllCalls: () => deleteAllCalls,
  };
}

function installMockWebSocketGlobals() {
  const originalWSP = (globalThis as Record<string, unknown>)["WebSocketPair"];
  const originalResponse = globalThis.Response;
  const createdServers: Array<ReturnType<typeof createMockWebSocket>> = [];

  class MockWebSocketPair {
    0: WebSocketWithAttachment;
    1: ReturnType<typeof createMockWebSocket>;
    constructor() {
      this[0] = createMockWebSocket();
      this[1] = createMockWebSocket();
      createdServers.push(this[1]);
    }
  }
  (globalThis as Record<string, unknown>)["WebSocketPair"] = MockWebSocketPair;
  globalThis.Response = class MockResponse {
    status: number;
    body: unknown;
    webSocket?: WebSocket;
    constructor(
      body: unknown,
      init?: { status?: number; webSocket?: WebSocket },
    ) {
      this.body = body;
      this.status = init?.status ?? 200;
      if (init?.webSocket) this.webSocket = init.webSocket;
    }
  } as unknown as typeof Response;

  return {
    createdServers,
    restore() {
      (globalThis as Record<string, unknown>)["WebSocketPair"] = originalWSP;
      globalThis.Response = originalResponse;
    },
  };
}

describe("Cloudflare Signaling Infrastructure", () => {
  it("should validate signaling messages strictly", () => {
    expect(
      validateSignalingMessage({
        type: "offer",
        senderFingerprint: "fp-1234",
      }),
    ).toBe(true);
    expect(validateSignalingMessage(null)).toBe(false);
    expect(validateSignalingMessage({})).toBe(false);
    expect(validateSignalingMessage({ type: "offer" })).toBe(false);
  });

  it("worker should return health and budget information", async () => {
    const request = new Request(
      "https://signaling.campusmesh.workers.dev/api/health",
    );
    const env = {
      ROOM_COORDINATOR: {
        idFromName: () => "mock-id",
        get: () => ({ fetch: async () => new Response(null) }),
      },
    };
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      budget: string;
      limits: { maxClientsPerRoom: number };
    };
    expect(body.status).toBe("ok");
    expect(body.budget).toBe("$0.00/month");
    expect(body.limits.maxClientsPerRoom).toBe(8);
  });

  it("should survive wake-from-hibernation and allow authenticated client to keep sending", async () => {
    const alice = await generateEd25519Identity();
    const bob = await generateEd25519Identity();
    const mock = installMockWebSocketGlobals();

    try {
      const mockDo = createMockDoState();
      const do1 = new RoomCoordinator(mockDo.state, {});

      // Alice authenticates on DO instance 1
      await do1.fetch(
        new Request(
          `https://sig.example/api/room/shared_room/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const aliceWs = mock.createdServers[0]!;
      const aliceCh = JSON.parse(aliceWs.sent[0]!) as {
        data: { nonce: string; roomId: string };
      };
      const ts1 = Date.now();
      await do1.webSocketMessage(
        aliceWs,
        JSON.stringify({
          type: "auth",
          senderFingerprint: alice.fp,
          data: {
            edPk: alice.edPkHex,
            sig: await alice.sign(
              `${aliceCh.data.nonce}|${aliceCh.data.roomId}|${ts1}`,
            ),
            ts: ts1,
          },
        }),
      );
      expect(do1.isAuthenticated(alice.fp)).toBe(true);

      // Bob authenticates on DO instance 1
      await do1.fetch(
        new Request(
          `https://sig.example/api/room/shared_room/ws?fp=${bob.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const bobWs = mock.createdServers[1]!;
      const bobCh = JSON.parse(bobWs.sent[0]!) as {
        data: { nonce: string; roomId: string };
      };
      const ts2 = Date.now();
      await do1.webSocketMessage(
        bobWs,
        JSON.stringify({
          type: "auth",
          senderFingerprint: bob.fp,
          data: {
            edPk: bob.edPkHex,
            sig: await bob.sign(
              `${bobCh.data.nonce}|${bobCh.data.roomId}|${ts2}`,
            ),
            ts: ts2,
          },
        }),
      );
      expect(do1.isAuthenticated(bob.fp)).toBe(true);

      // SIMULATE HIBERNATION WAKE: Brand-new RoomCoordinator with empty in-memory maps!
      const doAfterWake = new RoomCoordinator(mockDo.state, {});
      expect(doAfterWake.isAuthenticated(alice.fp)).toBe(true);
      expect(doAfterWake.isAuthenticated(bob.fp)).toBe(true);

      // Alice sends a message directly through webSocketMessage after wake -> Bob receives it!
      await doAfterWake.webSocketMessage(
        aliceWs,
        JSON.stringify({
          type: "chat_message",
          senderFingerprint: alice.fp,
          targetFingerprint: bob.fp,
          data: "encrypted-after-wake",
        }),
      );
      expect(bobWs.sent.some((s) => s.includes("encrypted-after-wake"))).toBe(
        true,
      );
    } finally {
      mock.restore();
    }
  });

  it("impostor connect must NOT receive victim frames and must NOT evict victim", async () => {
    const alice = await generateEd25519Identity();
    const bob = await generateEd25519Identity();
    const mallory = await generateEd25519Identity();
    const mock = installMockWebSocketGlobals();

    try {
      const mockDo = createMockDoState();
      const coordinator = new RoomCoordinator(mockDo.state, {});

      // 1. Real Alice connects & authenticates
      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const aliceWs = mock.createdServers[0]!;
      const aliceCh = JSON.parse(aliceWs.sent[0]!) as {
        data: { nonce: string; roomId: string };
      };
      const ts1 = Date.now();
      await coordinator.webSocketMessage(
        aliceWs,
        JSON.stringify({
          type: "auth",
          senderFingerprint: alice.fp,
          data: {
            edPk: alice.edPkHex,
            sig: await alice.sign(
              `${aliceCh.data.nonce}|${aliceCh.data.roomId}|${ts1}`,
            ),
            ts: ts1,
          },
        }),
      );
      expect(coordinator.isAuthenticated(alice.fp)).toBe(true);

      // 2. Mallory opens a pending socket claiming Alice's fp (does NOT auth yet!)
      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const malloryWs = mock.createdServers[1]!;

      // Bob delivers a live frame to Alice while Mallory's pending socket is open
      await coordinator.fetch(
        new Request("https://sig.example/internal/deliver", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "chat_message",
            senderFingerprint: bob.fp,
            targetFingerprint: alice.fp,
            data: "secret-frame-for-alice-only",
          }),
        }),
      );

      // Alice receives the frame; Mallory does NOT!
      expect(
        aliceWs.sent.some((s) => s.includes("secret-frame-for-alice-only")),
      ).toBe(true);
      expect(
        malloryWs.sent.some((s) => s.includes("secret-frame-for-alice-only")),
      ).toBe(false);

      // 3. Mallory submits invalid auth (her own key claiming Alice's fp) -> ONLY Mallory's socket closes!
      const malloryCh = JSON.parse(malloryWs.sent[0]!) as {
        data: { nonce: string; roomId: string };
      };
      const ts2 = Date.now();
      await coordinator.webSocketMessage(
        malloryWs,
        JSON.stringify({
          type: "auth",
          senderFingerprint: alice.fp,
          data: {
            edPk: mallory.edPkHex,
            sig: await mallory.sign(
              `${malloryCh.data.nonce}|${malloryCh.data.roomId}|${ts2}`,
            ),
            ts: ts2,
          },
        }),
      );
      expect(malloryWs.close).toHaveBeenCalledWith(
        4401,
        "FINGERPRINT_MISMATCH",
      );
      expect(aliceWs.close).not.toHaveBeenCalled();
      expect(coordinator.isAuthenticated(alice.fp)).toBe(true);

      // 4. Alice STILL receives live frames after Mallory's eviction
      await coordinator.fetch(
        new Request("https://sig.example/internal/deliver", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "chat_message",
            senderFingerprint: bob.fp,
            targetFingerprint: alice.fp,
            data: "still-connected-frame",
          }),
        }),
      );
      expect(
        aliceWs.sent.some((s) => s.includes("still-connected-frame")),
      ).toBe(true);
    } finally {
      mock.restore();
    }
  });

  it("should reject expired pending auth in alarm() without setTimeout timers", async () => {
    const alice = await generateEd25519Identity();
    const mock = installMockWebSocketGlobals();

    try {
      const mockDo = createMockDoState();
      const coordinator = new RoomCoordinator(mockDo.state, {});

      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const pendingWs = mock.createdServers[0]!;

      // Advance creation timestamp past AUTH_TIMEOUT_MS via attachment
      const att = pendingWs.deserializeAttachment?.() as Record<
        string,
        unknown
      >;
      pendingWs.serializeAttachment?.({
        ...att,
        createdAt: Date.now() - SIGNALING_LIMITS.AUTH_TIMEOUT_MS - 1000,
      });

      const doWake = new RoomCoordinator(mockDo.state, {});
      await doWake.alarm();
      expect(pendingWs.close).toHaveBeenCalledWith(4401, "AUTH_TIMEOUT");
    } finally {
      mock.restore();
    }
  });

  it("RoomCoordinator should survive hibernation, enforce ack-before-delete, and purge by TTL without deleteAll", async () => {
    const mockDo = createMockDoState();
    const instance1 = new RoomCoordinator(mockDo.state, {});
    const aliceWs = createMockWebSocket();
    (instance1 as unknown as { sockets: Map<string, WebSocket> }).sockets.set(
      "fp-alice",
      aliceWs,
    );

    await instance1.handleMessage(
      "fp-alice",
      JSON.stringify({
        type: "mailbox_deposit",
        senderFingerprint: "fp-alice",
        targetFingerprint: "fp-bob",
        data: "encrypted-cbor-envelope-1",
      }),
    );

    expect(await instance1.getMailboxCount("fp-bob")).toBe(1);
    expect(mockDo.getLastAlarm()).not.toBeNull();

    const instance2 = new RoomCoordinator(mockDo.state, {});
    await instance2.alarm();
    expect(mockDo.getDeleteAllCalls()).toBe(0);
    expect(await instance2.getMailboxCount("fp-bob")).toBe(1);

    const mockSocketBob = createMockWebSocket();
    (instance2 as unknown as { sockets: Map<string, WebSocket> }).sockets.set(
      "fp-bob",
      mockSocketBob,
    );

    await instance2.handleMessage(
      "fp-bob",
      JSON.stringify({ type: "mailbox_fetch", senderFingerprint: "fp-bob" }),
    );
    expect(mockSocketBob.sent.length).toBe(1);
    const delivered = JSON.parse(mockSocketBob.sent[0]!) as {
      type: string;
      mailboxMessages: MailboxRecord[];
    };
    expect(delivered.type).toBe("mailbox_deliver");
    expect(delivered.mailboxMessages[0]?.envelope).toBe(
      "encrypted-cbor-envelope-1",
    );
    expect(await instance2.getMailboxCount("fp-bob")).toBe(1);

    await instance2.handleMessage(
      "fp-bob",
      JSON.stringify({
        type: "mailbox_ack",
        senderFingerprint: "fp-bob",
        data: { ids: [delivered.mailboxMessages[0]!.id] },
      }),
    );
    expect(await instance2.getMailboxCount("fp-bob")).toBe(0);
  });

  it("RoomCoordinator should enforce per-sender mailbox cap and TTL expiration", async () => {
    const mockDo = createMockDoState();
    const coordinator = new RoomCoordinator(mockDo.state, {});
    const aliceSock = createMockWebSocket();
    (coordinator as unknown as { sockets: Map<string, WebSocket> }).sockets.set(
      "fp-alice",
      aliceSock,
    );

    for (
      let i = 0;
      i < SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_SENDER + 1;
      i++
    ) {
      await coordinator.handleMessage(
        "fp-alice",
        JSON.stringify({
          type: "mailbox_deposit",
          senderFingerprint: "fp-alice",
          targetFingerprint: "fp-bob",
          data: `msg-${i}`,
        }),
      );
    }

    expect(await coordinator.getMailboxCount("fp-bob")).toBe(
      SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_SENDER,
    );
    expect(
      aliceSock.sent.some((s) => s.includes("MAILBOX_CAPACITY_EXCEEDED")),
    ).toBe(true);

    const purged = await coordinator.purgeExpiredMailbox(
      Date.now() + SIGNALING_LIMITS.MAILBOX_TTL_SECONDS * 1000 + 5000,
    );
    expect(purged).toBe(SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_SENDER);
    expect(await coordinator.getMailboxCount("fp-bob")).toBe(0);
  });
});
