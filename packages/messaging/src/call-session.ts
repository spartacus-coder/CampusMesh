/**
 * 1-to-1 WebRTC Direct Audio & Video Calling Engine
 * Strictly Zero-Cost: Direct P2P Media Streams without SFU or Commercial Services
 *
 * Implements:
 * - State machine: IDLE -> OUTGOING_RINGING/INCOMING_RINGING -> CONNECTING -> CONNECTED -> RECONNECTING -> ENDED
 * - Ring timeout (45s -> no_answer), 5s offer re-send, call_ringing ack
 * - Deterministic glare / perfect negotiation (polite peer = lexicographically smaller fingerprint)
 * - Per-call monotonic seq & dedupe, per-callId ICE candidate buffering (preserves early candidates)
 * - Single stable remote MediaStream (mutates tracks in place — zero flicker)
 * - ICE restart recovery on disconnected/failed (up to 2 attempts) + network-change hook
 * - Configurable ICE/TURN servers + Opus FEC/DTX preference + adaptive bitrate helper
 */

import { createLogger, type Logger } from "./logger";

export enum CallState {
  IDLE = "IDLE",
  OUTGOING_RINGING = "OUTGOING_RINGING",
  INCOMING_RINGING = "INCOMING_RINGING",
  CONNECTING = "CONNECTING",
  CONNECTED = "CONNECTED",
  RECONNECTING = "RECONNECTING",
  ENDED = "ENDED",
  REJECTED = "REJECTED",
  BUSY = "BUSY",
}

export type CallEndReason =
  | "no_answer"
  | "rejected"
  | "busy"
  | "network_failed"
  | "remote_hangup"
  | "local_hangup"
  | "media_denied";

export type CallType = "AUDIO" | "VIDEO";

export interface CallSignal {
  type:
    | "call_offer"
    | "call_ringing"
    | "call_answer"
    | "call_reject"
    | "call_end"
    | "call_busy"
    | "call_ice"
    | "call_mute"
    | "call_renegotiate";
  callId: string;
  callType: CallType;
  callerFingerprint: string;
  recipientFingerprint: string;
  callerDisplayName?: string | undefined;
  seq?: number | undefined;
  sdp?: string | undefined;
  sdpType?: "offer" | "answer" | undefined;
  candidate?: RTCIceCandidateInit | undefined;
  audioMuted?: boolean | undefined;
  videoMuted?: boolean | undefined;
}

export interface CallStatsSnapshot {
  rttMs: number | null;
  packetLossPct: number | null;
  jitterMs: number | null;
  bitrateKbps: number | null;
  candidateType: string;
}

export interface IceProbeResult {
  gatheredTypes: string[];
  hasHost: boolean;
  hasSrflx: boolean;
  hasRelay: boolean;
  error?: string;
}

export interface CallSessionOptions {
  localFingerprint: string;
  localDisplayName?: string | undefined;
  sendSignal: (signal: CallSignal) => void;
  iceServers?: RTCIceServer[] | undefined;
  ringTimeoutMs?: number | undefined;
  offerResendMs?: number | undefined;
  disconnectGraceMs?: number | undefined;
  maxIceRestarts?: number | undefined;
  logger?: Logger | undefined;
  onStateChanged?:
    ((state: CallState, reason?: CallEndReason) => void) | undefined;
  onRemoteStream?: ((stream: MediaStream) => void) | undefined;
  onLocalStream?: ((stream: MediaStream) => void) | undefined;
  onMediaError?: ((message: string) => void) | undefined;
  onConnectionStateChange?: ((state: string) => void) | undefined;
  onRemoteRinging?: (() => void) | undefined;
  onRemoteMuteChange?:
    | ((mute: { audioMuted?: boolean; videoMuted?: boolean }) => void)
    | undefined;
}

export const DEFAULT_CALL_STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

/**
 * Enables Opus in-band FEC and DTX in SDP fmtp lines when present.
 */
export function preferOpusFecAndDtx(sdp: string): string {
  const lines = sdp.split("\r\n");
  let opusPt: string | null = null;
  for (const line of lines) {
    const m = line.match(/^a=rtpmap:(\d+) opus\/48000/i);
    if (m?.[1]) {
      opusPt = m[1];
      break;
    }
  }
  if (!opusPt) return sdp;

  const fmtpPrefix = `a=fmtp:${opusPt} `;
  let found = false;
  const updated = lines.map((line) => {
    if (line.startsWith(fmtpPrefix)) {
      found = true;
      let next = line;
      if (!next.includes("useinbandfec=")) next += ";useinbandfec=1";
      if (!next.includes("usedtx=")) next += ";usedtx=1";
      return next;
    }
    return line;
  });
  if (!found) {
    const idx = updated.findIndex((l) =>
      l.startsWith(`a=rtpmap:${opusPt} opus/48000`),
    );
    if (idx !== -1) {
      updated.splice(
        idx + 1,
        0,
        `a=fmtp:${opusPt} minptime=10;useinbandfec=1;usedtx=1`,
      );
    }
  }
  return updated.join("\r\n");
}

/**
 * Probes configured ICE servers (optionally relay-only) and reports gathered candidate types.
 */
