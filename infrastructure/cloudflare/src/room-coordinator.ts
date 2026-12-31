import {
  SIGNALING_LIMITS,
  validateSignalingMessage,
  type SignalingRoomMessage,
  type MailboxRecord,
} from "./index";

export interface Env {
  ROOM_COORDINATOR?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(req: Request): Promise<Response> };
  };
}

export interface ClientAttachment {
  fingerprint: string;
  joinedAt: number;
  authenticated: boolean;
  roomId: string;
  nonce?: string;
}

interface PendingAuth {
  nonce: string;
  roomId: string;
  claimedFp: string;
  createdAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface DurableObjectStorageLike {
  get?<T>(key: string): Promise<T | undefined>;
  put?(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<boolean>;
  list?<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
  setAlarm?(time: number): Promise<void>;
  deleteAll?(): Promise<void>;
}

export interface DurableObjectStateLike {
  acceptWebSocket?(ws: WebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): WebSocket[];
  getTags?(ws: WebSocket): string[];
  setWebSocketAutoResponse?(pair: unknown): void;
  storage?: DurableObjectStorageLike;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function generateNonceHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as ArrayBuffer,
  );
  return bytesToHex(new Uint8Array(digest));
}

async function verifyEd25519Challenge(
  edPkBytes: Uint8Array,
  sigBytes: Uint8Array,
  messageBytes: Uint8Array,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      edPkBytes as unknown as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      sigBytes as unknown as ArrayBuffer,
      messageBytes as unknown as ArrayBuffer,
    );
  } catch {
    return false;
  }
}

export const MAILBOX_KEY_PREFIX = "mbx:";

export function makeMailboxKey(
  recipientFp: string,
  timestamp: number,
  id: string,
): string {
  const paddedTs = String(timestamp).padStart(15, "0");
  return `${MAILBOX_KEY_PREFIX}${recipientFp}:${paddedTs}:${id}`;
}

