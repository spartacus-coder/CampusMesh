import { defineStore } from "pinia";
import { ref } from "vue";
import {
  SignalingState,
  PeerConnectionState,
  DeliveryState,
  MessageType,
  type DtnEnvelope,
  type DtnInventory,
  type DtnRequest,
  type DtnAck,
  type CryptoDropMetrics,
} from "@campusmesh/shared-types";
import {
  DexieStorageAdapter,
  InMemoryStorageAdapter,
  type IStoragePort,
  type StoredMessage,
} from "@campusmesh/storage";
import { useChatStore } from "./chat";
import { useCallStore } from "./call";
import { useContactsStore } from "./contacts";
import { useIdentityStore } from "./identity";
import {
  DtnRouter,
  SessionManager,
  createLogger,
  type CallSignal,
} from "@campusmesh/messaging";
import { signMessage } from "@campusmesh/crypto";
import { base64UrlToBytes } from "@campusmesh/identity";
import { encodeSecureEnvelopeCbor } from "@campusmesh/protocol";
import {
  nativeService,
  type LanPeer,
  type WifiDirectPeer,
  type BlePeer,
} from "../services/native";
import {
  SignalingClient,
  WebRtcPeerTransport,
  DesktopIpcSwarmAdapter,
  WebRtcSwarmGatewayAdapter,
  deriveTopicHex,
  uint8ToBase64,
  base64ToUint8,
  type SwarmPeerInfo,
  type SwarmGatewayControlPacket,
  exportManualSignal,
  importManualSignal,
} from "@campusmesh/transport";