export async function probeIceConnectivity(
  iceServers: RTCIceServer[],
  relayOnly = false,
  timeoutMs = 5000,
): Promise<IceProbeResult> {
  if (typeof RTCPeerConnection === "undefined") {
    return {
      gatheredTypes: [],
      hasHost: false,
      hasSrflx: false,
      hasRelay: false,
      error: "RTCPeerConnection unavailable",
    };
  }

  const types = new Set<string>();
  const pc = new RTCPeerConnection({
    iceServers,
    iceTransportPolicy: relayOnly ? "relay" : "all",
  });

  try {
    pc.createDataChannel("ice-probe");
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const candStr = ev.candidate.candidate || "";
        const m = candStr.match(/\btyp\s+(\w+)/);
        if (m?.[1]) types.add(m[1]);
      };
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await done;

    const gatheredTypes = Array.from(types);
    return {
      gatheredTypes,
      hasHost: types.has("host"),
      hasSrflx: types.has("srflx"),
      hasRelay: types.has("relay"),
    };
  } catch (err) {
    return {
      gatheredTypes: Array.from(types),
      hasHost: types.has("host"),
      hasSrflx: types.has("srflx"),
      hasRelay: types.has("relay"),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    pc.close();
  }
}

export class CallSessionManager {
  private localFingerprint: string;
  private localDisplayName: string;
  private sendSignal: (signal: CallSignal) => void;
  private iceServers: RTCIceServer[];
  private ringTimeoutMs: number;
  private offerResendMs: number;
  private disconnectGraceMs: number;
  private maxIceRestarts: number;
  private logger: Logger;

  private onStateChanged?:
    ((state: CallState, reason?: CallEndReason) => void) | undefined;
  private onRemoteStream?: ((stream: MediaStream) => void) | undefined;
  private onLocalStream?: ((stream: MediaStream) => void) | undefined;
  private onMediaError?: ((message: string) => void) | undefined;
  private onConnectionStateChange?: ((state: string) => void) | undefined;
  private onRemoteRinging?: (() => void) | undefined;
  private onRemoteMuteChange?:
    | ((mute: { audioMuted?: boolean; videoMuted?: boolean }) => void)
    | undefined;

  private state: CallState = CallState.IDLE;
  private lastEndReason: CallEndReason | null = null;
  private activeCallId: string | null = null;
  private activePeerFingerprint: string | null = null;
  private activeCallType: CallType = "AUDIO";
  private isRemoteRinging = false;

  private peerConnection: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private stableRemoteStream: MediaStream | null = null;
  private remoteTracks = new Map<string, MediaStreamTrack>();

  private pendingOfferSdp: string | null = null;
  private lastSentOfferSdp: string | undefined;
  private pendingIceByCall = new Map<string, RTCIceCandidateInit[]>();
  private seenSeqByCall = new Map<string, Set<number>>();
  private outboundSeq = 0;

  private canSendLocalIce = false;
  private pendingLocalIceCandidates: RTCIceCandidateInit[] = [];
  private isMakingOffer = false;

  private ringTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private offerResendTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private iceRestartAttempts = 0;

  private callStartTime: number | null = null;
  private isAudioMuted = false;
  private isVideoMuted = false;
  private lastBytesReceived = 0;
  private lastStatsTimestamp = 0;

  constructor(options: CallSessionOptions) {
    this.localFingerprint = options.localFingerprint;
    this.localDisplayName = options.localDisplayName ?? "";
    this.sendSignal = options.sendSignal;
    this.iceServers = options.iceServers ?? DEFAULT_CALL_STUN_SERVERS;
    this.ringTimeoutMs = options.ringTimeoutMs ?? 45_000;
    this.offerResendMs = options.offerResendMs ?? 5_000;
    this.disconnectGraceMs = options.disconnectGraceMs ?? 3_000;
    this.maxIceRestarts = options.maxIceRestarts ?? 2;
    this.logger = options.logger ?? createLogger("CallSession");

    this.onStateChanged = options.onStateChanged;
    this.onRemoteStream = options.onRemoteStream;
    this.onLocalStream = options.onLocalStream;
    this.onMediaError = options.onMediaError;
    this.onConnectionStateChange = options.onConnectionStateChange;
    this.onRemoteRinging = options.onRemoteRinging;
    this.onRemoteMuteChange = options.onRemoteMuteChange;
  }

  public setLocalFingerprint(fingerprint: string): void {
    this.localFingerprint = fingerprint;
  }

  public getLocalFingerprint(): string {
    return this.localFingerprint;
  }

  public setLocalDisplayName(name: string): void {
    this.localDisplayName = name;
  }

  public setIceServers(servers: RTCIceServer[]): void {
    this.iceServers = servers.length > 0 ? servers : DEFAULT_CALL_STUN_SERVERS;
  }

  public getIceServers(): RTCIceServer[] {
    return [...this.iceServers];
  }

  public getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  public getRemoteStream(): MediaStream | null {
    return this.stableRemoteStream;
  }

  public setRemoteStream(stream: MediaStream): void {
    this.stableRemoteStream = stream;
    this.onRemoteStream?.(stream);
  }

  public getState(): CallState {
    return this.state;
  }

  public getLastEndReason(): CallEndReason | null {
    return this.lastEndReason;
  }

  public getActiveCallId(): string | null {
    return this.activeCallId;
  }

  public getActivePeerFingerprint(): string | null {
    return this.activePeerFingerprint;
  }

  public getCallType(): CallType {
    return this.activeCallType;
  }

  public getIsRemoteRinging(): boolean {
    return this.isRemoteRinging;
  }

  public getDurationSeconds(): number {
    if (!this.callStartTime || this.state !== CallState.CONNECTED) {
      return 0;
    }
    return Math.floor((Date.now() - this.callStartTime) / 1000);
  }