export class RoomCoordinator {
  private sockets = new Map<string, WebSocket>();
  private authenticatedFps = new Set<string>();
  private pendingAuth = new Map<string, PendingAuth>();
  private rateLimits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    public state: DurableObjectStateLike | null,
    public env: Env,
  ) {
    // Enable zero-wake ping/pong auto-response on Cloudflare hibernation sockets
    if (this.state?.setWebSocketAutoResponse) {
      const PairCtor = (
        globalThis as unknown as {
          WebSocketRequestResponsePair?: new (
            req: string,
            res: string,
          ) => unknown;
        }
      ).WebSocketRequestResponsePair;
      if (PairCtor) {
        this.state.setWebSocketAutoResponse(new PairCtor("ping", "pong"));
      }
    }
  }

  private getStorage(): DurableObjectStorageLike | undefined {
    return this.state?.storage;
  }

  private checkFingerprintRateLimit(fingerprint: string): boolean {
    const now = Date.now();
    const rec = this.rateLimits.get(fingerprint);
    if (!rec || now >= rec.resetAt) {
      this.rateLimits.set(fingerprint, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (rec.count >= SIGNALING_LIMITS.RATE_LIMIT_PER_MINUTE) {
      return false;
    }
    rec.count += 1;
    return true;
  }

  private getSocket(fingerprint: string): WebSocket | undefined {
    let ws = this.sockets.get(fingerprint);
    if ((!ws || ws.readyState !== 1) && this.state?.getWebSockets) {
      const list = this.state.getWebSockets(fingerprint);
      const first = list && list.length > 0 ? list[0] : undefined;
      if (first && first.readyState === 1) {
        ws = first;
        this.sockets.set(fingerprint, ws);
      }
    }
    return ws && ws.readyState === 1 ? ws : undefined;
  }

  public getClientCount(): number {
    return this.getAllSockets().size;
  }

  private getAllSockets(): Map<string, WebSocket> {
    const result = new Map<string, WebSocket>();
    for (const [fp, ws] of this.sockets.entries()) {
      if (ws.readyState === 1) result.set(fp, ws);
    }
    if (this.state?.getWebSockets) {
      for (const ws of this.state.getWebSockets()) {
        if (ws.readyState === 1) {
          const tags = this.state.getTags ? this.state.getTags(ws) : [];
          const firstTag = tags && tags.length > 0 ? tags[0] : undefined;
          if (firstTag) {
            result.set(firstTag, ws);
            this.sockets.set(firstTag, ws);
          }
        }
      }
    }
    return result;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal Inter-DO message delivery endpoint
    if (url.pathname === "/deliver" || url.pathname === "/internal/deliver") {
      try {
        const msg = (await request.json()) as SignalingRoomMessage;
        if (!msg.targetFingerprint) {
          return new Response("Missing targetFingerprint", { status: 400 });
        }
        const targetSocket = this.authenticatedFps.has(msg.targetFingerprint)
          ? this.getSocket(msg.targetFingerprint)
          : undefined;
        if (targetSocket) {
          targetSocket.send(JSON.stringify(msg));
          return new Response(JSON.stringify({ status: "delivered_live" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        } else if (
          msg.type === "chat_message" ||
          msg.type === "mailbox_deposit"
        ) {
          const ok = await this.depositMailbox(
            msg.senderFingerprint,
            msg.targetFingerprint,
            msg.data,
          );
          return new Response(
            JSON.stringify({
              status: ok ? "deposited_mailbox" : "mailbox_capacity_exceeded",
            }),
            {
              status: ok ? 200 : 429,
              headers: { "Content-Type": "application/json" },
            },
          );
        } else {
          return new Response(JSON.stringify({ status: "peer_offline" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      } catch (err) {
        return new Response(String(err), { status: 500 });
      }
    }

    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade request", {
        status: 426,
      });
    }

    const roomMatch = url.pathname.match(/^\/api\/room\/([^/]+)\/ws$/);
    const roomId = roomMatch?.[1] ? decodeURIComponent(roomMatch[1]) : "";
    const fingerprint = url.searchParams.get("fp");
    if (!fingerprint || fingerprint.length < 16) {
      return new Response('Missing or invalid "fp" fingerprint parameter', {
        status: 400,
      });
    }

    // Fail-fast: reject non-owner trying to join a user_<fp> personal room
    if (roomId.startsWith("user_") && roomId.slice(5) !== fingerprint) {
      return new Response(
        JSON.stringify({ error: "FORBIDDEN_ROOM_OWNERSHIP" }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    const activeSockets = this.getAllSockets();
    if (
      activeSockets.size >= SIGNALING_LIMITS.MAX_CLIENTS_PER_ROOM &&
      !activeSockets.has(fingerprint)
    ) {
      return new Response(
        JSON.stringify({
          error: "ROOM_CAPACITY_EXCEEDED",
          maxClients: SIGNALING_LIMITS.MAX_CLIENTS_PER_ROOM,
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    type WSWithAccept = WebSocket & { accept?: () => void };
    const globalObj = globalThis as unknown as {
      WebSocketPair: new () => [WebSocket, WSWithAccept];
    };
    const pair = new globalObj.WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    if (this.state?.acceptWebSocket) {
      this.state.acceptWebSocket(server, [fingerprint]);
    } else if (server.accept) {
      server.accept();
    }

    this.sockets.set(fingerprint, server);

    const nonce = generateNonceHex();
    const authTimer = setTimeout(() => {
      if (!this.authenticatedFps.has(fingerprint)) {
        this.rejectAndClose(fingerprint, server, "AUTH_TIMEOUT");
      }
    }, SIGNALING_LIMITS.AUTH_TIMEOUT_MS);

    this.pendingAuth.set(fingerprint, {
      nonce,
      roomId,
      claimedFp: fingerprint,
      createdAt: Date.now(),
      timer: authTimer,
    });

    try {
      server.send(
        JSON.stringify({
          type: "challenge",
          senderFingerprint: "server",
          roomId,
          data: { nonce, roomId },
        }),
      );
    } catch {
      this.rejectAndClose(fingerprint, server, "CHALLENGE_SEND_FAILED");
    }

    await this.scheduleNextAlarm();
    this.setupSocketListeners(server, fingerprint);

    return new Response(null, {
      status: 101,
      webSocket: client,
    } as unknown as ResponseInit);
  }

  private rejectAndClose(
    fingerprint: string,
    ws: WebSocket,
    errorCode: string,
  ): void {
    const pending = this.pendingAuth.get(fingerprint);
    if (pending?.timer) clearTimeout(pending.timer);
    this.pendingAuth.delete(fingerprint);
    this.authenticatedFps.delete(fingerprint);
    this.sockets.delete(fingerprint);
    try {
      if (ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: "auth_error",
            senderFingerprint: "server",
            data: { error: errorCode },
          }),
        );
      }
      ws.close?.(4401, errorCode);
    } catch {
      // Socket already closed
    }
  }

  private async verifyAuthMessage(
    senderFp: string,
    msg: SignalingRoomMessage,
    ws: WebSocket,
  ): Promise<boolean> {
    const pending = this.pendingAuth.get(senderFp);
    if (!pending) {
      this.rejectAndClose(senderFp, ws, "NO_PENDING_CHALLENGE");
      return false;
    }

    if (Date.now() - pending.createdAt > SIGNALING_LIMITS.AUTH_TIMEOUT_MS) {
      this.rejectAndClose(senderFp, ws, "AUTH_TIMEOUT");
      return false;
    }

    const data = msg.data as
      { edPk?: unknown; sig?: unknown; ts?: unknown } | undefined;
    if (
      !data ||
      typeof data.edPk !== "string" ||
      typeof data.sig !== "string" ||
      typeof data.ts !== "number"
    ) {
      this.rejectAndClose(senderFp, ws, "INVALID_AUTH_PAYLOAD");
      return false;
    }

    if (Math.abs(Date.now() - data.ts) > SIGNALING_LIMITS.AUTH_CLOCK_SKEW_MS) {
      this.rejectAndClose(senderFp, ws, "AUTH_TIMESTAMP_SKEW");
      return false;
    }

    let edPkBytes: Uint8Array;
    let sigBytes: Uint8Array;
    try {
      edPkBytes = hexToBytes(data.edPk);
      sigBytes = hexToBytes(data.sig);
    } catch {
      this.rejectAndClose(senderFp, ws, "INVALID_AUTH_ENCODING");
      return false;
    }

    if (edPkBytes.byteLength !== 32 || sigBytes.byteLength !== 64) {
      this.rejectAndClose(senderFp, ws, "INVALID_KEY_OR_SIG_LENGTH");
      return false;
    }

    const derivedFp = await computeSha256Hex(edPkBytes);
    if (derivedFp !== pending.claimedFp) {
      this.rejectAndClose(senderFp, ws, "FINGERPRINT_MISMATCH");
      return false;
    }

    if (
      pending.roomId.startsWith("user_") &&
      pending.roomId.slice(5) !== derivedFp
    ) {
      this.rejectAndClose(senderFp, ws, "FORBIDDEN_ROOM_OWNERSHIP");
      return false;
    }

    const canonical = `${pending.nonce}|${pending.roomId}|${data.ts}`;
    const valid = await verifyEd25519Challenge(
      edPkBytes,
      sigBytes,
      new TextEncoder().encode(canonical),
    );
    if (!valid) {
      this.rejectAndClose(senderFp, ws, "INVALID_AUTH_SIGNATURE");
      return false;
    }

    if (pending.timer) clearTimeout(pending.timer);
    this.pendingAuth.delete(senderFp);
    this.authenticatedFps.add(senderFp);

    if (ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "auth_ok",
          senderFingerprint: "server",
          roomId: pending.roomId,
        }),
      );
    }

    const existingPeers = Array.from(this.getAllSockets().keys()).filter(
      (fp) => fp !== senderFp && this.authenticatedFps.has(fp),
    );
    if (existingPeers.length > 0 && ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "room_peers",
          senderFingerprint: "server",
          data: { peers: existingPeers },
        }),
      );
    }

    await this.deliverPendingMailbox(senderFp, ws);
    return true;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    let fingerprint = "";
    if (this.state?.getTags) {
      const tags = this.state.getTags(ws);
      if (tags && tags.length > 0 && tags[0]) fingerprint = tags[0];
    }
    if (!fingerprint) {
      for (const [fp, s] of this.sockets.entries()) {
        if (s === ws) {
          fingerprint = fp;
          break;
        }
      }
    }
    if (fingerprint) {
      await this.handleMessage(fingerprint, message);
    }
  }

  async webSocketClose(ws: WebSocket) {
    let fingerprint = "";
    if (this.state?.getTags) {
      const tags = this.state.getTags(ws);
      if (tags && tags.length > 0 && tags[0]) fingerprint = tags[0];
    }
    if (!fingerprint) {
      for (const [fp, s] of this.sockets.entries()) {
        if (s === ws) {
          fingerprint = fp;
          break;
        }
      }
    }
    if (fingerprint) {
      this.handleClose(fingerprint);
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  private setupSocketListeners(ws: WebSocket, fingerprint: string) {
    ws.addEventListener("message", (event: MessageEvent) => {
      void this.handleMessage(fingerprint, event.data as string | ArrayBuffer);
    });

    ws.addEventListener("close", () => {
      this.handleClose(fingerprint);
    });

    ws.addEventListener("error", () => {
      this.handleClose(fingerprint);
    });
  }

  public isAuthenticated(fingerprint: string): boolean {
    return this.authenticatedFps.has(fingerprint);
  }

  public async handleMessage(senderFp: string, rawData: string | ArrayBuffer) {
    if (typeof rawData !== "string") return;
    if (rawData.length > SIGNALING_LIMITS.MAX_MESSAGE_BYTES) return;

    // Fast path for plain text heartbeat
    if (rawData === "ping") {
      const sock = this.getSocket(senderFp);
      if (sock && sock.readyState === 1) sock.send("pong");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    if (!validateSignalingMessage(parsed)) return;

    const msg: SignalingRoomMessage = parsed;
    const senderSocket = this.getSocket(senderFp);

    if (msg.type === "auth") {
      if (senderSocket) {
        await this.verifyAuthMessage(senderFp, msg, senderSocket);
      }
      return;
    }

    if (!this.authenticatedFps.has(senderFp)) {
      if (senderSocket && this.pendingAuth.has(senderFp)) {
        this.rejectAndClose(senderFp, senderSocket, "AUTH_REQUIRED");
      }
      return;
    }

    // Per-fingerprint rate limit inside DO
    if (!this.checkFingerprintRateLimit(senderFp)) {
      if (senderSocket && senderSocket.readyState === 1) {
        senderSocket.send(
          JSON.stringify({
            type: "auth_error",
            senderFingerprint: "server",
            data: { error: "RATE_LIMIT_EXCEEDED" },
          }),
        );
      }
      return;
    }

    if (msg.type === "ping") {
      if (senderSocket && senderSocket.readyState === 1) {
        senderSocket.send(
          JSON.stringify({ type: "pong", senderFingerprint: "server" }),
        );
      }
      return;
    }

    if (msg.type === "mailbox_ack") {
      const ackData = msg.data as { ids?: unknown } | undefined;
      if (Array.isArray(ackData?.ids)) {
        const validIds = ackData.ids.filter(
          (id): id is string => typeof id === "string",
        );
        await this.acknowledgeMailbox(senderFp, validIds);
      }
      return;
    }

    if (
      msg.type === "chat_message" ||
      msg.type === "chat_ack" ||
      msg.type === "call_signal"
    ) {
      if (!msg.targetFingerprint) return;
      const targetSocket = this.authenticatedFps.has(msg.targetFingerprint)
        ? this.getSocket(msg.targetFingerprint)
        : undefined;
      if (targetSocket) {
        targetSocket.send(
          JSON.stringify({
            ...msg,
            senderFingerprint: senderFp,
          }),
        );
      } else {
        await this.forwardOrDeposit(senderFp, msg);
      }
      return;
    }

    if (msg.type === "mailbox_deposit") {
      if (!msg.targetFingerprint) return;
      await this.depositMailbox(senderFp, msg.targetFingerprint, msg.data);
      return;
    }

    if (msg.type === "mailbox_fetch") {
      if (senderSocket) {
        await this.deliverPendingMailbox(senderFp, senderSocket);
      }
      return;
    }

    if (msg.targetFingerprint) {
      const targetSocket = this.authenticatedFps.has(msg.targetFingerprint)
        ? this.getSocket(msg.targetFingerprint)
        : undefined;
      if (targetSocket) {
        targetSocket.send(
          JSON.stringify({
            ...msg,
            senderFingerprint: senderFp,
          }),
        );
      } else {
        await this.forwardOrDeposit(senderFp, msg);
      }
      return;
    }

    const allSockets = this.getAllSockets();
    for (const [otherFp, socket] of allSockets.entries()) {
      if (
        otherFp !== senderFp &&
        this.authenticatedFps.has(otherFp) &&
        socket.readyState === 1
      ) {
        socket.send(
          JSON.stringify({
            ...msg,
            senderFingerprint: senderFp,
          }),
        );
      }
    }
  }

  public handleClose(fingerprint: string) {
    const pending = this.pendingAuth.get(fingerprint);
    if (pending?.timer) clearTimeout(pending.timer);
    this.pendingAuth.delete(fingerprint);
    const wasAuth = this.authenticatedFps.delete(fingerprint);
    this.sockets.delete(fingerprint);

    if (!wasAuth) return;

    const allSockets = this.getAllSockets();
    for (const [otherFp, socket] of allSockets.entries()) {
      if (this.authenticatedFps.has(otherFp) && socket.readyState === 1) {
        socket.send(
          JSON.stringify({
            type: "leave",
            senderFingerprint: fingerprint,
          }),
        );
      }
    }
  }

  private async forwardOrDeposit(senderFp: string, msg: SignalingRoomMessage) {
    if (!msg.targetFingerprint) return;

    if (this.env?.ROOM_COORDINATOR) {
      try {
        const targetRoom = `user_${msg.targetFingerprint}`;
        const targetId = this.env.ROOM_COORDINATOR.idFromName(targetRoom);
        const targetStub = this.env.ROOM_COORDINATOR.get(targetId);
        await targetStub.fetch(
          new Request("http://internal/deliver", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...msg,
              senderFingerprint: senderFp,
            }),
          }),
        );
        return;
      } catch (err) {
        console.error(`[DO] Inter-DO fetch failed:`, err);
      }
    }

    if (msg.type === "chat_message" || msg.type === "mailbox_deposit") {
      await this.depositMailbox(senderFp, msg.targetFingerprint, msg.data);
    }
  }

  /**
   * Delivers pending records for recipient WITHOUT deleting them.
   * Records are removed only after recipient sends `mailbox_ack { ids }`.
   */
  private async deliverPendingMailbox(
    fingerprint: string,
    socket: WebSocket,
  ): Promise<void> {
    await this.purgeExpiredMailbox();
    const storage = this.getStorage();
    if (!storage?.list) return;

    const pending: MailboxRecord[] = [];
    const prefix = `${MAILBOX_KEY_PREFIX}${fingerprint}:`;
    try {
      const stored = await storage.list<MailboxRecord>({ prefix });
      const now = Date.now();
      for (const [key, record] of stored.entries()) {
        if (record.expiresAt <= now) {
          if (storage.delete) await storage.delete(key);
          continue;
        }
        pending.push(record);
      }
    } catch (err) {
      console.warn("[DO] Failed reading mailbox from storage:", err);
      return;
    }

    if (pending.length > 0 && socket.readyState === 1) {
      socket.send(
        JSON.stringify({
          type: "mailbox_deliver",
          senderFingerprint: "server",
          mailboxMessages: pending,
        }),
      );
    }
  }

  /**
   * Deletes mailbox records owned by `recipientFp` whose IDs appear in `ids`.
   */
  public async acknowledgeMailbox(
    recipientFp: string,
    ids: string[],
  ): Promise<number> {
    const storage = this.getStorage();
    if (!storage?.list || !storage?.delete || ids.length === 0) return 0;

    const idSet = new Set(ids);
    const prefix = `${MAILBOX_KEY_PREFIX}${recipientFp}:`;
    let deleted = 0;
    const stored = await storage.list<MailboxRecord>({ prefix });
    for (const [key, record] of stored.entries()) {
      if (idSet.has(record.id)) {
        await storage.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  /**
   * Persists an offline encrypted envelope exclusively in DO storage.
   * Keyed `mbx:<recipientFp>:<ts>:<id>` with per-recipient and per-sender caps.
   */
  private async depositMailbox(
    senderFp: string,
    targetFp: string,
    data: unknown,
  ): Promise<boolean> {
    await this.purgeExpiredMailbox();
    const storage = this.getStorage();
    if (!storage?.put || !storage?.list) {
      console.warn("[DO] Storage unavailable; cannot deposit mailbox message");
      return false;
    }

    const prefix = `${MAILBOX_KEY_PREFIX}${targetFp}:`;
    const existing = await storage.list<MailboxRecord>({ prefix });
    let senderCount = 0;
    for (const record of existing.values()) {
      if (record.senderFingerprint === senderFp) senderCount += 1;
    }

    if (
      existing.size >= SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_ROOM ||
      senderCount >= SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_SENDER
    ) {
      const socket = this.getSocket(senderFp);
      if (socket && socket.readyState === 1) {
        socket.send(
          JSON.stringify({
            type: "mailbox_deliver",
            senderFingerprint: "server",
            data: { error: "MAILBOX_CAPACITY_EXCEEDED" },
          }),
        );
      }
      return false;
    }

    const now = Date.now();
    const id = `m_${now}_${Math.random().toString(36).substring(2, 8)}`;
    const record: MailboxRecord = {
      id,
      recipientFingerprint: targetFp,
      senderFingerprint: senderFp,
      envelope: typeof data === "string" ? data : JSON.stringify(data),
      createdAt: now,
      expiresAt: now + SIGNALING_LIMITS.MAILBOX_TTL_SECONDS * 1000,
    };

    const key = makeMailboxKey(targetFp, now, id);
    await storage.put(key, record);
    await this.scheduleNextAlarm();
    return true;
  }

  /**
   * Purges expired records directly from DO storage and returns the count purged.
   */
  public async purgeExpiredMailbox(now = Date.now()): Promise<number> {
    const storage = this.getStorage();
    if (!storage?.list || !storage?.delete) return 0;

    let purged = 0;
    const all = await storage.list<MailboxRecord>({
      prefix: MAILBOX_KEY_PREFIX,
    });
    for (const [key, record] of all.entries()) {
      if (record.expiresAt <= now) {
        await storage.delete(key);
        purged += 1;
      }
    }
    return purged;
  }

  public async getMailboxCount(recipientFp?: string): Promise<number> {
    const storage = this.getStorage();
    if (!storage?.list) return 0;
    const prefix = recipientFp
      ? `${MAILBOX_KEY_PREFIX}${recipientFp}:`
      : MAILBOX_KEY_PREFIX;
    const all = await storage.list<MailboxRecord>({ prefix });
    return all.size;
  }

  private async scheduleNextAlarm(): Promise<void> {
    const storage = this.getStorage();
    if (!storage?.setAlarm) return;

    let nextExpiry =
      Date.now() + SIGNALING_LIMITS.ROOM_EXPIRATION_SECONDS * 1000;

    if (storage.list) {
      const all = await storage.list<MailboxRecord>({
        prefix: MAILBOX_KEY_PREFIX,
      });
      for (const record of all.values()) {
        if (record.expiresAt < nextExpiry) {
          nextExpiry = record.expiresAt;
        }
      }
    }

    await storage.setAlarm(nextExpiry);
  }

  /**
   * Purges ONLY expired records from storage. NEVER calls deleteAll() while records remain!
   */
  async alarm(): Promise<void> {
    await this.purgeExpiredMailbox();
    const remaining = await this.getMailboxCount();
    if (remaining > 0) {
      await this.scheduleNextAlarm();
      return;
    }
    const active = this.getAllSockets();
    if (active.size === 0 && remaining === 0) {
      const storage = this.getStorage();
      if (storage?.deleteAll) {
        await storage.deleteAll();
      }
    }
  }
}

export { RoomCoordinator as RoomCoordinatorDO };
