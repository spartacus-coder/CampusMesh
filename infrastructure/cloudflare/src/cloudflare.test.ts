import { describe, it, expect, vi } from "vitest";
import worker, { RoomCoordinator, validateSignalingMessage } from "./index";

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
    const coordinator = new RoomCoordinator(null, {});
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

    // 1. Peer A sends ping -> receives pong
    await coordinator.handleMessage(
      "fp-peer-a",
      JSON.stringify({ type: "ping", senderFingerprint: "fp-peer-a" }),
    );
    expect(mockSocketA.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"pong"'),
    );

    // 2. Peer A sends targeted message to Peer B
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

    // 3. Peer A leaves -> Peer B receives departure notification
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
      const coordinator = new RoomCoordinator(null, {});

      // 1. Mallory tries to join Alice's personal room user_<alice.fp> claiming her own fp -> 403
      const hijackResp = await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${alice.fp}/ws?fp=${mallory.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      expect(hijackResp.status).toBe(403);

      // 2. Mallory claims Alice's fp on Alice's personal room and signs with Mallory's key -> rejected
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
      expect(malloryServerSock).toBeDefined();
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

      // 3. Real Alice connects and completes valid Ed25519 challenge-response -> auth_ok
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

      // 4. Close immediately if unauthenticated client sends non-auth frame
      await coordinator.fetch(
        new Request(
          `https://sig.example/api/room/user_${mallory.fp}/ws?fp=${mallory.fp}`,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const unauthSock = sockMap.get(mallory.fp)!;
      await coordinator.handleMessage(
        mallory.fp,
        JSON.stringify({
          type: "mailbox_fetch",
          senderFingerprint: mallory.fp,
        }),
      );
      expect(unauthSock.close).toHaveBeenCalledWith(4401, "AUTH_REQUIRED");
    } finally {
      (globalThis as Record<string, unknown>)["WebSocketPair"] = originalWSP;
      globalThis.Response = originalResponse;
    }
  });

  it("RoomCoordinator should manage ephemeral offline mailbox with 24h TTL and purge", async () => {
    const coordinator = new RoomCoordinator(null, {});
    const mockSocketBob = createMockWebSocket();
    const authSet = (
      coordinator as unknown as { authenticatedFps: Set<string> }
    ).authenticatedFps;
    authSet.add("fp-alice");
    authSet.add("fp-bob");

    // 1. Alice deposits an encrypted envelope for offline Bob
    await coordinator.handleMessage(
      "fp-alice",
      JSON.stringify({
        type: "mailbox_deposit",
        senderFingerprint: "fp-alice",
        targetFingerprint: "fp-bob",
        data: "encrypted-envelope-blob-content",
      }),
    );

    expect(coordinator.getMailboxCount()).toBe(1);

    // 2. Bob connects and fetches mailbox messages
    const socketsMap = (
      coordinator as unknown as { sockets: Map<string, WebSocket> }
    ).sockets;
    socketsMap.set("fp-bob", mockSocketBob);

    await coordinator.handleMessage(
      "fp-bob",
      JSON.stringify({
        type: "mailbox_fetch",
        senderFingerprint: "fp-bob",
      }),
    );

    expect(mockSocketBob.send).toHaveBeenCalledWith(
      expect.stringContaining('"type":"mailbox_deliver"'),
    );
    expect(mockSocketBob.send).toHaveBeenCalledWith(
      expect.stringContaining("encrypted-envelope-blob-content"),
    );

    // Mailbox is purged after delivery
    expect(coordinator.getMailboxCount()).toBe(0);

    // 3. Test TTL expiration
    const mailboxMap = (
      coordinator as unknown as {
        mailbox: Map<string, { expiresAt: number }>;
      }
    ).mailbox;
    mailboxMap.set("expired-msg", { expiresAt: Date.now() - 1000 });
    expect(coordinator.getMailboxCount()).toBe(1);
    const purged = coordinator.purgeExpiredMailbox();
    expect(purged).toBe(1);
    expect(coordinator.getMailboxCount()).toBe(0);
  });
});
