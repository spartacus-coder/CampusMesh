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

/**
 * Persisted via WebSocket.serializeAttachment() so authentication state
 * survives Cloudflare Durable Object hibernation restarts.
 */
export interface ClientAttachment {
  connId: string;
  fp: string;
  roomId: string;
  authenticated: boolean;
  nonce?: string | undefined;
  createdAt: number;
}

export interface WebSocketWithAttachment extends WebSocket {
  accept?(): void;
  serializeAttachment?(attachment: unknown): void;
  deserializeAttachment?(): unknown;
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

function generateConnId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `c_${bytesToHex(bytes)}`;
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
  /** Strictly authenticated sockets keyed by verified fingerprint */
  private sockets = new Map<string, WebSocketWithAttachment>();
  /** Separate pending (unauthenticated) sockets keyed by unique connId */
  private pendingSockets = new Map<
    string,
    { ws: WebSocketWithAttachment; attachment: ClientAttachment }
  >();
  private rateLimits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    public state: DurableObjectStateLike | null,
    public env: Env,
  ) {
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
    // Rebuild authenticated & pending socket tables on DO wake-from-hibernation
    this.hydrateSocketsFromState();
  }

  private readAttachment(ws: WebSocketWithAttachment): ClientAttachment | null {
    if (typeof ws.deserializeAttachment !== "function") return null;
    try {
      const raw =
        ws.deserializeAttachment() as Partial<ClientAttachment> | null;
      if (
        raw &&
        typeof raw.fp === "string" &&
        typeof raw.connId === "string" &&
        typeof raw.authenticated === "boolean" &&
        typeof raw.createdAt === "number"
      ) {
        return {
          connId: raw.connId,
          fp: raw.fp,
          roomId: typeof raw.roomId === "string" ? raw.roomId : "",
          authenticated: raw.authenticated,
          ...(typeof raw.nonce === "string" ? { nonce: raw.nonce } : {}),
          createdAt: raw.createdAt,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  private writeAttachment(
    ws: WebSocketWithAttachment,
    attachment: ClientAttachment,
  ): void {
    if (typeof ws.serializeAttachment === "function") {
      try {
        ws.serializeAttachment(attachment);
      } catch {
        // Ignore if mock/socket doesn't support attachments
      }
    }
  }

  /**
   * Rebuilds in-memory authenticated and pending maps from Durable Object hibernation state.
   */
  public hydrateSocketsFromState(): void {
    if (!this.state?.getWebSockets) return;
    for (const rawWs of this.state.getWebSockets()) {
      const ws = rawWs as WebSocketWithAttachment;
      if (ws.readyState !== 1) continue;
      const att = this.readAttachment(ws);
      if (!att) continue;
      if (att.authenticated) {
        this.sockets.set(att.fp, ws);
        this.pendingSockets.delete(att.connId);
      } else {
        this.pendingSockets.set(att.connId, { ws, attachment: att });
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

  /** Returns ONLY an authenticated socket for `fingerprint`. */
  private getAuthenticatedSocket(
    fingerprint: string,
  ): WebSocketWithAttachment | undefined {
    this.hydrateSocketsFromState();
    const ws = this.sockets.get(fingerprint);
    return ws && ws.readyState === 1 ? ws : undefined;
  }

  private getAllAuthenticatedSockets(): Map<string, WebSocketWithAttachment> {
    this.hydrateSocketsFromState();
    const result = new Map<string, WebSocketWithAttachment>();
    for (const [fp, ws] of this.sockets.entries()) {
      if (ws.readyState === 1) result.set(fp, ws);
    }
    return result;
  }

  public getClientCount(): number {
    return this.getAllAuthenticatedSockets().size;
  }

  public isAuthenticated(fingerprint: string): boolean {
    return Boolean(this.getAuthenticatedSocket(fingerprint));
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
        const targetSocket = this.getAuthenticatedSocket(msg.targetFingerprint);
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

    const activeSockets = this.getAllAuthenticatedSockets();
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

    const globalObj = globalThis as unknown as {
      WebSocketPair: new () => [
        WebSocketWithAttachment,
        WebSocketWithAttachment,
      ];
    };
    const pair = new globalObj.WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    const connId = generateConnId();
    const nonce = generateNonceHex();
    const attachment: ClientAttachment = {
      connId,
      fp: fingerprint,
      roomId,
      authenticated: false,
      nonce,
      createdAt: Date.now(),
    };

    if (this.state?.acceptWebSocket) {
      this.state.acceptWebSocket(server, [`pending:${connId}`]);
    } else if (server.accept) {
      server.accept();
    }
    this.writeAttachment(server, attachment);

    // Keep pending socket strictly SEPARATE from authenticated this.sockets!
    // An unauthenticated socket NEVER replaces or routes for an existing fp.
    this.pendingSockets.set(connId, { ws: server, attachment });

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
      this.rejectPendingSocket(connId, server, "CHALLENGE_SEND_FAILED");
    }

    await this.scheduleNextAlarm(
      attachment.createdAt + SIGNALING_LIMITS.AUTH_TIMEOUT_MS,
    );
    this.setupSocketListeners(server, connId, fingerprint);

    return new Response(null, {
      status: 101,
      webSocket: client,
    } as unknown as ResponseInit);
  }

  /**
   * Closes ONLY a pending unauthenticated socket — NEVER touches an existing
   * authenticated socket for the same claimed fingerprint.
   */
  private rejectPendingSocket(
    connId: string,
    ws: WebSocketWithAttachment,
    errorCode: string,
  ): void {
    this.pendingSockets.delete(connId);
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
    connId: string,
    pendingAtt: ClientAttachment,
    msg: SignalingRoomMessage,
    ws: WebSocketWithAttachment,
  ): Promise<boolean> {
    if (!pendingAtt.nonce) {
      this.rejectPendingSocket(connId, ws, "NO_PENDING_CHALLENGE");
      return false;
    }

    if (Date.now() - pendingAtt.createdAt > SIGNALING_LIMITS.AUTH_TIMEOUT_MS) {
      this.rejectPendingSocket(connId, ws, "AUTH_TIMEOUT");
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
      this.rejectPendingSocket(connId, ws, "INVALID_AUTH_PAYLOAD");
      return false;
    }

    if (Math.abs(Date.now() - data.ts) > SIGNALING_LIMITS.AUTH_CLOCK_SKEW_MS) {
      this.rejectPendingSocket(connId, ws, "AUTH_TIMESTAMP_SKEW");
      return false;
    }

    let edPkBytes: Uint8Array;
    let sigBytes: Uint8Array;
    try {
      edPkBytes = hexToBytes(data.edPk);
      sigBytes = hexToBytes(data.sig);
    } catch {
      this.rejectPendingSocket(connId, ws, "INVALID_AUTH_ENCODING");
      return false;
    }

    if (edPkBytes.byteLength !== 32 || sigBytes.byteLength !== 64) {
      this.rejectPendingSocket(connId, ws, "INVALID_KEY_OR_SIG_LENGTH");
      return false;
    }

    const derivedFp = await computeSha256Hex(edPkBytes);
    if (derivedFp !== pendingAtt.fp) {
      this.rejectPendingSocket(connId, ws, "FINGERPRINT_MISMATCH");
      return false;
    }

    if (
      pendingAtt.roomId.startsWith("user_") &&
      pendingAtt.roomId.slice(5) !== derivedFp
    ) {
      this.rejectPendingSocket(connId, ws, "FORBIDDEN_ROOM_OWNERSHIP");
      return false;
    }

    const canonical = `${pendingAtt.nonce}|${pendingAtt.roomId}|${data.ts}`;
    const valid = await verifyEd25519Challenge(
      edPkBytes,
      sigBytes,
      new TextEncoder().encode(canonical),
    );
    if (!valid) {
      this.rejectPendingSocket(connId, ws, "INVALID_AUTH_SIGNATURE");
      return false;
    }

    // Auth succeeded! NOW close any previous authenticated socket for this fp and promote new socket.
    this.pendingSockets.delete(connId);
    const oldSocket = this.sockets.get(derivedFp);
    if (oldSocket && oldSocket !== ws) {
      try {
        oldSocket.close?.(4000, "REPLACED_BY_NEW_SESSION");
      } catch {
        // Ignore close error on stale socket
      }
    }

    const authedAttachment: ClientAttachment = {
      connId,
      fp: derivedFp,
      roomId: pendingAtt.roomId,
      authenticated: true,
      createdAt: Date.now(),
    };
    this.writeAttachment(ws, authedAttachment);
    this.sockets.set(derivedFp, ws);

    if (ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "auth_ok",
          senderFingerprint: "server",
          roomId: pendingAtt.roomId,
        }),
      );
    }

    const existingPeers = Array.from(
      this.getAllAuthenticatedSockets().keys(),
    ).filter((fp) => fp !== derivedFp);
    if (existingPeers.length > 0 && ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: "room_peers",
          senderFingerprint: "server",
          data: { peers: existingPeers },
        }),
      );
    }

    await this.deliverPendingMailbox(derivedFp, ws);
    return true;
  }

  private findAttachmentForSocket(
    ws: WebSocketWithAttachment,
  ): ClientAttachment | null {
    const fromWs = this.readAttachment(ws);
    if (fromWs) return fromWs;
    for (const [connId, entry] of this.pendingSockets.entries()) {
      if (entry.ws === ws) return { ...entry.attachment, connId };
    }
    for (const [fp, s] of this.sockets.entries()) {
      if (s === ws) {
        return {
          connId: fp,
          fp,
          roomId: "",
          authenticated: true,
          createdAt: 0,
        };
      }
    }
    return null;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.hydrateSocketsFromState();
    const sock = ws as WebSocketWithAttachment;
    const att = this.findAttachmentForSocket(sock);
    if (!att) return;

    if (!att.authenticated) {
      // Enforce auth timeout lazily on wake/message (no setTimeout timers!)
      if (Date.now() - att.createdAt > SIGNALING_LIMITS.AUTH_TIMEOUT_MS) {
        this.rejectPendingSocket(att.connId, sock, "AUTH_TIMEOUT");
        return;
      }
      await this.handlePendingSocketMessage(att, sock, message);
      return;
    }

    await this.handleAuthenticatedMessage(att.fp, message);
  }

  async webSocketClose(ws: WebSocket) {
    const sock = ws as WebSocketWithAttachment;
    const att = this.findAttachmentForSocket(sock);
    if (!att) return;
    if (!att.authenticated) {
      this.pendingSockets.delete(att.connId);
      return;
    }
    // Only remove from authenticated map if this exact socket is still the active one
    if (this.sockets.get(att.fp) === sock) {
      this.handleClose(att.fp);
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  private setupSocketListeners(
    ws: WebSocketWithAttachment,
    connId: string,
    _claimedFp: string,
  ) {
    ws.addEventListener("message", (event: MessageEvent) => {
      void this.webSocketMessage(ws, event.data as string | ArrayBuffer);
    });

    ws.addEventListener("close", () => {
      this.pendingSockets.delete(connId);
      void this.webSocketClose(ws);
    });

    ws.addEventListener("error", () => {
      this.pendingSockets.delete(connId);
      void this.webSocketClose(ws);
    });
  }

  private async handlePendingSocketMessage(
    att: ClientAttachment,
    ws: WebSocketWithAttachment,
    rawData: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof rawData !== "string") {
      this.rejectPendingSocket(att.connId, ws, "AUTH_REQUIRED");
      return;
    }
    if (rawData.length > SIGNALING_LIMITS.MAX_MESSAGE_BYTES) {
      this.rejectPendingSocket(att.connId, ws, "PAYLOAD_TOO_LARGE");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      this.rejectPendingSocket(att.connId, ws, "INVALID_JSON");
      return;
    }
    if (!validateSignalingMessage(parsed) || parsed.type !== "auth") {
      this.rejectPendingSocket(att.connId, ws, "AUTH_REQUIRED");
      return;
    }
    await this.verifyAuthMessage(att.connId, att, parsed, ws);
  }

  /**
   * Public message entry point for authenticated callers (and direct unit tests).
   */
  public async handleMessage(senderFp: string, rawData: string | ArrayBuffer) {
    this.hydrateSocketsFromState();
    const authedSock = this.sockets.get(senderFp);
    if (!authedSock || authedSock.readyState !== 1) {
      return;
    }
    await this.handleAuthenticatedMessage(senderFp, rawData);
  }

  private async handleAuthenticatedMessage(
    senderFp: string,
    rawData: string | ArrayBuffer,
  ) {
    if (typeof rawData !== "string") return;
    if (rawData.length > SIGNALING_LIMITS.MAX_MESSAGE_BYTES) return;

    const senderSocket = this.getAuthenticatedSocket(senderFp);
    if (!senderSocket) return;

    if (rawData === "ping") {
      senderSocket.send("pong");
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

    if (!this.checkFingerprintRateLimit(senderFp)) {
      senderSocket.send(
        JSON.stringify({
          type: "auth_error",
          senderFingerprint: "server",
          data: { error: "RATE_LIMIT_EXCEEDED" },
        }),
      );
      return;
    }

    if (msg.type === "ping") {
      senderSocket.send(
        JSON.stringify({ type: "pong", senderFingerprint: "server" }),
      );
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
      const targetSocket = this.getAuthenticatedSocket(msg.targetFingerprint);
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
      await this.deliverPendingMailbox(senderFp, senderSocket);
      return;
    }

    if (msg.targetFingerprint) {
      const targetSocket = this.getAuthenticatedSocket(msg.targetFingerprint);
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

    const allSockets = this.getAllAuthenticatedSockets();
    for (const [otherFp, socket] of allSockets.entries()) {
      if (otherFp !== senderFp && socket.readyState === 1) {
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
    const removed = this.sockets.delete(fingerprint);
    if (!removed) return;

    const allSockets = this.getAllAuthenticatedSockets();
    for (const socket of allSockets.values()) {
      if (socket.readyState === 1) {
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

  private async deliverPendingMailbox(
    fingerprint: string,
    socket: WebSocketWithAttachment,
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
      const socket = this.getAuthenticatedSocket(senderFp);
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

  /**
   * Purges expired pending (unauthenticated) sockets without relying on setTimeout timers.
   */
  public purgeExpiredPendingAuth(now = Date.now()): number {
    this.hydrateSocketsFromState();
    let closed = 0;
    for (const [connId, entry] of Array.from(this.pendingSockets.entries())) {
      if (now - entry.attachment.createdAt > SIGNALING_LIMITS.AUTH_TIMEOUT_MS) {
        this.rejectPendingSocket(connId, entry.ws, "AUTH_TIMEOUT");
        closed += 1;
      }
    }
    return closed;
  }

  private async scheduleNextAlarm(earliestHint?: number): Promise<void> {
    const storage = this.getStorage();
    if (!storage?.setAlarm) return;

    let nextExpiry =
      Date.now() + SIGNALING_LIMITS.ROOM_EXPIRATION_SECONDS * 1000;
    if (earliestHint !== undefined && earliestHint < nextExpiry) {
      nextExpiry = earliestHint;
    }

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

  async alarm(): Promise<void> {
    this.hydrateSocketsFromState();
    // Clean up unauthenticated sockets that exceeded AUTH_TIMEOUT_MS across hibernation
    this.purgeExpiredPendingAuth();
    await this.purgeExpiredMailbox();

    const remaining = await this.getMailboxCount();
    if (remaining > 0) {
      await this.scheduleNextAlarm();
      return;
    }
    const active = this.getAllAuthenticatedSockets();
    if (
      active.size === 0 &&
      this.pendingSockets.size === 0 &&
      remaining === 0
    ) {
      const storage = this.getStorage();
      if (storage?.deleteAll) {
        await storage.deleteAll();
      }
    }
  }
}

export { RoomCoordinator as RoomCoordinatorDO };