export const useNetworkStore = defineStore("network", () => {
  const isOnline = ref(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const signalingState = ref<SignalingState>(SignalingState.CONNECTED);
  const peerState = ref<PeerConnectionState>(PeerConnectionState.CONNECTED);
  const isDirectLan = ref(false);
  const isAirGappedMeshActive = ref(false);
  const isQuotaAlertDismissed = ref(false);
  const activeRoomId = ref<string | null>(null);
  const lanPeers = ref<Record<string, LanPeer>>({});
  const wifiDirectPeers = ref<WifiDirectPeer[]>([]);
  const blePeers = ref<Record<string, BlePeer>>({});
  const swarmStatus = ref<"offline" | "starting" | "online" | "unavailable">(
    "offline",
  );
  const swarmPublicKey = ref<string | null>(null);
  const swarmError = ref<string | null>(null);
  const swarmPeers = ref<Record<string, SwarmPeerInfo>>({});
  const gatewayPeerFingerprint = ref<string | null>(null);
  const autobaseGroupKeys = ref<Record<string, string>>({});
  const cryptoDropMetrics = ref<CryptoDropMetrics>({
    invalidFormat: 0,
    invalidSignature: 0,
    fingerprintMismatch: 0,
    replayDropped: 0,
    decryptionFailed: 0,
    untrustedPlaintextDropped: 0,
  });
  let lanInterval: ReturnType<typeof setInterval> | null = null;
  let swarmListenersInitialized = false;
  const networkLogger = createLogger("NetworkStore", "warn");
  const pendingDtnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const DTN_FALLBACK_TIMEOUT_MS = 8000;

  let sessionManager: SessionManager | null = null;
  let sessionManagerFp = "";

  function bytesToHexLocal(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      out += bytes[i]!.toString(16).padStart(2, "0");
    }
    return out;
  }

  function ensureSessionManager(): SessionManager | null {
    let activeSession;
    try {
      activeSession = useIdentityStore().getActiveSession();
    } catch {
      return null;
    }
    if (!activeSession) return null;

    if (
      !sessionManager ||
      sessionManagerFp !== activeSession.identity.fingerprint
    ) {
      sessionManager = new SessionManager({
        storage: getStorage(),
        localFingerprint: activeSession.identity.fingerprint,
        ed25519KeyPair: activeSession.ed25519KeyPair,
        x25519KeyPair: activeSession.x25519KeyPair,
        logger: networkLogger,
      });
      sessionManagerFp = activeSession.identity.fingerprint;
      void sessionManager.loadPersistedSessions().catch((err) => {
        networkLogger.warn("Failed loading persisted ratchet sessions", err);
      });
    }

    // Sync known contact public keys into SessionManager
    try {
      const contactsStore = useContactsStore();
      for (const c of contactsStore.contacts) {
        if (
          c.ed25519PublicKey &&
          c.x25519PublicKey &&
          !sessionManager.getPeerKeys(c.fingerprint)
        ) {
          try {
            sessionManager.registerPeerKeys({
              fingerprint: c.fingerprint,
              ed25519PublicKey: base64UrlToBytes(c.ed25519PublicKey),
              x25519PublicKey: base64UrlToBytes(c.x25519PublicKey),
            });
          } catch (err) {
            networkLogger.warn(
              `Rejected invalid key material for contact ${c.fingerprint}`,
              err,
            );
          }
        }
      }
    } catch {
      // Contacts store not yet ready
    }

    syncDropMetrics();
    return sessionManager;
  }

  function syncDropMetrics() {
    if (sessionManager) {
      cryptoDropMetrics.value = sessionManager.getMetrics();
    }
  }

  function clearCryptoSession() {
    if (sessionManager) {
      sessionManager.clearInMemoryKeys();
      sessionManager = null;
      sessionManagerFp = "";
    }
    for (const timer of pendingDtnTimers.values()) {
      clearTimeout(timer);
    }
    pendingDtnTimers.clear();
  }

  function wrapSecureEnvelopeBase64(cborBytes: Uint8Array): string {
    return JSON.stringify({
      __cm_se: 1,
      b64: uint8ToBase64(cborBytes),
    });
  }

  function unwrapSecureEnvelopeBytes(raw: unknown): Uint8Array | null {
    if (raw instanceof Uint8Array) {
      return raw;
    }
    if (typeof raw === "object" && raw !== null) {
      const obj = raw as Record<string, unknown>;
      if (obj.__cm_se === 1 && typeof obj.b64 === "string") {
        try {
          return base64ToUint8(obj.b64);
        } catch {
          return null;
        }
      }
    }
    if (typeof raw === "string") {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && parsed.__cm_se === 1 && typeof parsed.b64 === "string") {
          return base64ToUint8(parsed.b64);
        }
      } catch {
        // Not a JSON envelope wrapper
      }
    }
    return null;
  }

  async function decryptAndProcessEnvelope(
    raw: unknown,
    claimedSenderFp: string | undefined,
    context: string,
  ): Promise<boolean> {
    const sm = ensureSessionManager();
    const cborBytes = unwrapSecureEnvelopeBytes(raw);
    if (!cborBytes) {
      if (sm) {
        sm.recordUntrustedPlaintextDrop(context);
        syncDropMetrics();
      } else {
        cryptoDropMetrics.value = {
          ...cryptoDropMetrics.value,
          untrustedPlaintextDropped:
            cryptoDropMetrics.value.untrustedPlaintextDropped + 1,
        };
        networkLogger.warn(`Dropped untrusted plaintext frame (${context})`);
      }
      return false;
    }
    if (!sm) {
      networkLogger.warn(
        `Cannot decrypt SecureEnvelope (${context}): vault is locked`,
      );
      return false;
    }

    const result = await sm.decryptEnvelopeBytes(cborBytes, claimedSenderFp);
    syncDropMetrics();
    if (!result) return false;

    try {
      const payload = JSON.parse(
        new TextDecoder().decode(result.plaintext),
      ) as Record<string, unknown>;

      if (
        result.kind === "chat" ||
        result.kind === "group" ||
        result.kind === "dtn"
      ) {
        ingestIncomingChatPayload(payload, result.senderFingerprint, {
          sendAck: result.kind !== "group",
          notify: result.kind !== "dtn",
        });
      } else if (result.kind === "ack") {
        if (payload.messageId && payload.deliveryState) {
          const msgId = payload.messageId as string;
          const pendingTimer = pendingDtnTimers.get(msgId);
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            pendingDtnTimers.delete(msgId);
          }
          const chatStore = useChatStore();
          const convId =
            (payload.conversationId as string) ||
            `conv-${result.senderFingerprint}`;
          chatStore.updateMessageDelivery(
            convId,
            msgId,
            payload.deliveryState as DeliveryState,
          );
        }
      } else if (result.kind === "call") {
        // Handle wrapped WebRTC offer/answer/candidate signaling frames
        if (
          payload.rtcSignalType === "offer" &&
          payload.data &&
          peerTransport
        ) {
          void peerTransport
            .handleOffer(
              result.senderFingerprint,
              payload.data as RTCSessionDescriptionInit,
            )
            .then((answer) => {
              void sendEncryptedRtcSignal(
                result.senderFingerprint,
                "answer",
                answer,
              );
            })
            .catch((err) => {
              networkLogger.warn("Failed handling verified WebRTC offer", err);
            });
        } else if (
          payload.rtcSignalType === "answer" &&
          payload.data &&
          peerTransport
        ) {
          void peerTransport
            .handleAnswer(
              result.senderFingerprint,
              payload.data as RTCSessionDescriptionInit,
            )
            .catch((err) => {
              networkLogger.warn("Failed handling verified WebRTC answer", err);
            });
        } else if (
          payload.rtcSignalType === "candidate" &&
          payload.data &&
          peerTransport
        ) {
          void peerTransport
            .addIceCandidate(
              result.senderFingerprint,
              payload.data as RTCIceCandidateInit,
            )
            .catch((err) => {
              networkLogger.debug(
                "Failed applying verified ICE candidate",
                err,
              );
            });
        } else {
          handleIncomingCallSignalFrame(result.senderFingerprint, payload);
        }
      }
      return true;
    } catch (err) {
      networkLogger.warn(`Malformed decrypted payload (${context})`, err);
      return false;
    }
  }

  function scheduleDtnFallback(
    messageId: string,
    localFingerprint: string,
    recipientFingerprint: string,
    encryptedPayloadB64: string,
  ) {
    const existing = pendingDtnTimers.get(messageId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pendingDtnTimers.delete(messageId);
      const router = getDtnRouter(localFingerprint);
      void router
        .createEnvelope(recipientFingerprint, encryptedPayloadB64)
        .catch((err) => {
          networkLogger.warn("Failed queueing DTN fallback envelope", err);
        });
    }, DTN_FALLBACK_TIMEOUT_MS);
    pendingDtnTimers.set(messageId, timer);
  }

  async function sendEncryptedRtcSignal(
    targetFp: string,
    rtcSignalType: "offer" | "answer" | "candidate",
    data: RTCSessionDescriptionInit | RTCIceCandidateInit,
  ): Promise<boolean> {
    if (!signalingClient || signalingState.value !== SignalingState.CONNECTED) {
      return false;
    }
    const sm = ensureSessionManager();
    if (!sm || !sm.getPeerKeys(targetFp)) {
      networkLogger.warn(
        `Refusing to send unsigned WebRTC ${rtcSignalType} to ${targetFp}: peer identity keys unknown`,
      );
      return false;
    }
    try {
      const { cborBytes } = await sm.encryptJson({
        recipientFingerprint: targetFp,
        kind: "call",
        payload: { rtcSignalType, data },
        forceSealedBox: true,
      });
      const wrapped = wrapSecureEnvelopeBase64(cborBytes);
      if (rtcSignalType === "offer") {
        signalingClient.sendOffer(targetFp, wrapped);
      } else if (rtcSignalType === "answer") {
        signalingClient.sendAnswer(targetFp, wrapped);
      } else {
        signalingClient.sendCandidate(targetFp, wrapped);
      }
      return true;
    } catch (err) {
      networkLogger.warn(`Failed encrypting WebRTC ${rtcSignalType}`, err);
      return false;
    }
  }

  function attachSignalingAuthSigner() {
    if (!signalingClient) return;
    try {
      const activeSession = useIdentityStore().getActiveSession();
      if (!activeSession) {
        signalingClient.setAuthSigner(undefined);
        return;
      }
      const { ed25519KeyPair } = activeSession;
      signalingClient.setAuthSigner({
        ed25519PublicKeyHex: bytesToHexLocal(ed25519KeyPair.publicKey),
        signChallenge: (message: Uint8Array) =>
          bytesToHexLocal(signMessage(message, ed25519KeyPair.privateKey)),
      });
    } catch (err) {
      networkLogger.warn("Failed attaching signaling auth signer", err);
    }
  }

  let signalingClient: SignalingClient | null = null;
  let peerTransport: WebRtcPeerTransport | null = null;
  let desktopSwarmAdapter: DesktopIpcSwarmAdapter | null = null;
  let gatewaySwarmAdapter: WebRtcSwarmGatewayAdapter | null = null;
  const gatewayClientTopics = new Map<string, Set<string>>(); // gatewayClientPeerFp -> topics
  const gatewayClientAutobases = new Map<string, Set<string>>(); // groupId -> gateway client peerFps

  function setOnline(online: boolean) {
    isOnline.value = online;
  }

  function setSignalingState(state: SignalingState) {
    signalingState.value = state;
  }

  function setPeerState(state: PeerConnectionState) {
    peerState.value = state;
  }

  function setDirectLan(enabled: boolean) {
    isDirectLan.value = enabled;
  }

  function dismissQuotaAlert() {
    isQuotaAlertDismissed.value = true;
  }

  function initNetworkListeners() {
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => setOnline(true));
      window.addEventListener("offline", () => setOnline(false));
    }
  }

  function resolvePeerDisplayName(
    peerFp: string,
    payloadName?: string,
  ): string {
    const cleanPayload = payloadName?.trim();
    try {
      const contactsStore = useContactsStore();
      const contact = contactsStore.contacts.find(
        (c) => c.fingerprint === peerFp,
      );
      if (contact?.displayName && !contact.displayName.startsWith("Peer ")) {
        return contact.displayName;
      }
    } catch {
      // Ignore store init order
    }
    if (cleanPayload && !cleanPayload.startsWith("Peer ")) {
      return cleanPayload;
    }
    try {
      const chatStore = useChatStore();
      const conv = chatStore.conversations.find(
        (c) => c.peerFingerprint === peerFp,
      );
      if (conv?.name && !conv.name.startsWith("Peer ")) {
        return conv.name;
      }
    } catch {
      // Ignore
    }
    return `Peer ${peerFp.slice(0, 8)}`;
  }

  function handleIncomingCallSignalFrame(senderFp: string, data: unknown) {
    try {
      const signal = (
        typeof data === "string" ? JSON.parse(data) : data
      ) as CallSignal;
      if (!signal || !signal.type || !signal.callId) return;
      const callerName = resolvePeerDisplayName(
        senderFp,
        signal.callerDisplayName,
      );
      const callStore = useCallStore();
      void callStore.receiveSignal(signal, callerName);
      if (signal.type === "call_offer") {
        void nativeService.hapticFeedback();
        void nativeService.notifyIncomingCall(
          callerName,
          signal.callType,
          signal.callId,
          `conv-${senderFp}`,
        );
      }
    } catch (err) {
      console.warn("Failed processing call signal:", err);
    }
  }

  function resolveIncomingConversationId(
    rawConvId: unknown,
    senderFp: string,
  ): string {
    if (
      typeof rawConvId === "string" &&
      (rawConvId.startsWith("grp-") || rawConvId === "conv_general")
    ) {
      return rawConvId;
    }
    return `conv-${senderFp}`;
  }

  function ingestIncomingChatPayload(
    msg: Record<string, unknown>,
    fallbackSenderFp: string,
    opts: { sendAck?: boolean; notify?: boolean } = {},
  ) {
    const senderFp = (msg.senderFingerprint as string) || fallbackSenderFp;
    if (!senderFp) return;

    // Ignore loopback echoes of our own identity in broadcasts/Autobase
    try {
      const myFp = useIdentityStore().identity?.fingerprint;
      if (myFp && senderFp === myFp && msg.isEcho !== false) {
        return;
      }
    } catch {
      // Ignore
    }

    const explicitAlias = (msg.senderDisplayName as string) || "";
    const senderName = resolvePeerDisplayName(senderFp, explicitAlias);
    const msgId = (msg.id as string) || `m_${Date.now()}`;
    const convId = resolveIncomingConversationId(msg.conversationId, senderFp);

    const groupMeta =
      typeof msg.groupName === "string" || typeof msg.autobaseKey === "string"
        ? {
            ...(typeof msg.groupName === "string"
              ? { groupName: msg.groupName }
              : {}),
            ...(typeof msg.autobaseKey === "string"
              ? { autobaseKey: msg.autobaseKey }
              : {}),
          }
        : undefined;

    if (typeof msg.autobaseKey === "string" && convId.startsWith("grp-")) {
      autobaseGroupKeys.value[convId] = msg.autobaseKey;
      if (nativeService.isTauri && swarmStatus.value === "online") {
        void openAutobaseGroup(convId, msg.autobaseKey);
      }
    }

    const chatStore = useChatStore();
    void chatStore.appendMessage(
      {
        id: msgId,
        conversationId: convId,
        senderFingerprint: senderFp,
        recipientFingerprint: msg.recipientFingerprint as string | undefined,
        content: (msg.content as string) || "",
        contentType: (msg.contentType as MessageType) || MessageType.TEXT,
        timestamp: (msg.timestamp as number) || Date.now(),
        deliveryState: DeliveryState.DELIVERED,
        isOutgoing: false,
      },
      explicitAlias || senderName,
      groupMeta,
    );

    if (opts.notify !== false) {
      void nativeService.hapticFeedback();
      void nativeService.notifyMessage(
        typeof msg.groupName === "string"
          ? `${msg.groupName} (${senderName})`
          : senderName,
        (msg.content as string) || "Encrypted message",
        convId,
      );
    }

    if (opts.sendAck !== false && !convId.startsWith("grp-")) {
      sendDeliveryAck(senderFp, msgId, DeliveryState.DELIVERED, convId);
    }
  }

  let storageInstance: IStoragePort | null = null;
  function getStorage(): IStoragePort {
    if (!storageInstance) {
      storageInstance =
        typeof indexedDB !== "undefined"
          ? new DexieStorageAdapter("CampusMeshWebDB")
          : new InMemoryStorageAdapter();
    }
    return storageInstance;
  }

  let dtnRouter: DtnRouter | null = null;
  function getDtnRouter(localFingerprint = ""): DtnRouter {
    if (!dtnRouter) {
      dtnRouter = new DtnRouter({
        localFingerprint,
        storage: getStorage(),
        maxMuleEnvelopes: 100,
        defaultTtlMs: 24 * 60 * 60 * 1000,
        maxHops: 5,
      });
    } else if (localFingerprint) {
      dtnRouter.setLocalFingerprint(localFingerprint);
    }
    return dtnRouter;
  }

  async function syncDtnWithPeer(peerFp: string) {
    try {
      const router = getDtnRouter();
      const inventory = await router.getInventory();
      sendControlToPeer(peerFp, {
        type: "dtn_inventory",
        inventory,
      });
      const directEnvelopes = await router.getEnvelopesForPeer(peerFp);
      if (directEnvelopes.length > 0) {
        sendControlToPeer(peerFp, {
          type: "dtn_batch",
          envelopes: directEnvelopes,
        });
      }
    } catch (err) {
      console.warn("Failed to sync DTN with peer:", peerFp, err);
    }
  }

  function sendControlToPeer(
    targetFp: string,
    packet: SwarmGatewayControlPacket | Record<string, unknown>,
  ): boolean {
    if (!peerTransport) return false;
    const bytes = new TextEncoder().encode(JSON.stringify(packet));
    return peerTransport.sendData(targetFp, "cm-control", bytes);
  }

  function ensureGatewayAdapter() {
    if (!gatewaySwarmAdapter) {
      gatewaySwarmAdapter = new WebRtcSwarmGatewayAdapter({
        sendControlPacket: (target, pkt) => sendControlToPeer(target, pkt),
        getConnectedPeers: () => peerTransport?.getActivePeers() ?? [],
      });
      gatewaySwarmAdapter.on("peer-joined", (peer) => {
        if (peer.isGateway) {
          gatewayPeerFingerprint.value = peer.peerId;
        }
        swarmPeers.value = {
          ...swarmPeers.value,
          [peer.peerId]: peer,
        };
      });
      gatewaySwarmAdapter.on("data", (fromPeerId, bytes) => {
        try {
          const text = new TextDecoder().decode(bytes);
          const msg = JSON.parse(text) as Record<string, unknown>;
          ingestIncomingChatPayload(msg, fromPeerId);
        } catch {
          // Ignore malformed swarm frame
        }
      });
    }
    return gatewaySwarmAdapter;
  }

  function handleGatewayServerPacket(
    clientPeerFp: string,
    packet: SwarmGatewayControlPacket,
  ) {
    if (!nativeService.isTauri) return;

    if (packet.type === "swarm_join" && packet.topicHex) {
      let set = gatewayClientTopics.get(clientPeerFp);
      if (!set) {
        set = new Set();
        gatewayClientTopics.set(clientPeerFp, set);
      }
      set.add(packet.topicHex);
      void nativeService.sendSwarmCommand("join_topic", {
        topicHex: packet.topicHex,
      });
    } else if (packet.type === "swarm_leave" && packet.topicHex) {
      gatewayClientTopics.get(clientPeerFp)?.delete(packet.topicHex);
    } else if (
      packet.type === "swarm_publish" &&
      packet.topicHex &&
      typeof packet.payload === "string"
    ) {
      void nativeService.sendSwarmCommand("broadcast_topic", {
        topicHex: packet.topicHex,
        payloadBase64: packet.payload,
      });
    } else if (packet.type === "autobase_open" && packet.groupId) {
      let clients = gatewayClientAutobases.get(packet.groupId);
      if (!clients) {
        clients = new Set();
        gatewayClientAutobases.set(packet.groupId, clients);
      }
      clients.add(clientPeerFp);
      void openAutobaseGroup(packet.groupId, packet.bootstrapKeyHex).then(
        async (res) => {
          const hist = await nativeService.sendSwarmCommand<{
            entries?: Array<Record<string, unknown>>;
          }>("autobase_history", { groupId: packet.groupId, limit: 50 });
          if (hist?.entries) {
            for (const entry of hist.entries) {
              sendControlToPeer(clientPeerFp, {
                type: "autobase_entry",
                groupId: packet.groupId,
                payload: entry,
              });
            }
          }
          if (res?.autobaseKey) {
            sendControlToPeer(clientPeerFp, {
              type: "swarm_gateway_hello",
              swarmPublicKey: res.autobaseKey,
              groupId: packet.groupId,
            });
          }
        },
      );
    } else if (
      packet.type === "autobase_append" &&
      packet.groupId &&
      packet.payload
    ) {
      void nativeService.sendSwarmCommand("autobase_append", {
        groupId: packet.groupId,
        entry: packet.payload,
      });
    }
  }

  function initTransport() {
    if (typeof RTCPeerConnection === "undefined") return;
    ensureGatewayAdapter();

    if (!peerTransport) {
      peerTransport = new WebRtcPeerTransport();
      peerTransport.onStateChange = (_fp, state) => {
        peerState.value = state;
      };
      peerTransport.onControlChannelOpen = (peerFp) => {
        // Advertise Desktop Hybrid Gateway if running Holepunch sidecar
        if (nativeService.isTauri && swarmStatus.value === "online") {
          let myFp = "";
          try {
            myFp = useIdentityStore().identity?.fingerprint || "";
          } catch {
            // Ignore
          }
          sendControlToPeer(peerFp, {
            type: "swarm_gateway_hello",
            gatewayFingerprint: myFp,
            swarmPublicKey: swarmPublicKey.value || undefined,
          });
        }
        // Opportunistic DTN Store-and-Forward sync
        void syncDtnWithPeer(peerFp);
      };
      peerTransport.onIceCandidate = (peerFp, candidate) => {
        if (
          signalingClient &&
          signalingState.value === SignalingState.CONNECTED
        ) {
          void sendEncryptedRtcSignal(peerFp, "candidate", candidate);
        }
      };
      peerTransport.onDataMessage = (peerFp, channel, data) => {
        if (channel === "cm-control") {
          try {
            const text = new TextDecoder().decode(data);
            const packet = JSON.parse(text) as Record<string, unknown>;
            if (packet.type === "chat_ack") {
              void decryptAndProcessEnvelope(
                packet.envelope,
                peerFp,
                "webrtc:cm-control:chat_ack",
              );
            } else if (packet.type === "call_signal" && packet.signal) {
              void decryptAndProcessEnvelope(
                packet.signal,
                peerFp,
                "webrtc:cm-control:call_signal",
              );
            } else if (
              packet.type === "swarm_gateway_hello" ||
              packet.type === "swarm_deliver"
            ) {
              ensureGatewayAdapter().handleControlPacket(
                peerFp,
                packet as unknown as SwarmGatewayControlPacket,
              );
            } else if (
              packet.type === "autobase_entry" &&
              packet.payload &&
              typeof packet.payload === "object"
            ) {
              ingestIncomingChatPayload(
                packet.payload as Record<string, unknown>,
                peerFp,
                { sendAck: false },
              );
            } else if (
              typeof packet.type === "string" &&
              (packet.type.startsWith("swarm_") ||
                packet.type.startsWith("autobase_"))
            ) {
              handleGatewayServerPacket(
                peerFp,
                packet as unknown as SwarmGatewayControlPacket,
              );
            } else if (packet.type === "dtn_inventory" && packet.inventory) {
              const router = getDtnRouter();
              void router
                .handleInventory(packet.inventory as DtnInventory)
                .then((needed) => {
                  if (needed.length > 0) {
                    const req = router.createRequest(needed);
                    sendControlToPeer(peerFp, {
                      type: "dtn_request",
                      request: req,
                    });
                  }
                });
            } else if (packet.type === "dtn_request" && packet.request) {
              const router = getDtnRouter();
              void router
                .handleRequest(packet.request as DtnRequest)
                .then((envelopes) => {
                  if (envelopes.length > 0) {
                    sendControlToPeer(peerFp, {
                      type: "dtn_batch",
                      envelopes,
                    });
                  }
                });
            } else if (
              packet.type === "dtn_batch" &&
              Array.isArray(packet.envelopes)
            ) {
              const router = getDtnRouter();
              void router
                .ingestEnvelopes(packet.envelopes as DtnEnvelope[])
                .then((res) => {
                  for (const env of res.delivered) {
                    void decryptAndProcessEnvelope(
                      env.encryptedPayload,
                      env.senderFingerprint,
                      "dtn_batch",
                    ).then((ok) => {
                      if (ok) {
                        const ack = router.createAck(env.id);
                        sendControlToPeer(peerFp, { type: "dtn_ack", ack });
                      }
                    });
                  }
                });
            } else if (packet.type === "dtn_ack" && packet.ack) {
              const router = getDtnRouter();
              void router.handleAck(packet.ack as DtnAck);
            } else if (packet.type === "history_sync_request") {
              const convId =
                (packet.conversationId as string) || `conv-${peerFp}`;
              const since = (packet.sinceTimestamp as number) || 0;
              void getStorage()
                .getMessages(convId, 300)
                .then((all) => {
                  const toSend = all.filter((m) => m.timestamp >= since);
                  if (toSend.length > 0) {
                    sendControlToPeer(peerFp, {
                      type: "history_sync_batch",
                      conversationId: convId,
                      messages: toSend,
                    });
                  }
                });
            } else if (
              packet.type === "history_sync_batch" &&
              Array.isArray(packet.messages)
            ) {
              const chatStore = useChatStore();
              const convId =
                (packet.conversationId as string) || `conv-${peerFp}`;
              void chatStore.mergeHistoryBatch(
                convId,
                packet.messages as StoredMessage[],
              );
            }
          } catch {
            // Ignore malformed control packet
          }
        }

        if (channel === "cm-messages") {
          void decryptAndProcessEnvelope(data, peerFp, "webrtc:cm-messages");
        }
      };
    }

    if (!signalingClient) {
      signalingClient = new SignalingClient({
        serverUrl:
          import.meta.env.VITE_SIGNALING_URL ||
          "wss://campusmesh-signaling-v2.chandragupt989.workers.dev",
      });
      signalingClient.onStateChange = (state) => {
        signalingState.value = state;
        if (state === SignalingState.UNAVAILABLE_QUOTA) {
          isQuotaAlertDismissed.value = false;
        }
      };

      signalingClient.onPeerJoined = async (peerFp) => {
        if (peerTransport) {
          const offer = await peerTransport.createOffer(peerFp);
          await sendEncryptedRtcSignal(peerFp, "offer", offer);
        }
      };

      signalingClient.onRoomPeers = async (peers) => {
        for (const peerFp of peers) {
          if (peerTransport) {
            const offer = await peerTransport.createOffer(peerFp);
            await sendEncryptedRtcSignal(peerFp, "offer", offer);
          }
        }
      };

      signalingClient.onChatMessage = (senderFp, data) => {
        void decryptAndProcessEnvelope(
          data,
          senderFp,
          "signaling:chat_message",
        );
      };

      signalingClient.onChatAck = (senderFp, data) => {
        void decryptAndProcessEnvelope(data, senderFp, "signaling:chat_ack");
      };

      signalingClient.onMailboxMessages = (records) => {
        const ackIds: string[] = [];
        const tasks: Promise<void>[] = [];
        for (const rec of records) {
          const r = rec as {
            id?: string;
            envelope?: string;
            senderFingerprint?: string;
          };
          if (!r.envelope) continue;
          tasks.push(
            decryptAndProcessEnvelope(
              r.envelope,
              r.senderFingerprint,
              "signaling:mailbox",
            ).then((ok) => {
              if (ok && r.id) ackIds.push(r.id);
            }),
          );
        }
        void Promise.all(tasks).then(() => {
          if (ackIds.length > 0) {
            signalingClient?.ackMailbox(ackIds);
          }
        });
      };

      signalingClient.onOffer = (senderFp, offer) => {
        void decryptAndProcessEnvelope(offer, senderFp, "signaling:rtc_offer");
      };

      signalingClient.onAnswer = (senderFp, answer) => {
        void decryptAndProcessEnvelope(
          answer,
          senderFp,
          "signaling:rtc_answer",
        );
      };

      signalingClient.onCandidate = (senderFp, candidate) => {
        void decryptAndProcessEnvelope(
          candidate,
          senderFp,
          "signaling:rtc_candidate",
        );
      };

      // Wire WebRTC Voice & Video Call Signaling Engine (encrypted + signed SecureEnvelope)
      const callStore = useCallStore();
      callStore.setSignalDispatcher((signal) => {
        const sm = ensureSessionManager();
        if (!sm || !sm.getPeerKeys(signal.recipientFingerprint)) {
          networkLogger.warn(
            `Cannot dispatch call signal to ${signal.recipientFingerprint}: peer identity keys unknown`,
          );
          return;
        }
        void sm
          .encryptJson({
            recipientFingerprint: signal.recipientFingerprint,
            kind: "call",
            payload: signal,
            forceSealedBox: true,
          })
          .then(({ cborBytes }) => {
            const wrapped = wrapSecureEnvelopeBase64(cborBytes);
            if (
              signalingClient &&
              signalingState.value === SignalingState.CONNECTED
            ) {
              signalingClient.sendCallSignal(
                signal.recipientFingerprint,
                wrapped,
              );
            }
            if (peerTransport) {
              const bytes = new TextEncoder().encode(
                JSON.stringify({ type: "call_signal", signal: wrapped }),
              );
              peerTransport.sendData(
                signal.recipientFingerprint,
                "cm-control",
                bytes,
              );
            }
          })
          .catch((err) => {
            networkLogger.warn("Failed encrypting outgoing call signal", err);
          });
      });

      signalingClient.onCallSignal = (senderFp, data) => {
        void decryptAndProcessEnvelope(data, senderFp, "signaling:call_signal");
      };
    }
    attachSignalingAuthSigner();
  }

  async function connectUserSignaling(localFingerprint: string) {
    const userRoom = `user_${localFingerprint}`;
    if (
      activeRoomId.value === userRoom &&
      signalingState.value === SignalingState.CONNECTED
    ) {
      return;
    }
    await connectSignaling(userRoom, localFingerprint);
  }

  async function connectSignaling(roomId: string, localFingerprint: string) {
    initTransport();
    const callStore = useCallStore();
    callStore.setLocalFingerprint(localFingerprint);
    try {
      const identityStore = useIdentityStore();
      if (identityStore.identity?.displayName) {
        callStore.setLocalDisplayName(identityStore.identity.displayName);
      }
    } catch {
      // Ignore if store uninitialized
    }
    activeRoomId.value = roomId;
    if (signalingClient) {
      await signalingClient.connect(roomId, localFingerprint);
      // Retrieve any offline messages from room mailbox
      setTimeout(() => {
        signalingClient?.fetchMailbox();
      }, 500);
    }
  }

  function disconnectSignaling() {
    if (signalingClient) {
      signalingClient.disconnect();
    }
    activeRoomId.value = null;
  }

  async function connectToPeer(peerFingerprint: string) {
    initTransport();
    if (peerTransport && signalingClient) {
      const offer = await peerTransport.createOffer(peerFingerprint);
      signalingClient.sendOffer(peerFingerprint, offer);
    }
  }

  // Manual Out-of-band / Air-gapped Signaling (RFC 9285 Base45)
  async function createManualOffer(
    peerFingerprint: string,
    localFingerprint: string,
  ): Promise<string> {
    initTransport();
    if (!peerTransport)
      throw new Error("WebRTC not supported on this platform");
    const offer = await peerTransport.createOffer(peerFingerprint);
    return exportManualSignal({
      version: 1,
      type: "offer",
      senderFingerprint: localFingerprint,
      sdp: offer.sdp || "",
    });
  }

  async function acceptManualOffer(
    offerString: string,
    localFingerprint: string,
  ): Promise<{ answerString: string; senderFingerprint: string }> {
    initTransport();
    if (!peerTransport)
      throw new Error("WebRTC not supported on this platform");
    const payload = importManualSignal(offerString);
    if (payload.type !== "offer") {
      throw new Error("Expected an offer payload, got " + payload.type);
    }
    const answer = await peerTransport.handleOffer(payload.senderFingerprint, {
      type: "offer",
      sdp: payload.sdp,
    });
    const answerString = exportManualSignal({
      version: 1,
      type: "answer",
      senderFingerprint: localFingerprint,
      sdp: answer.sdp || "",
    });
    return {
      answerString,
      senderFingerprint: payload.senderFingerprint,
    };
  }

  async function acceptManualAnswer(answerString: string): Promise<void> {
    initTransport();
    if (!peerTransport)
      throw new Error("WebRTC not supported on this platform");
    const payload = importManualSignal(answerString);
    if (payload.type !== "answer") {
      throw new Error("Expected an answer payload, got " + payload.type);
    }
    await peerTransport.handleAnswer(payload.senderFingerprint, {
      type: "answer",
      sdp: payload.sdp,
    });
  }

  function sendChatMessage(
    recipientFingerprint: string,
    conversationId: string,
    text: string,
    localFingerprint: string,
    senderDisplayName?: string,
  ): StoredMessage {
    let resolvedAlias = senderDisplayName?.trim();
    if (!resolvedAlias) {
      try {
        resolvedAlias = useIdentityStore().identity?.displayName?.trim();
      } catch {
        // Ignore if identity store uninitialized
      }
    }

    const messageId = `m_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const timestamp = Date.now();
    const targetConvId = conversationId.startsWith("conv-")
      ? conversationId
      : `conv-${recipientFingerprint}`;

    const payload = {
      id: messageId,
      conversationId: targetConvId,
      content: text,
      contentType: MessageType.TEXT,
      timestamp,
      senderFingerprint: localFingerprint,
      senderDisplayName: resolvedAlias || undefined,
      recipientFingerprint,
    };

    const sm = ensureSessionManager();
    let delivered = false;

    const storedMsg: StoredMessage = {
      id: messageId,
      conversationId: targetConvId,
      senderFingerprint: localFingerprint,
      recipientFingerprint,
      content: text,
      contentType: MessageType.TEXT,
      timestamp,
      deliveryState: DeliveryState.SAVED_LOCALLY,
      isOutgoing: true,
    };

    const chatStore = useChatStore();
    void chatStore.appendMessage(storedMsg);

    // Strictly enforce E2EE: every outbound payload must be encrypted into SecureEnvelope CBOR
    if (!sm || !sm.getPeerKeys(recipientFingerprint)) {
      networkLogger.warn(
        `Refusing to send plaintext to ${recipientFingerprint}: peer public keys unavailable or vault locked`,
      );
      return storedMsg;
    }

    void sm
      .encryptJson({
        id: messageId,
        recipientFingerprint,
        kind: "chat",
        payload,
        ts: timestamp,
      })
      .then(({ envelope, cborBytes }) => {
        const encodedBase64 = uint8ToBase64(cborBytes);
        const wrappedStr = wrapSecureEnvelopeBase64(cborBytes);
        // Verify envelope is CBOR-encoded ciphertext
        const verifyBytes = encodeSecureEnvelopeCbor(envelope);

        if (peerTransport) {
          delivered = peerTransport.sendData(
            recipientFingerprint,
            "cm-messages",
            verifyBytes,
          );
          if (delivered) {
            chatStore.updateMessageDelivery(
              targetConvId,
              messageId,
              DeliveryState.SENT,
            );
          }
        }

        // Direct LAN TCP socket delivery (<5ms zero-cloud) with encrypted envelope only
        const lanPeer = lanPeers.value[recipientFingerprint];
        if (lanPeer?.ip && lanPeer.port > 0) {
          void nativeService
            .sendLanDirect(lanPeer.ip, lanPeer.port, wrappedStr)
            .then((ok) => {
              if (ok) {
                setDirectLan(true);
              }
            });
        }

        // Holepunch Hyperswarm Direct/Topic delivery with encrypted CBOR bytes
        if (desktopSwarmAdapter && swarmStatus.value === "online") {
          void desktopSwarmAdapter
            .sendDirect(recipientFingerprint, verifyBytes)
            .catch((err) =>
              networkLogger.debug("Swarm sendDirect failed", err),
            );
          void deriveTopicHex("cm:peer", recipientFingerprint).then(
            (topicHex) => {
              void desktopSwarmAdapter
                ?.broadcast(topicHex, verifyBytes)
                .catch((err) =>
                  networkLogger.debug("Swarm broadcast failed", err),
                );
            },
          );
        } else if (gatewaySwarmAdapter?.getGatewayPeer()) {
          void deriveTopicHex("cm:peer", recipientFingerprint).then(
            (topicHex) => {
              sendControlToPeer(gatewaySwarmAdapter!.getGatewayPeer()!, {
                type: "swarm_publish",
                topicHex,
                payload: encodedBase64,
              });
            },
          );
        }

        // Signaling gateway relay carries ONLY encrypted SecureEnvelope wrapper
        if (
          signalingClient &&
          signalingState.value === SignalingState.CONNECTED
        ) {
          signalingClient.sendChatMessage(recipientFingerprint, wrappedStr);
        }

        // Air-Gapped Wi-Fi Direct / BLE carry ONLY encrypted SecureEnvelope wrapper
        if (nativeService.isAndroid && isAirGappedMeshActive.value) {
          nativeService.sendWifiDirectMessage(wrappedStr).catch((err) => {
            networkLogger.debug("Wi-Fi Direct send failed", err);
          });
          const blePeer = Object.values(blePeers.value).find(
            (p) =>
              p.deviceAddress === recipientFingerprint ||
              (p.fingerprintHash &&
                recipientFingerprint.startsWith(p.fingerprintHash)),
          );
          if (blePeer) {
            nativeService
              .sendBleMessage(blePeer.deviceAddress, wrappedStr)
              .catch((err) => networkLogger.debug("BLE send failed", err));
          }
        }

        // Only queue encrypted DTN envelope if no delivery ACK arrives within timeout
        scheduleDtnFallback(
          messageId,
          localFingerprint,
          recipientFingerprint,
          wrappedStr,
        );
      })
      .catch((err) => {
        networkLogger.error("Failed encrypting outgoing chat message", err);
      });

    return storedMsg;
  }

  async function sendGroupMessage(
    conversationId: string,
    groupName: string,
    memberFingerprints: string[],
    text: string,
    localFingerprint: string,
    senderDisplayName?: string,
    autobaseKey?: string,
  ): Promise<StoredMessage> {
    let resolvedAlias = senderDisplayName?.trim();
    if (!resolvedAlias) {
      try {
        resolvedAlias = useIdentityStore().identity?.displayName?.trim();
      } catch {
        // Ignore
      }
    }

    const messageId = `m_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const timestamp = Date.now();
    const resolvedAutobaseKey =
      autobaseKey || autobaseGroupKeys.value[conversationId];

    const payload: Record<string, unknown> = {
      id: messageId,
      conversationId,
      groupName,
      content: text,
      contentType: MessageType.TEXT,
      timestamp,
      senderFingerprint: localFingerprint,
      senderDisplayName: resolvedAlias || undefined,
      isEcho: true,
      ...(resolvedAutobaseKey ? { autobaseKey: resolvedAutobaseKey } : {}),
    };

    const jsonStr = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(jsonStr);

    // 1. Replicate into Holepunch Autobase Log if open (50+ peer scalable gossip)
    if (nativeService.isTauri && swarmStatus.value === "online") {
      try {
        if (!autobaseGroupKeys.value[conversationId]) {
          await openAutobaseGroup(conversationId, resolvedAutobaseKey);
        }
        await nativeService.sendSwarmCommand("autobase_append", {
          groupId: conversationId,
          entry: payload,
        });
      } catch {
        // Fall through to topic broadcast
      }
      const topicHex = await deriveTopicHex("cm:group", conversationId);
      await desktopSwarmAdapter?.joinSwarm(topicHex).catch(() => {});
      await desktopSwarmAdapter?.broadcast(topicHex, bytes).catch(() => {});
    } else if (gatewaySwarmAdapter?.getGatewayPeer()) {
      const gwPeer = gatewaySwarmAdapter.getGatewayPeer()!;
      sendControlToPeer(gwPeer, {
        type: "autobase_append",
        groupId: conversationId,
        payload,
      });
      const topicHex = await deriveTopicHex("cm:group", conversationId);
      await gatewaySwarmAdapter.broadcast(topicHex, bytes);
    }

    // 2. Parallel direct fan-out of per-recipient encrypted SecureEnvelopes over WebRTC, LAN TCP, Signaling & BLE
    const sm = ensureSessionManager();
    for (const memberFp of memberFingerprints) {
      if (!memberFp || memberFp === localFingerprint) continue;
      if (!sm || !sm.getPeerKeys(memberFp)) {
        networkLogger.warn(
          `Skipped group fan-out to ${memberFp}: peer public keys unavailable`,
        );
        continue;
      }
      try {
        const { cborBytes } = await sm.encryptJson({
          id: `${messageId}_${memberFp.slice(0, 8)}`,
          recipientFingerprint: memberFp,
          kind: "group",
          payload,
          ts: timestamp,
        });
        const wrapped = wrapSecureEnvelopeBase64(cborBytes);
        if (peerTransport) {
          peerTransport.sendData(memberFp, "cm-messages", cborBytes);
        }
        const lp = lanPeers.value[memberFp];
        if (lp?.ip && lp.port > 0) {
          void nativeService.sendLanDirect(lp.ip, lp.port, wrapped);
        }
        if (
          signalingClient &&
          signalingState.value === SignalingState.CONNECTED
        ) {
          signalingClient.sendChatMessage(memberFp, wrapped);
        }
        if (nativeService.isAndroid && isAirGappedMeshActive.value) {
          const bp = Object.values(blePeers.value).find(
            (p) =>
              p.deviceAddress === memberFp ||
              (p.fingerprintHash && memberFp.startsWith(p.fingerprintHash)),
          );
          if (bp) {
            void nativeService
              .sendBleMessage(bp.deviceAddress, wrapped)
              .catch((err) =>
                networkLogger.debug("BLE group send failed", err),
              );
          }
          nativeService.sendWifiDirectMessage(wrapped).catch((err) => {
            networkLogger.debug("Wi-Fi Direct group send failed", err);
          });
        }
      } catch (err) {
        networkLogger.warn(
          `Failed encrypting group fan-out to ${memberFp}`,
          err,
        );
      }
    }

    const storedMsg: StoredMessage = {
      id: messageId,
      conversationId,
      senderFingerprint: localFingerprint,
      content: text,
      contentType: MessageType.TEXT,
      timestamp,
      deliveryState: DeliveryState.SENT,
      isOutgoing: true,
    };

    const chatStore = useChatStore();
    void chatStore.appendMessage(storedMsg, undefined, {
      groupName,
      ...(resolvedAutobaseKey ? { autobaseKey: resolvedAutobaseKey } : {}),
    });
    return storedMsg;
  }

  async function startLanDiscovery(
    localFingerprint: string,
    displayName: string,
  ) {
    if (!nativeService.isNative) return;

    await nativeService.startLanDiscovery(
      localFingerprint,
      (peer) => {
        lanPeers.value = {
          ...lanPeers.value,
          [peer.fingerprint]: peer,
        };
      },
      (payload, remoteIp) => {
        setDirectLan(true);
        handleIncomingMeshPayload(payload, `lan_${remoteIp}`);
      },
    );

    // Broadcast immediate beacon, then recurring every 10s
    await nativeService.broadcastLanBeacon(localFingerprint, displayName);
    if (lanInterval) clearInterval(lanInterval);
    lanInterval = setInterval(() => {
      nativeService.broadcastLanBeacon(localFingerprint, displayName);
    }, 10000);
  }

  async function stopLanDiscovery() {
    if (lanInterval) {
      clearInterval(lanInterval);
      lanInterval = null;
    }
    await nativeService.stopLanDiscovery();
  }

  async function openAutobaseGroup(
    groupId: string,
    bootstrapKeyHex?: string,
  ): Promise<{ autobaseKey?: string; discoveryKey?: string } | null> {
    if (nativeService.isTauri && swarmStatus.value === "online") {
      try {
        const res = await nativeService.sendSwarmCommand<{
          autobaseKey?: string;
          discoveryKey?: string;
        }>("autobase_open", {
          groupId,
          ...(bootstrapKeyHex ? { bootstrapKeyHex } : {}),
        });
        if (res?.autobaseKey) {
          autobaseGroupKeys.value = {
            ...autobaseGroupKeys.value,
            [groupId]: res.autobaseKey,
          };
        }
        const hist = await nativeService.sendSwarmCommand<{
          entries?: Array<Record<string, unknown>>;
        }>("autobase_history", { groupId, limit: 100 });
        if (hist?.entries) {
          for (const entry of hist.entries) {
            ingestIncomingChatPayload(entry, "autobase", { notify: false });
          }
        }
        return res;
      } catch (err) {
        console.warn("[Swarm] Failed opening Autobase group:", err);
      }
    } else if (gatewaySwarmAdapter?.getGatewayPeer()) {
      sendControlToPeer(gatewaySwarmAdapter.getGatewayPeer()!, {
        type: "autobase_open",
        groupId,
        ...(bootstrapKeyHex ? { bootstrapKeyHex } : {}),
      });
    }
    return null;
  }

  async function startHolepunchSwarm(
    localFingerprint: string,
    displayName: string,
  ): Promise<void> {
    if (!nativeService.isTauri) return;
    if (swarmStatus.value === "online" || swarmStatus.value === "starting") {
      return;
    }

    swarmStatus.value = "starting";
    swarmError.value = null;

    if (!swarmListenersInitialized) {
      swarmListenersInitialized = true;

      await nativeService.onSwarmEvent("swarm-status", (evt) => {
        if (typeof evt.swarmPublicKey === "string") {
          swarmPublicKey.value = evt.swarmPublicKey;
        }
        if (evt.status === "online") {
          swarmStatus.value = "online";
        }
      });

      await nativeService.onSwarmEvent("swarm-peer-joined", (evt) => {
        const peerId = String(evt.peerId || evt.swarmPublicKey || "");
        if (!peerId) return;
        const info: SwarmPeerInfo = {
          peerId,
          discoveryKey: String(evt.discoveryKey || ""),
          connectionType: "direct-utp",
          ...(typeof evt.displayName === "string"
            ? { displayName: evt.displayName }
            : {}),
        };
        swarmPeers.value = {
          ...swarmPeers.value,
          [peerId]: info,
        };
        desktopSwarmAdapter?.emitPeerJoined(info);
      });

      await nativeService.onSwarmEvent("swarm-peer-left", (evt) => {
        const peerId = String(evt.peerId || "");
        if (!peerId) return;
        const copy = { ...swarmPeers.value };
        delete copy[peerId];
        swarmPeers.value = copy;
        desktopSwarmAdapter?.emitPeerLeft(peerId);
      });

      await nativeService.onSwarmEvent("swarm-data", (evt) => {
        const peerId = String(evt.peerId || "swarm");
        const b64 = evt.payloadBase64;
        if (typeof b64 !== "string") return;
        const bytes = base64ToUint8(b64);
        desktopSwarmAdapter?.emitData(peerId, bytes);
        try {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<
            string,
            unknown
          >;
          ingestIncomingChatPayload(parsed, peerId);
        } catch {
          // Non-JSON raw payload
        }
        // Bridge to any Web/APK Hybrid Gateway clients subscribed to this topic
        const topicHex =
          typeof evt.topicHex === "string" ? evt.topicHex : undefined;
        if (topicHex) {
          for (const [clientFp, set] of gatewayClientTopics.entries()) {
            if (set.has(topicHex)) {
              sendControlToPeer(clientFp, {
                type: "swarm_deliver",
                topicHex,
                senderFingerprint: peerId,
                payload: b64,
              });
            }
          }
        }
      });

      await nativeService.onSwarmEvent("autobase-entry", (evt) => {
        const entry = evt.entry as Record<string, unknown> | undefined;
        const groupId = typeof evt.groupId === "string" ? evt.groupId : "";
        if (entry) {
          ingestIncomingChatPayload(entry, "autobase");
          if (groupId) {
            const clients = gatewayClientAutobases.get(groupId);
            if (clients) {
              for (const clientFp of clients) {
                sendControlToPeer(clientFp, {
                  type: "autobase_entry",
                  groupId,
                  payload: entry,
                });
              }
            }
          }
        }
      });
    }

    const snap = await nativeService.startHolepunchSwarm();
    if (!snap || !snap.available || !snap.running) {
      swarmStatus.value = "unavailable";
      swarmError.value =
        snap?.last_error ||
        "Holepunch Bare runtime is only bundled in full NSIS Desktop builds.";
      return;
    }

    try {
      const initRes = await nativeService.sendSwarmCommand<{
        status?: string;
        swarmPublicKey?: string;
      }>("init", { localFingerprint, displayName });

      if (initRes?.swarmPublicKey) {
        swarmPublicKey.value = initRes.swarmPublicKey;
      }
      swarmStatus.value = "online";

      desktopSwarmAdapter = new DesktopIpcSwarmAdapter({
        joinSwarm: async (topicHex) => {
          await nativeService.sendSwarmCommand("join_topic", { topicHex });
        },
        leaveSwarm: async (topicHex) => {
          await nativeService.sendSwarmCommand("leave_topic", { topicHex });
        },
        broadcast: async (topicHex, payloadBase64) => {
          await nativeService.sendSwarmCommand("broadcast_topic", {
            topicHex,
            payloadBase64,
          });
        },
        sendDirect: async (peerId, payloadBase64) => {
          await nativeService.sendSwarmCommand("send_direct", {
            peerId,
            payloadBase64,
          });
        },
        destroy: async () => {
          await nativeService.stopHolepunchSwarm();
        },
      });

      // Join direct inbox topic + campus discovery topic + existing Autobase groups
      const selfTopic = await deriveTopicHex("cm:peer", localFingerprint);
      const campusTopic = await deriveTopicHex("cm:campus", "global");
      await desktopSwarmAdapter.joinSwarm(selfTopic);
      await desktopSwarmAdapter.joinSwarm(campusTopic);

      // Re-open any existing Swarm groups in Autobase Corestore
      try {
        const contactsStore = useContactsStore();
        for (const g of contactsStore.groups) {
          if (g.mode === "autobase-swarm") {
            await openAutobaseGroup(g.id, g.autobaseKey);
          }
        }
      } catch {
        // Ignore if groups not hydrated yet
      }

      // Notify already-connected WebRTC peers that this desktop node is an active Hybrid Gateway
      if (peerTransport) {
        for (const peerFp of peerTransport.getActivePeers()) {
          sendControlToPeer(peerFp, {
            type: "swarm_gateway_hello",
            gatewayFingerprint: localFingerprint,
            swarmPublicKey: swarmPublicKey.value || undefined,
          });
        }
      }
    } catch (err) {
      swarmStatus.value = "unavailable";
      swarmError.value = err instanceof Error ? err.message : String(err);
    }
  }

  function sendDeliveryAck(
    targetFingerprint: string,
    messageId: string,
    state: DeliveryState,
    conversationId: string,
  ) {
    const payload = {
      messageId,
      deliveryState: state,
      conversationId,
      timestamp: Date.now(),
    };
    const sm = ensureSessionManager();
    if (!sm || !sm.getPeerKeys(targetFingerprint)) {
      networkLogger.warn(
        `Skipped unsigned delivery ACK to ${targetFingerprint}: peer keys unavailable`,
      );
      return;
    }
    void sm
      .encryptJson({
        recipientFingerprint: targetFingerprint,
        kind: "ack",
        payload,
      })
      .then(({ cborBytes }) => {
        const wrapped = wrapSecureEnvelopeBase64(cborBytes);
        if (
          signalingClient &&
          signalingState.value === SignalingState.CONNECTED
        ) {
          signalingClient.sendChatAck(targetFingerprint, wrapped);
        }
        if (peerTransport) {
          const ackBytes = new TextEncoder().encode(
            JSON.stringify({ type: "chat_ack", envelope: wrapped }),
          );
          peerTransport.sendData(targetFingerprint, "cm-control", ackBytes);
        }
      })
      .catch((err) => {
        networkLogger.warn("Failed encrypting delivery ACK", err);
      });
  }

  function sendReadReceipt(peerFingerprint: string, conversationId: string) {
    const chatStore = useChatStore();
    const list = chatStore.messagesMap[conversationId];
    if (list) {
      for (const msg of list) {
        if (!msg.isOutgoing && msg.deliveryState !== DeliveryState.READ) {
          msg.deliveryState = DeliveryState.READ;
          sendDeliveryAck(
            peerFingerprint,
            msg.id,
            DeliveryState.READ,
            conversationId,
          );
        }
      }
    }
  }

  function handleIncomingMeshPayload(rawText: string, fallbackSender: string) {
    void decryptAndProcessEnvelope(rawText, fallbackSender, "mesh:inbound");
  }

  async function startAirGappedMesh(
    localFingerprint: string,
    displayName: string,
  ) {
    isAirGappedMeshActive.value = true;
    await startLanDiscovery(localFingerprint, displayName);

    if (nativeService.isTauri) {
      void startHolepunchSwarm(localFingerprint, displayName);
    }

    if (nativeService.isAndroid) {
      // 1. Wi-Fi Direct
      await nativeService.startWifiDirectDiscovery(
        (peers) => {
          wifiDirectPeers.value = peers;
        },
        (msg, remoteAddress) => {
          handleIncomingMeshPayload(msg, `wfd_${remoteAddress.slice(0, 6)}`);
        },
      );

      // 2. BLE Mesh
      await nativeService.startBleMesh(
        localFingerprint,
        displayName,
        (peer) => {
          blePeers.value = {
            ...blePeers.value,
            [peer.deviceAddress]: peer,
          };
        },
        (msg, senderAddress) => {
          handleIncomingMeshPayload(msg, `ble_${senderAddress.slice(0, 6)}`);
        },
      );
    }
  }

  async function stopAirGappedMesh() {
    isAirGappedMeshActive.value = false;
    await stopLanDiscovery();
    if (nativeService.isTauri) {
      await nativeService.stopHolepunchSwarm();
      swarmStatus.value = "offline";
    }
    if (nativeService.isAndroid) {
      await nativeService.stopWifiDirectDiscovery();
      await nativeService.stopBleMesh();
    }
  }

  async function connectWifiDirect(deviceAddress: string) {
    if (nativeService.isAndroid) {
      await nativeService.connectWifiDirect(deviceAddress);
    }
  }

  async function sendBleDirect(deviceAddress: string, message: string) {
    if (nativeService.isAndroid) {
      await nativeService.sendBleMessage(deviceAddress, message);
    }
  }

  async function requestHistorySync(
    peerFingerprint: string,
    conversationId: string,
  ): Promise<boolean> {
    const chatStore = useChatStore();
    const msgs = chatStore.messagesMap[conversationId] || [];
    const sinceTimestamp =
      msgs.length > 0 ? msgs[msgs.length - 1]!.timestamp : 0;
    return sendControlToPeer(peerFingerprint, {
      type: "history_sync_request",
      conversationId,
      sinceTimestamp,
    });
  }

  return {
    isOnline,
    signalingState,
    peerState,
    isDirectLan,
    isAirGappedMeshActive,
    isQuotaAlertDismissed,
    activeRoomId,
    lanPeers,
    wifiDirectPeers,
    blePeers,
    swarmStatus,
    swarmPublicKey,
    swarmError,
    swarmPeers,
    gatewayPeerFingerprint,
    autobaseGroupKeys,
    cryptoDropMetrics,
    clearCryptoSession,
    setOnline,
    setSignalingState,
    setPeerState,
    setDirectLan,
    dismissQuotaAlert,
    initNetworkListeners,
    connectUserSignaling,
    connectSignaling,
    disconnectSignaling,
    connectToPeer,
    createManualOffer,
    acceptManualOffer,
    acceptManualAnswer,
    sendChatMessage,
    sendGroupMessage,
    startHolepunchSwarm,
    openAutobaseGroup,
    startLanDiscovery,
    stopLanDiscovery,
    startAirGappedMesh,
    stopAirGappedMesh,
    connectWifiDirect,
    sendBleDirect,
    sendDeliveryAck,
    sendReadReceipt,
    getDtnRouter,
    syncDtnWithPeer,
    requestHistorySync,
  };
});
