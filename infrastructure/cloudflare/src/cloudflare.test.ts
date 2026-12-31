import { describe, it, expect, vi } from "vitest";
import worker, {
  RoomCoordinator,
  validateSignalingMessage,
  SIGNALING_LIMITS,
  type DurableObjectStateLike,
  type MailboxRecord,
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

function createMockDoState() {
  const store = new Map<string, unknown>();
  let lastAlarm: number | null = null;
  let deleteAllCalls = 0;

  const state: DurableObjectStateLike = {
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
    getLastAlarm: () => lastAlarm,
    getDeleteAllCalls: () => deleteAllCalls,
  };
}

function createMockWebSocket() {
  const sent: string[] = [];
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  return {
    readyState: 1,
    sent,
    send: vi.fn((msg: string) => sent.push(msg)),
    close: vi.fn(function (this: { readyState: number }) {
      this.readyState = 3;
    }),
    accept: vi.fn(),
    addEventListener: vi.fn((event: string, cb: (ev: unknown) => void) => {
      const arr = listeners.get(event) ?? [];
      arr.push(cb);
      listeners.set(event, arr);
    }),
  } as unknown as WebSocket & {
    sent: string[];
    close: ReturnType<typeof vi.fn>;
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

  it("RoomCoordinator should relay messages between authenticated peers", async () => {
    const { state } = createMockDoState();
    const coordinator = new RoomCoordinator(state, {});
    const mockSocketA = createMockWebSocket();
    const mockSocketB = createMockWebSocket();

    const socketsMap = (
      coordinator as unknown as { sockets: Map<string, WebSocket> }
    ).sockets;
    const authSet = (
      coordinator as unknown as { authenticatedFps: Set<string> }
    ).authenticatedFps;
    socketsMap.set("fp-peer-a", mockSocketA);
    socketsMap.set("fp-peer-b", mockSocketB);
    authSet.add("fp-peer-a");
    authSet.add("fp-peer-b");

    await coordinator.handleMessage(
      "fp-peer-a",
      JSON.stringify({ type: "ping", senderFingerprint: "fp-peer-a" }),
    );
    expect(mockSocketA.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"pong"'),
    );

    await coordinator.handleMessage(
      "fp-peer-a",
      JSON.stringify({
        type: "offer",
        senderFingerprint: "fp-peer-a",
        targetFingerprint: "fp-peer-b",
        data: { sdp: "mock-sdp" },
      }),
    );
    expect(mockSocketB.send).toHaveBeenCalledWith(
      expect.stringContaining('"targetFingerprint":"fp-peer-b"'),
    );

    coordinator.handleClose("fp-peer-a");
    expect(coordinator.getClientCount()).toBe(1);
    expect(mockSocketB.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"leave"'),
    );
  });

  it("RoomCoordinator should authenticate via Ed25519 challenge-response and reject spoofing", async () => {
    const alice = await generateEd25519Identity();
    const mallory = await generateEd25519Identity();

    const originalWSP = (globalThis as Record<string, unknown>)[
      "WebSocketPair"
    ];
    const originalResponse = globalThis.Response;

    class MockWebSocketPair {
      0: WebSocket;
      1: WebSocket;
      constructor() {
        this[0] = createMockWebSocket();
        this[1] = createMockWebSocket();
      }
    }
    (globalThis as Record<string, unknown>)["WebSocketPair"] =
      MockWebSocketPair;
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

    try {
      const { state } = createMockDoState();
      const coordinator = new RoomCoordinator(state, {});

      const hijackResp = await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${mallory.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      expect(hijackResp.status).toBe(403);

      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const sockMap = (
        coordinator as unknown as {
          sockets: Map<string, ReturnType<typeof createMockWebSocket>>;
        }
      ).sockets;
      const malloryServerSock = sockMap.get(alice.fp)!;
      const challengeFrame = JSON.parse(malloryServerSock.sent[0]!) as {
        type: string;
        data: { nonce: string; roomId: string };
      };
      expect(challengeFrame.type).toBe("challenge");
      expect(coordinator.isAuthenticated(alice.fp)).toBe(false);

      const ts = Date.now();
      const badSig = await mallory.sign(
        `${challengeFrame.data.nonce}|${challengeFrame.data.roomId}|${ts}`,
      );
      await coordinator.handleMessage(
        alice.fp,
        JSON.stringify({
          type: "auth",
          senderFingerprint: alice.fp,
          data: { edPk: mallory.edPkHex, sig: badSig, ts },
        }),
      );
      expect(coordinator.isAuthenticated(alice.fp)).toBe(false);
      expect(malloryServerSock.close).toHaveBeenCalledWith(
        4401,
        "FINGERPRINT_MISMATCH",
      );

      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${alice.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const aliceServerSock = sockMap.get(alice.fp)!;
      const aliceChallenge = JSON.parse(aliceServerSock.sent[0]!) as {
        data: { nonce: string; roomId: string };
      };
      const ts2 = Date.now();
      const goodSig = await alice.sign(
        `${aliceChallenge.data.nonce}|${aliceChallenge.data.roomId}|${ts2}`,
      );
      await coordinator.handleMessage(
        alice.fp,
        JSON.stringify({
          type: "auth",
          senderFingerprint: alice.fp,
          data: { edPk: alice.edPkHex, sig: goodSig, ts: ts2 },
        }),
      );
      expect(coordinator.isAuthenticated(alice.fp)).toBe(true);
      expect(
        aliceServerSock.sent.some((s) => s.includes('"type":"auth_ok"')),
      ).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>)["WebSocketPair"] = originalWSP;
      globalThis.Response = originalResponse;
    }
  });

  it("RoomCoordinator should survive hibernation, enforce ack-before-delete, and purge by TTL without deleteAll", async () => {
    const mockDo = createMockDoState();

    // Instance 1: Alice deposits encrypted mail for offline Bob
    const instance1 = new RoomCoordinator(mockDo.state, {});
    (
      instance1 as unknown as { authenticatedFps: Set<string> }
    ).authenticatedFps.add("fp-alice");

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

    // Simulate DO hibernation restart: brand new RoomCoordinator over same storage!
    const instance2 = new RoomCoordinator(mockDo.state, {});
    // Alarm fires while no sockets connected — MUST NOT wipe unexpired mail!
    await instance2.alarm();
    expect(mockDo.getDeleteAllCalls()).toBe(0);
    expect(await instance2.getMailboxCount("fp-bob")).toBe(1);

    // Bob connects and fetches mailbox — MUST NOT delete before mailbox_ack!
    const mockSocketBob = createMockWebSocket();
    (instance2 as unknown as { sockets: Map<string, WebSocket> }).sockets.set(
      "fp-bob",
      mockSocketBob,
    );
    (
      instance2 as unknown as { authenticatedFps: Set<string> }
    ).authenticatedFps.add("fp-bob");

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

    // Still present until Bob explicitly acknowledges!
    expect(await instance2.getMailboxCount("fp-bob")).toBe(1);

    // Now Bob sends mailbox_ack -> deleted!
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
    (
      coordinator as unknown as { authenticatedFps: Set<string> }
    ).authenticatedFps.add("fp-alice");

    // Deposit up to MAX_MAILBOX_MESSAGES_PER_SENDER + 1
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

    // Purge far in the future clears all expired entries
    const purged = await coordinator.purgeExpiredMailbox(
      Date.now() + SIGNALING_LIMITS.MAILBOX_TTL_SECONDS * 1000 + 5000,
    );
    expect(purged).toBe(SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_SENDER);
    expect(await coordinator.getMailboxCount("fp-bob")).toBe(0);
  });
});
