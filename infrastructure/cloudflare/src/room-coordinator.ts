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

interface DurableObjectStateLike {
  acceptWebSocket?(ws: WebSocket, tags?: string[]): void;
  getWebSockets?(tag?: string): WebSocket[];
  getTags?(ws: WebSocket): string[];
  setWebSocketAutoResponse?(pair: unknown): void;
  storage?: {
    get?<T>(key: string): Promise<T | undefined>;
    put?(key: string, value: unknown): Promise<void>;
    delete?(key: string): Promise<boolean>;
    list?<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
    setAlarm?(time: number): Promise<void>;
    deleteAll?(): Promise<void>;
  };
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

export class RoomCoordinator {
  private sockets = new Map<string, WebSocket>();
  private authenticatedFps = new Set<string>();
  private pendingAuth = new Map<string, PendingAuth>();
  private mailbox = new Map<string, MailboxRecord>();

  constructor(
    public state: DurableObjectStateLike | null,
    public env: Env,
  ) {}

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
          await this.depositMailbox(
            msg.senderFingerprint,
            msg.targetFingerprint,
            msg.data,
          );
          return new Response(JSON.stringify({ status: "deposited_mailbox" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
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

    // Check room capacity limit (Fail-closed mesh scaling rule: max 8 clients per room)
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

    // Cloudflare Hibernation support
    if (this.state?.acceptWebSocket) {
      this.state.acceptWebSocket(server, [fingerprint]);
    } else if (server.accept) {
      server.accept();
    }

    this.sockets.set(fingerprint, server);

    // Issue cryptographic Ed25519 challenge BEFORE accepting any frames or delivering mail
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

    // Schedule cleanup alarm (15 minutes from now)
    if (this.state?.storage?.setAlarm) {
      const expiration =
        Date.now() + SIGNALING_LIMITS.ROOM_EXPIRATION_SECONDS * 1000;
      await this.state.storage.setAlarm(expiration);
    }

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

    // Send auth_ok
    if (ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "auth_ok",
          senderFingerprint: "server",
          roomId: pending.roomId,
        }),
      );
    }

    // Now inform the authenticated client of existing authenticated peers in the room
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

    // Deliver any pending offline messages from mailbox only AFTER auth succeeds
    await this.deliverPendingMailbox(senderFp, ws);
    return true;
  }

  // --- Cloudflare Hibernation Handlers ---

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

  /**
   * Test helper / internal check for whether a fingerprint completed Ed25519 challenge-response.
   */
  public isAuthenticated(fingerprint: string): boolean {
    return this.authenticatedFps.has(fingerprint);
  }

  public async handleMessage(senderFp: string, rawData: string | ArrayBuffer) {
    if (typeof rawData !== "string") return;
    if (rawData.length > SIGNALING_LIMITS.MAX_MESSAGE_BYTES) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    if (!validateSignalingMessage(parsed)) return;

    const msg: SignalingRoomMessage = parsed;
    const senderSocket = this.getSocket(senderFp);

    // Handle Ed25519 challenge-response authentication
    if (msg.type === "auth") {
      if (senderSocket) {
        await this.verifyAuthMessage(senderFp, msg, senderSocket);
      }
      return;
    }

    // Drop ANY non-auth frame from an unauthenticated socket (except when there's a pending challenge)
    if (!this.authenticatedFps.has(senderFp)) {
      if (senderSocket && this.pendingAuth.has(senderFp)) {
        this.rejectAndClose(senderFp, senderSocket, "AUTH_REQUIRED");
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

    // Direct relay or Inter-DO forwarding to target peer (offers, answers, candidates)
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

    // Broadcast to all other authenticated peers in the room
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

    // Broadcast peer departure to authenticated peers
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

  private async deliverPendingMailbox(fingerprint: string, socket: WebSocket) {
    this.purgeExpiredMailbox();
    const pending: MailboxRecord[] = [];
    for (const [id, record] of this.mailbox.entries()) {
      if (record.recipientFingerprint === fingerprint) {
        pending.push(record);
        this.mailbox.delete(id);
      }
    }

    if (this.state?.storage?.list) {
      try {
        const stored = await this.state.storage.list<MailboxRecord>({
          prefix: "mbx_",
        });
        for (const [key, record] of stored.entries()) {
          if (record.recipientFingerprint === fingerprint) {
            pending.push(record);
            if (this.state.storage.delete) {
              await this.state.storage.delete(key);
            }
          }
        }
      } catch (err) {
        console.warn("[DO] Failed reading mailbox from storage:", err);
      }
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

  private async depositMailbox(
    senderFp: string,
    targetFp: string,
    data: unknown,
  ) {
    this.purgeExpiredMailbox();
    if (this.mailbox.size >= SIGNALING_LIMITS.MAX_MAILBOX_MESSAGES_PER_ROOM) {
      const socket = this.getSocket(senderFp);
      if (socket) {
        socket.send(
          JSON.stringify({
            type: "mailbox_deliver",
            senderFingerprint: "server",
            data: { error: "MAILBOX_CAPACITY_EXCEEDED" },
          }),
        );
      }
      return;
    }

    const id = `mbx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = Date.now();
    const record: MailboxRecord = {
      id,
      recipientFingerprint: targetFp,
      senderFingerprint: senderFp,
      envelope: typeof data === "string" ? data : JSON.stringify(data),
      createdAt: now,
      expiresAt: now + SIGNALING_LIMITS.MAILBOX_TTL_SECONDS * 1000,
    };
    this.mailbox.set(id, record);

    if (this.state?.storage?.put) {
      try {
        await this.state.storage.put(id, record);
      } catch (err) {
        console.warn("[DO] Failed writing mailbox to storage:", err);
      }
    }
  }

  public purgeExpiredMailbox(): number {
    const now = Date.now();
    let purged = 0;
    for (const [id, record] of this.mailbox.entries()) {
      if (record.expiresAt <= now) {
        this.mailbox.delete(id);
        purged++;
      }
    }
    return purged;
  }

  public getMailboxCount(): number {
    return this.mailbox.size;
  }

  async alarm() {
    this.purgeExpiredMailbox();
    const active = this.getAllSockets();
    if (active.size === 0 && this.mailbox.size === 0) {
      if (this.state?.storage?.deleteAll) {
        await this.state.storage.deleteAll();
      }
    }
  }
}

export { RoomCoordinator as RoomCoordinatorDO };