  public isAudioEnabled(): boolean {
    return !this.isAudioMuted;
  }

  public isVideoEnabled(): boolean {
    return !this.isVideoMuted;
  }

  public isBusy(): boolean {
    return (
      this.state === CallState.OUTGOING_RINGING ||
      this.state === CallState.INCOMING_RINGING ||
      this.state === CallState.CONNECTING ||
      this.state === CallState.CONNECTED ||
      this.state === CallState.RECONNECTING
    );
  }

  /**
   * Deterministic polite peer selection for W3C Perfect Negotiation glare handling.
   */
  public isPolitePeer(remoteFingerprint: string): boolean {
    return this.localFingerprint < remoteFingerprint;
  }

  public reset(): void {
    this.cleanup(CallState.IDLE);
  }

  private emitSignal(signal: Omit<CallSignal, "seq">): void {
    this.outboundSeq += 1;
    this.sendSignal({
      ...signal,
      seq: this.outboundSeq,
    });
  }

  private isDuplicateSignal(signal: CallSignal): boolean {
    if (signal.seq === undefined) return false;
    let seen = this.seenSeqByCall.get(signal.callId);
    if (!seen) {
      seen = new Set<number>();
      this.seenSeqByCall.set(signal.callId, seen);
    }
    if (seen.has(signal.seq)) return true;
    seen.add(signal.seq);
    if (seen.size > 512) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return false;
  }

  private queueEarlyIce(callId: string, cand: RTCIceCandidateInit): void {
    const arr = this.pendingIceByCall.get(callId) ?? [];
    if (arr.length < 100) {
      arr.push(cand);
      this.pendingIceByCall.set(callId, arr);
    }
  }

  private async flushQueuedIce(
    pc: RTCPeerConnection,
    callId: string,
  ): Promise<void> {
    const queue = this.pendingIceByCall.get(callId);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0) {
      const cand = queue.shift();
      if (cand) {
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch((err) => {
          this.logger.debug("Skipped ICE candidate during flush", err);
        });
      }
    }
    this.pendingIceByCall.delete(callId);
  }

  private ensureStableRemoteStream(): MediaStream | null {
    if (typeof MediaStream === "undefined") return this.stableRemoteStream;
    if (!this.stableRemoteStream) {
      this.stableRemoteStream = new MediaStream();
      this.onRemoteStream?.(this.stableRemoteStream);
    }
    return this.stableRemoteStream;
  }

  private createPeerConnection(
    attachLocalTracks = true,
  ): RTCPeerConnection | null {
    if (typeof RTCPeerConnection === "undefined") return null;

    try {
      const pc = new RTCPeerConnection({
        iceServers: this.iceServers,
      });

      pc.onicecandidate = (event) => {
        if (
          event.candidate &&
          this.activeCallId &&
          this.activePeerFingerprint
        ) {
          const candJson = event.candidate.toJSON();
          if (!this.canSendLocalIce) {
            this.pendingLocalIceCandidates.push(candJson);
            return;
          }
          this.emitSignal({
            type: "call_ice",
            callId: this.activeCallId,
            callType: this.activeCallType,
            callerFingerprint: this.localFingerprint,
            recipientFingerprint: this.activePeerFingerprint,
            candidate: candJson,
          });
        }
      };

      // Maintain ONE stable MediaStream — mutate tracks in place instead of recreating
      pc.ontrack = (event) => {
        const stream = this.ensureStableRemoteStream();
        const incomingTracks = event.streams[0]?.getTracks().length
          ? event.streams[0].getTracks()
          : [event.track];

        for (const t of incomingTracks) {
          if (!this.remoteTracks.has(t.id)) {
            this.remoteTracks.set(t.id, t);
            if (stream && !stream.getTracks().some((x) => x.id === t.id)) {
              stream.addTrack(t);
            }
          }
          t.onended = () => {
            this.remoteTracks.delete(t.id);
            stream?.removeTrack(t);
          };
        }
        if (stream) {
          this.onRemoteStream?.(stream);
        }
      };

      const handleConnState = () => {
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState || ice;
        if (
          conn === "connected" ||
          ice === "connected" ||
          ice === "completed"
        ) {
          this.clearDisconnectTimer();
          this.iceRestartAttempts = 0;
          this.onConnectionStateChange?.("connected");
          if (this.state !== CallState.CONNECTED) {
            if (!this.callStartTime) this.callStartTime = Date.now();
            this.setState(CallState.CONNECTED);
          }
        } else if (conn === "disconnected" || ice === "disconnected") {
          this.onConnectionStateChange?.("disconnected");
          if (this.state === CallState.CONNECTED) {
            this.scheduleIceRecovery();
          }
        } else if (conn === "failed" || ice === "failed") {
          this.onConnectionStateChange?.("failed");
          this.clearDisconnectTimer();
          if (this.iceRestartAttempts < this.maxIceRestarts) {
            void this.attemptIceRestart();
          } else {
            this.endCall("network_failed");
          }
        } else if (conn === "closed") {
          this.onConnectionStateChange?.("closed");
          if (
            this.state === CallState.CONNECTED ||
            this.state === CallState.RECONNECTING
          ) {
            this.cleanup(CallState.ENDED, "network_failed");
          }
        } else {
          this.onConnectionStateChange?.("connecting");
        }
      };

      pc.onconnectionstatechange = handleConnState;
      pc.oniceconnectionstatechange = handleConnState;

      pc.onnegotiationneeded = async () => {
        if (
          this.state !== CallState.CONNECTED &&
          this.state !== CallState.RECONNECTING
        ) {
          return;
        }
        if (!this.activeCallId || !this.activePeerFingerprint) return;
        try {
          this.isMakingOffer = true;
          const offer = await pc.createOffer();
          const tuned = offer.sdp ? preferOpusFecAndDtx(offer.sdp) : undefined;
          await pc.setLocalDescription({
            type: "offer",
            ...(tuned ? { sdp: tuned } : {}),
          });
          this.emitSignal({
            type: "call_renegotiate",
            callId: this.activeCallId,
            callType: this.activeCallType,
            callerFingerprint: this.localFingerprint,
            recipientFingerprint: this.activePeerFingerprint,
            sdpType: "offer",
            sdp: pc.localDescription?.sdp,
          });
        } catch (err) {
          this.logger.warn("Renegotiation offer failed", err);
        } finally {
          this.isMakingOffer = false;
        }
      };

      if (attachLocalTracks) {
        this.attachLocalTracksToPeer(pc);
      }

      this.peerConnection = pc;
      return pc;
    } catch (err) {
      this.logger.warn("Failed creating RTCPeerConnection", err);
      return null;
    }
  }

  private scheduleIceRecovery(): void {
    this.clearDisconnectTimer();
    this.disconnectTimer = setTimeout(() => {
      if (this.state === CallState.CONNECTED) {
        this.setState(CallState.RECONNECTING);
        void this.attemptIceRestart();
      }
    }, this.disconnectGraceMs);
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  /**
   * Public hook triggered on `online` events or ICE disconnect/failure.
   * When the peer connection is already "connected", performs a silent ICE restart
   * without flipping the call UI state to RECONNECTING.
   */
  public async triggerNetworkRecovery(): Promise<void> {
    if (
      this.state !== CallState.CONNECTED &&
      this.state !== CallState.RECONNECTING &&
      this.state !== CallState.CONNECTING
    ) {
      return;
    }
    const alreadyConnected =
      this.peerConnection?.connectionState === "connected" ||
      this.peerConnection?.iceConnectionState === "connected" ||
      this.peerConnection?.iceConnectionState === "completed";
    await this.attemptIceRestart(alreadyConnected);
  }

  private async attemptIceRestart(silent = false): Promise<void> {
    const pc = this.peerConnection;
    if (!pc || !this.activeCallId || !this.activePeerFingerprint) return;
    if (this.iceRestartAttempts >= this.maxIceRestarts) {
      this.endCall("network_failed");
      return;
    }
    this.iceRestartAttempts += 1;
    if (!silent) {
      this.setState(CallState.RECONNECTING);
    }
    try {
      pc.restartIce?.();
      const offer = await pc.createOffer({ iceRestart: true });
      const tuned = offer.sdp ? preferOpusFecAndDtx(offer.sdp) : undefined;
      await pc.setLocalDescription({
        type: "offer",
        ...(tuned ? { sdp: tuned } : {}),
      });
      this.emitSignal({
        type: "call_renegotiate",
        callId: this.activeCallId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
        sdpType: "offer",
        sdp: pc.localDescription?.sdp,
      });
    } catch (err) {
      this.logger.warn("ICE restart attempt failed", err);
    }
  }

  private attachLocalTracksToPeer(pc: RTCPeerConnection): void {
    if (!this.localStream) return;
    const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
    const senders = pc.getSenders ? pc.getSenders() : [];

    for (const track of this.localStream.getTracks()) {
      const matching = transceivers.find(
        (t) =>
          t.receiver.track.kind === track.kind ||
          t.sender.track?.kind === track.kind,
      );

      if (matching) {
        if (matching.direction !== "sendrecv") {
          matching.direction = "sendrecv";
        }
        if (matching.sender.track?.id !== track.id) {
          try {
            void matching.sender.replaceTrack(track);
          } catch {
            try {
              pc.addTrack(track, this.localStream);
            } catch (err) {
              this.logger.debug("Duplicate track skipped", err);
            }
          }
        }
      } else {
        const existingSender = senders.find((s) => s.track?.id === track.id);
        if (!existingSender) {
          try {
            if (pc.addTransceiver) {
              pc.addTransceiver(track, {
                direction: "sendrecv",
                streams: [this.localStream],
              });
            } else {
              pc.addTrack(track, this.localStream);
            }
          } catch (err) {
            this.logger.debug("addTransceiver fallback to addTrack", err);
            pc.addTrack(track, this.localStream);
          }
        }
      }
    }
  }

  private flushLocalIceCandidates(): void {
    if (!this.activeCallId || !this.activePeerFingerprint) {
      this.pendingLocalIceCandidates = [];
      return;
    }
    this.canSendLocalIce = true;
    while (this.pendingLocalIceCandidates.length > 0) {
      const candidate = this.pendingLocalIceCandidates.shift();
      if (candidate) {
        this.emitSignal({
          type: "call_ice",
          callId: this.activeCallId,
          callType: this.activeCallType,
          callerFingerprint: this.localFingerprint,
          recipientFingerprint: this.activePeerFingerprint,
          candidate,
        });
      }
    }
  }

  private startRingingTimers(
    callId: string,
    recipientFp: string,
    type: CallType,
  ) {
    this.stopRingingTimers();
    // Re-send offer every 5s in case callee came online slightly after initial signal
    this.offerResendTimer = setInterval(() => {
      if (
        this.state !== CallState.OUTGOING_RINGING ||
        this.activeCallId !== callId
      ) {
        this.stopRingingTimers();
        return;
      }
      this.emitSignal({
        type: "call_offer",
        callId,
        callType: type,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: recipientFp,
        ...(this.localDisplayName
          ? { callerDisplayName: this.localDisplayName }
          : {}),
        sdp: this.lastSentOfferSdp,
      });
    }, this.offerResendMs);

    // 45s ring timeout -> no_answer
    this.ringTimeoutTimer = setTimeout(() => {
      if (
        this.state === CallState.OUTGOING_RINGING &&
        this.activeCallId === callId
      ) {
        this.endCall("no_answer");
      }
    }, this.ringTimeoutMs);
  }

  private stopRingingTimers() {
    if (this.offerResendTimer) {
      clearInterval(this.offerResendTimer);
      this.offerResendTimer = null;
    }
    if (this.ringTimeoutTimer) {
      clearTimeout(this.ringTimeoutTimer);
      this.ringTimeoutTimer = null;
    }
  }

  public async initiateCall(
    recipientFingerprint: string,
    type: CallType = "AUDIO",
  ): Promise<string> {
    if (!this.localFingerprint) {
      throw new Error("Cannot initiate call before identity is loaded");
    }
    if (this.isBusy()) {
      throw new Error(`Cannot initiate call while in state: ${this.state}`);
    }

    const callId = `call_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    this.activeCallId = callId;
    this.activePeerFingerprint = recipientFingerprint;
    this.activeCallType = type;
    this.isRemoteRinging = false;
    this.lastEndReason = null;
    this.pendingOfferSdp = null;
    this.canSendLocalIce = false;
    this.pendingLocalIceCandidates = [];
    this.outboundSeq = 0;
    this.iceRestartAttempts = 0;
    this.setState(CallState.OUTGOING_RINGING);

    await this.acquireLocalMedia(type);

    if (this.activeCallId !== callId) {
      this.stopLocalMediaStream();
      return callId;
    }

    const pc = this.createPeerConnection(true);
    let sdpOffer: string | undefined;

    if (pc) {
      try {
        const hasAudio = (this.localStream?.getAudioTracks().length ?? 0) > 0;
        const hasVideo = (this.localStream?.getVideoTracks().length ?? 0) > 0;
        if (!hasAudio) {
          pc.addTransceiver?.("audio", { direction: "recvonly" });
        }
        if (type === "VIDEO" && !hasVideo) {
          pc.addTransceiver?.("video", { direction: "recvonly" });
        }

        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: type === "VIDEO",
        });
        const tunedSdp = offer.sdp ? preferOpusFecAndDtx(offer.sdp) : undefined;
        await pc.setLocalDescription({
          type: "offer",
          ...(tunedSdp ? { sdp: tunedSdp } : {}),
        });
        sdpOffer = pc.localDescription?.sdp || tunedSdp || offer.sdp;
      } catch (err) {
        this.logger.warn("Failed creating SDP offer for call", err);
      }
    }

    this.lastSentOfferSdp = sdpOffer;
    this.emitSignal({
      type: "call_offer",
      callId,
      callType: type,
      callerFingerprint: this.localFingerprint,
      recipientFingerprint,
      ...(this.localDisplayName
        ? { callerDisplayName: this.localDisplayName }
        : {}),
      sdp: sdpOffer,
    });

    this.startRingingTimers(callId, recipientFingerprint, type);
    this.flushLocalIceCandidates();
    return callId;
  }

  public async acceptCall(callId: string): Promise<void> {
    if (
      this.state !== CallState.INCOMING_RINGING ||
      this.activeCallId !== callId
    ) {
      throw new Error("No pending incoming call to accept");
    }

    this.canSendLocalIce = false;
    this.pendingLocalIceCandidates = [];
    this.setState(CallState.CONNECTING);
    this.onConnectionStateChange?.("connecting");

    await this.acquireLocalMedia(this.activeCallType);

    if (
      this.activeCallId !== callId ||
      this.getState() !== CallState.CONNECTING
    ) {
      this.stopLocalMediaStream();
      return;
    }

    const pc = this.createPeerConnection(false);
    let sdpAnswer: string | undefined;

    if (pc && this.pendingOfferSdp) {
      try {
        await pc.setRemoteDescription(
          new RTCSessionDescription({
            type: "offer",
            sdp: this.pendingOfferSdp,
          }),
        );

        this.attachLocalTracksToPeer(pc);
        for (const tr of pc.getTransceivers ? pc.getTransceivers() : []) {
          if (tr.direction !== "sendrecv") {
            tr.direction = "sendrecv";
          }
        }

        await this.flushQueuedIce(pc, callId);

        const answer = await pc.createAnswer();
        const tuned = answer.sdp ? preferOpusFecAndDtx(answer.sdp) : undefined;
        await pc.setLocalDescription({
          type: "answer",
          ...(tuned ? { sdp: tuned } : {}),
        });
        sdpAnswer = pc.localDescription?.sdp || tuned || answer.sdp;
      } catch (err) {
        this.logger.warn("Failed creating SDP answer for call", err);
      }
    } else if (pc) {
      this.attachLocalTracksToPeer(pc);
    }

    if (this.activePeerFingerprint) {
      this.emitSignal({
        type: "call_answer",
        callId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
        sdp: sdpAnswer,
      });
    }

    this.flushLocalIceCandidates();
  }

  public rejectCall(callId: string): void {
    if (this.activeCallId === callId && this.activePeerFingerprint) {
      this.emitSignal({
        type: "call_reject",
        callId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
      });
    }
    this.cleanup(CallState.REJECTED, "rejected");
  }

  public endCall(reason: CallEndReason = "local_hangup"): void {
    if (this.activeCallId && this.activePeerFingerprint) {
      this.emitSignal({
        type: "call_end",
        callId: this.activeCallId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
      });
    }
    this.cleanup(CallState.ENDED, reason);
  }

  public async handleIncomingSignal(signal: CallSignal): Promise<void> {
    if (this.isDuplicateSignal(signal)) {
      return;
    }

    switch (signal.type) {
      case "call_offer": {
        // Ignore duplicate resend for the same active call
        if (this.activeCallId === signal.callId) {
          return;
        }

        // Glare handling (both peers called each other simultaneously)
        if (
          this.state === CallState.OUTGOING_RINGING &&
          this.activePeerFingerprint === signal.callerFingerprint
        ) {
          const polite = this.isPolitePeer(signal.callerFingerprint);
          if (polite) {
            this.logger.info(
              "Glare resolved: polite peer yielding outgoing call to incoming offer",
            );
            this.stopRingingTimers();
            this.stopLocalMediaStream();
            if (this.peerConnection) {
              this.peerConnection.close();
              this.peerConnection = null;
            }
            this.activeCallId = signal.callId;
            this.activeCallType = signal.callType;
            this.pendingOfferSdp = signal.sdp || null;
            this.setState(CallState.INCOMING_RINGING);
            this.emitSignal({
              type: "call_ringing",
              callId: signal.callId,
              callType: signal.callType,
              callerFingerprint: this.localFingerprint,
              recipientFingerprint: signal.callerFingerprint,
            });
          } else {
            // Impolite peer keeps its outgoing offer and ignores colliding offer
            this.logger.info(
              "Glare resolved: impolite peer ignoring colliding offer",
            );
          }
          return;
        }

        if (this.isBusy()) {
          this.emitSignal({
            type: "call_busy",
            callId: signal.callId,
            callType: signal.callType,
            callerFingerprint: this.localFingerprint,
            recipientFingerprint: signal.callerFingerprint,
          });
          return;
        }

        // Do NOT clear pendingIceByCall here so early candidates are preserved!
        this.activeCallId = signal.callId;
        this.activePeerFingerprint = signal.callerFingerprint;
        this.activeCallType = signal.callType;
        this.pendingOfferSdp = signal.sdp || null;
        this.setState(CallState.INCOMING_RINGING);

        // Acknowledge ringing so caller knows callee is actually reachable
        this.emitSignal({
          type: "call_ringing",
          callId: signal.callId,
          callType: signal.callType,
          callerFingerprint: this.localFingerprint,
          recipientFingerprint: signal.callerFingerprint,
        });
        break;
      }

      case "call_ringing":
        if (
          this.state === CallState.OUTGOING_RINGING &&
          this.activeCallId === signal.callId
        ) {
          this.isRemoteRinging = true;
          this.onRemoteRinging?.();
        }
        break;

      case "call_answer":
        if (
          this.state === CallState.OUTGOING_RINGING &&
          this.activeCallId === signal.callId
        ) {
          this.stopRingingTimers();
          // Transition to CONNECTING — only enter CONNECTED once ICE/connectionState confirms connected
          this.setState(CallState.CONNECTING);
          this.onConnectionStateChange?.("connecting");
          if (this.peerConnection && signal.sdp) {
            try {
              await this.peerConnection.setRemoteDescription(
                new RTCSessionDescription({
                  type: "answer",
                  sdp: signal.sdp,
                }),
              );
              await this.flushQueuedIce(this.peerConnection, signal.callId);
            } catch (err) {
              this.logger.warn("Failed setting remote answer SDP", err);
            }
          }
        }
        break;

      case "call_renegotiate":
        if (
          this.activeCallId === signal.callId &&
          this.peerConnection &&
          signal.sdp
        ) {
          const pc = this.peerConnection;
          const polite = this.isPolitePeer(signal.callerFingerprint);
          try {
            if (signal.sdpType === "offer") {
              if (this.isMakingOffer && !polite) return;
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: "offer", sdp: signal.sdp }),
              );
              const answer = await pc.createAnswer();
              const tuned = answer.sdp
                ? preferOpusFecAndDtx(answer.sdp)
                : undefined;
              await pc.setLocalDescription({
                type: "answer",
                ...(tuned ? { sdp: tuned } : {}),
              });
              this.emitSignal({
                type: "call_renegotiate",
                callId: signal.callId,
                callType: signal.callType,
                callerFingerprint: this.localFingerprint,
                recipientFingerprint: signal.callerFingerprint,
                sdpType: "answer",
                sdp: pc.localDescription?.sdp,
              });
            } else if (signal.sdpType === "answer") {
              if (pc.signalingState !== "have-local-offer") {
                this.logger.debug(
                  `Ignoring stale renegotiation answer in signalingState=${pc.signalingState}`,
                );
                return;
              }
              await pc.setRemoteDescription(
                new RTCSessionDescription({ type: "answer", sdp: signal.sdp }),
              );
              if (
                this.state === CallState.RECONNECTING &&
                (pc.connectionState === "connected" ||
                  pc.iceConnectionState === "connected" ||
                  pc.iceConnectionState === "completed")
              ) {
                this.clearDisconnectTimer();
                this.iceRestartAttempts = 0;
                this.onConnectionStateChange?.("connected");
                this.setState(CallState.CONNECTED);
              }
            }
          } catch (err) {
            this.logger.warn("Renegotiation signal handling failed", err);
          }
        }
        break;

      case "call_ice":
        if (!signal.candidate) return;
        if (
          this.activeCallId === signal.callId &&
          this.peerConnection &&
          this.peerConnection.remoteDescription
        ) {
          try {
            await this.peerConnection.addIceCandidate(
              new RTCIceCandidate(signal.candidate),
            );
          } catch (err) {
            this.logger.debug("Failed adding ICE candidate", err);
          }
        } else {
          // Always buffer by callId so candidates arriving before offer are preserved!
          this.queueEarlyIce(signal.callId, signal.candidate);
        }
        break;

      case "call_mute":
        if (this.activeCallId === signal.callId) {
          const mutePatch: { audioMuted?: boolean; videoMuted?: boolean } = {};
          if (signal.audioMuted !== undefined) {
            mutePatch.audioMuted = signal.audioMuted;
          }
          if (signal.videoMuted !== undefined) {
            mutePatch.videoMuted = signal.videoMuted;
          }
          this.onRemoteMuteChange?.(mutePatch);
        }
        break;

      case "call_reject":
        if (this.activeCallId === signal.callId) {
          this.cleanup(CallState.REJECTED, "rejected");
        }
        break;

      case "call_end":
        if (this.activeCallId === signal.callId) {
          this.cleanup(CallState.ENDED, "remote_hangup");
        }
        break;

      case "call_busy":
        if (this.activeCallId === signal.callId) {
          this.cleanup(CallState.BUSY, "busy");
        }
        break;
    }
  }

  public toggleAudio(enabled?: boolean): boolean {
    this.isAudioMuted = enabled !== undefined ? !enabled : !this.isAudioMuted;
    if (this.localStream) {
      this.localStream.getAudioTracks().forEach((track) => {
        track.enabled = !this.isAudioMuted;
      });
    }
    if (this.activeCallId && this.activePeerFingerprint) {
      this.emitSignal({
        type: "call_mute",
        callId: this.activeCallId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
        audioMuted: this.isAudioMuted,
      });
    }
    return !this.isAudioMuted;
  }

  public toggleVideo(enabled?: boolean): boolean {
    this.isVideoMuted = enabled !== undefined ? !enabled : !this.isVideoMuted;
    if (this.localStream) {
      this.localStream.getVideoTracks().forEach((track) => {
        track.enabled = !this.isVideoMuted;
      });
    }
    if (this.activeCallId && this.activePeerFingerprint) {
      this.emitSignal({
        type: "call_mute",
        callId: this.activeCallId,
        callType: this.activeCallType,
        callerFingerprint: this.localFingerprint,
        recipientFingerprint: this.activePeerFingerprint,
        videoMuted: this.isVideoMuted,
      });
    }
    return !this.isVideoMuted;
  }

  /**
   * Upgrades an active audio call to video mid-call via track attachment & renegotiation.
   */
  public async upgradeToVideo(): Promise<boolean> {
    if (!this.peerConnection || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) return false;
      this.localStream?.addTrack(videoTrack);
      this.activeCallType = "VIDEO";
      this.peerConnection.addTrack(videoTrack, this.localStream || videoStream);
      this.onLocalStream?.(this.localStream || videoStream);
      return true;
    } catch (err) {
      this.onMediaError?.("Could not enable camera for video upgrade.");
      this.logger.warn("upgradeToVideo failed", err);
      return false;
    }
  }

  /**
   * Replaces outgoing video track (e.g., front/back camera switch).
   */
  public async switchCamera(deviceId?: string): Promise<boolean> {
    if (!this.peerConnection || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: deviceId
          ? { deviceId: { exact: deviceId } }
          : { facingMode: "environment" },
        audio: false,
      });
      const newTrack = stream.getVideoTracks()[0];
      if (!newTrack) return false;
      const sender = this.peerConnection
        .getSenders()
        .find((s) => s.track?.kind === "video");
      if (sender) {
        await sender.replaceTrack(newTrack);
      }
      const oldTrack = this.localStream?.getVideoTracks()[0];
      if (oldTrack) {
        oldTrack.stop();
        this.localStream?.removeTrack(oldTrack);
      }
      this.localStream?.addTrack(newTrack);
      if (this.localStream) this.onLocalStream?.(this.localStream);
      return true;
    } catch (err) {
      this.logger.warn("switchCamera failed", err);
      return false;
    }
  }

  /**
   * Shares desktop/browser screen via getDisplayMedia and replaces video sender.
   */
  public async shareScreen(): Promise<boolean> {
    if (
      !this.peerConnection ||
      typeof navigator === "undefined" ||
      !("getDisplayMedia" in (navigator.mediaDevices ?? {}))
    ) {
      return false;
    }
    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      const screenTrack = screenStream.getVideoTracks()[0];
      if (!screenTrack) return false;
      const sender = this.peerConnection
        .getSenders()
        .find((s) => s.track?.kind === "video");
      if (sender) {
        await sender.replaceTrack(screenTrack);
      } else {
        this.peerConnection.addTrack(screenTrack, screenStream);
      }
      return true;
    } catch (err) {
      this.logger.warn("shareScreen cancelled or failed", err);
      return false;
    }
  }

  /**
   * Queries WebRTC getStats() for call quality metrics and selected candidate pair type.
   */
  public async getStatsSnapshot(): Promise<CallStatsSnapshot | null> {
    if (!this.peerConnection?.getStats) return null;
    try {
      const report = await this.peerConnection.getStats();
      let rttMs: number | null = null;
      let packetLossPct: number | null = null;
      let jitterMs: number | null = null;
      let bitrateKbps: number | null = null;
      let candidateType = "unknown";
      const candidates = new Map<string, string>();
      let selectedRemoteId: string | null = null;

      report.forEach((stat: Record<string, unknown>) => {
        if (stat.type === "remote-candidate" && typeof stat.id === "string") {
          candidates.set(stat.id, String(stat.candidateType ?? "unknown"));
        }
        if (stat.type === "candidate-pair" && stat.state === "succeeded") {
          if (typeof stat.currentRoundTripTime === "number") {
            rttMs = Math.round(stat.currentRoundTripTime * 1000);
          }
          if (typeof stat.remoteCandidateId === "string") {
            selectedRemoteId = stat.remoteCandidateId;
          }
        }
        if (stat.type === "inbound-rtp" && stat.kind === "audio") {
          if (typeof stat.jitter === "number") {
            jitterMs = Math.round(stat.jitter * 1000);
          }
          const lost = Number(stat.packetsLost ?? 0);
          const recv = Number(stat.packetsReceived ?? 0);
          if (lost + recv > 0) {
            packetLossPct = Math.round((lost / (lost + recv)) * 1000) / 10;
          }
          const bytes = Number(stat.bytesReceived ?? 0);
          const ts = Number(stat.timestamp ?? Date.now());
          if (this.lastStatsTimestamp > 0 && ts > this.lastStatsTimestamp) {
            bitrateKbps = Math.round(
              ((bytes - this.lastBytesReceived) * 8) /
                (ts - this.lastStatsTimestamp),
            );
          }
          this.lastBytesReceived = bytes;
          this.lastStatsTimestamp = ts;
        }
      });

      if (selectedRemoteId) {
        candidateType = candidates.get(selectedRemoteId) ?? "unknown";
      }

      return { rttMs, packetLossPct, jitterMs, bitrateKbps, candidateType };
    } catch (err) {
      this.logger.debug("getStats failed", err);
      return null;
    }
  }

  /**
   * Adapts outbound video bitrate/resolution when packet loss > 5% or RTT > 350ms.
   */
  public async adaptBitrateForNetwork(
    packetLossPct: number | null,
    rttMs: number | null,
  ): Promise<void> {
    if (!this.peerConnection) return;
    const degraded =
      (packetLossPct !== null && packetLossPct > 5) ||
      (rttMs !== null && rttMs > 350);
    for (const sender of this.peerConnection.getSenders()) {
      if (sender.track?.kind !== "video") continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) continue;
        const enc = params.encodings[0]!;
        enc.maxBitrate = degraded ? 250_000 : 1_200_000;
        enc.scaleResolutionDownBy = degraded ? 2 : 1;
        await sender.setParameters(params);
      } catch (err) {
        this.logger.debug("setParameters bitrate adaptation skipped", err);
      }
    }
  }

  private async acquireLocalMedia(type: CallType): Promise<void> {
    if (
      typeof navigator !== "undefined" &&
      navigator.mediaDevices?.getUserMedia
    ) {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video:
            type === "VIDEO"
              ? {
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                  frameRate: { ideal: 30 },
                }
              : false,
        });
        this.localStream = stream;
        this.onLocalStream?.(stream);
      } catch (err) {
        if (type === "VIDEO") {
          try {
            const audioOnly = await navigator.mediaDevices.getUserMedia({
              audio: audioConstraints,
              video: false,
            });
            this.localStream = audioOnly;
            this.onLocalStream?.(audioOnly);
            this.onMediaError?.(
              "Camera unavailable — continuing with voice audio.",
            );
            return;
          } catch (audioErr) {
            this.logger.warn("Audio fallback getUserMedia failed", audioErr);
          }
        }
        const message =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Microphone/camera permission denied. Allow access in your browser/app settings so the peer can hear you."
            : "Could not access microphone. You can still listen to incoming audio.";
        this.onMediaError?.(message);
        this.logger.warn("getUserMedia failed or denied", err);
      }
    }
  }

  private stopLocalMediaStream(): void {
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }
  }

  private setState(newState: CallState, reason?: CallEndReason): void {
    this.state = newState;
    if (reason) this.lastEndReason = reason;
    this.onStateChanged?.(newState, reason);
  }

  private cleanup(terminalState: CallState, reason?: CallEndReason): void {
    this.stopRingingTimers();
    this.clearDisconnectTimer();
    this.stopLocalMediaStream();
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
    this.stableRemoteStream = null;
    this.remoteTracks.clear();
    this.pendingOfferSdp = null;
    this.lastSentOfferSdp = undefined;
    if (this.activeCallId) {
      this.pendingIceByCall.delete(this.activeCallId);
      this.seenSeqByCall.delete(this.activeCallId);
    }
    this.canSendLocalIce = false;
    this.pendingLocalIceCandidates = [];
    this.isRemoteRinging = false;
    this.iceRestartAttempts = 0;
    this.callStartTime = null;
    this.activeCallId = null;
    this.activePeerFingerprint = null;
    this.lastBytesReceived = 0;
    this.lastStatsTimestamp = 0;
    this.setState(terminalState, reason);
  }
}
