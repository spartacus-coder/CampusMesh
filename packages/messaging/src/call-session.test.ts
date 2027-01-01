import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CallSessionManager,
  CallState,
  preferOpusFecAndDtx,
  type CallSignal,
} from "./call-session";
import { createLogger } from "./logger";

const silentLogger = createLogger("test", "silent");

describe("CallSessionManager WebRTC Calling Suite", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("should initiate call, transition state, and dispatch call_offer signal with seq", async () => {
    const signals: CallSignal[] = [];
    const manager = new CallSessionManager({
      localFingerprint: "fp-alice",
      sendSignal: (sig) => signals.push(sig),
      logger: silentLogger,
    });

    expect(manager.getState()).toBe(CallState.IDLE);

    const callId = await manager.initiateCall("fp-bob", "VIDEO");

    expect(callId).toBeDefined();
    expect(manager.getState()).toBe(CallState.OUTGOING_RINGING);
    expect(manager.getActiveCallId()).toBe(callId);
    expect(manager.getActivePeerFingerprint()).toBe("fp-bob");
    expect(manager.getCallType()).toBe("VIDEO");

    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      type: "call_offer",
      callId,
      callType: "VIDEO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      seq: 1,
    });
    manager.endCall();
  });

  it("should refuse to initiate a call before local identity is set", async () => {
    const manager = new CallSessionManager({
      localFingerprint: "",
      sendSignal: vi.fn(),
      logger: silentLogger,
    });
    await expect(manager.initiateCall("fp-bob", "AUDIO")).rejects.toThrow(
      /identity is loaded/,
    );
  });

  it("should enter CONNECTING (not CONNECTED) on accept/answer until ICE connects", async () => {
    const router = (sig: CallSignal) => {
      if (sig.recipientFingerprint === "fp-alice") {
        void alice.handleIncomingSignal(sig);
      } else if (sig.recipientFingerprint === "fp-bob") {
        void bob.handleIncomingSignal(sig);
      }
    };

    const alice = new CallSessionManager({
      localFingerprint: "fp-alice",
      localDisplayName: "Alice",
      sendSignal: router,
      logger: silentLogger,
    });
    const bob = new CallSessionManager({
      localFingerprint: "fp-bob",
      localDisplayName: "Bob",
      sendSignal: router,
      logger: silentLogger,
    });

    const callId = await alice.initiateCall("fp-bob", "AUDIO");
    expect(alice.getState()).toBe(CallState.OUTGOING_RINGING);
    expect(bob.getState()).toBe(CallState.INCOMING_RINGING);
    expect(alice.getIsRemoteRinging()).toBe(true); // call_ringing ack received

    await bob.acceptCall(callId);
    // Neither side claims CONNECTED before ICE actually connects!
    expect(bob.getState()).toBe(CallState.CONNECTING);
    expect(alice.getState()).toBe(CallState.CONNECTING);

    alice.endCall();
    expect(alice.getState()).toBe(CallState.ENDED);
    expect(bob.getState()).toBe(CallState.ENDED);
    expect(bob.getLastEndReason()).toBe("remote_hangup");
  });

  it("should timeout outgoing ringing after ringTimeoutMs with no_answer", async () => {
    vi.useFakeTimers();
    const alice = new CallSessionManager({
      localFingerprint: "fp-alice",
      sendSignal: vi.fn(),
      ringTimeoutMs: 45_000,
      offerResendMs: 5_000,
      logger: silentLogger,
    });

    await alice.initiateCall("fp-bob", "AUDIO");
    expect(alice.getState()).toBe(CallState.OUTGOING_RINGING);

    await vi.advanceTimersByTimeAsync(45_100);
    expect(alice.getState()).toBe(CallState.ENDED);
    expect(alice.getLastEndReason()).toBe("no_answer");
  });

  it("should resolve simultaneous-call glare deterministically (polite peer yields)", async () => {
    const alice = new CallSessionManager({
      localFingerprint: "fp-alice", // polite ("fp-alice" < "fp-bob")
      sendSignal: vi.fn(),
      logger: silentLogger,
    });
    const bob = new CallSessionManager({
      localFingerprint: "fp-bob", // impolite
      sendSignal: vi.fn(),
      logger: silentLogger,
    });

    await alice.initiateCall("fp-bob", "AUDIO");
    await bob.initiateCall("fp-alice", "AUDIO");

    // Both receive each other's colliding offer
    await alice.handleIncomingSignal({
      type: "call_offer",
      callId: "bob-call-1",
      callType: "AUDIO",
      callerFingerprint: "fp-bob",
      recipientFingerprint: "fp-alice",
      seq: 1,
    });
    await bob.handleIncomingSignal({
      type: "call_offer",
      callId: "alice-call-1",
      callType: "AUDIO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      seq: 1,
    });

    // Polite Alice yields to Bob's call; impolite Bob stays OUTGOING_RINGING
    expect(alice.getState()).toBe(CallState.INCOMING_RINGING);
    expect(alice.getActiveCallId()).toBe("bob-call-1");
    expect(bob.getState()).toBe(CallState.OUTGOING_RINGING);
    alice.endCall();
    bob.endCall();
  });

  it("should buffer early ICE candidates keyed by callId before offer arrives", async () => {
    const bob = new CallSessionManager({
      localFingerprint: "fp-bob",
      sendSignal: vi.fn(),
      logger: silentLogger,
    });

    // ICE candidate arrives BEFORE the call_offer!
    await bob.handleIncomingSignal({
      type: "call_ice",
      callId: "early-call",
      callType: "AUDIO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      seq: 2,
      candidate: {
        candidate: "candidate:1 1 UDP 2122252543 192.168.1.10 50000 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    });

    // Now the offer arrives — must NOT wipe the early candidate buffer!
    await bob.handleIncomingSignal({
      type: "call_offer",
      callId: "early-call",
      callType: "AUDIO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      seq: 1,
    });

    const map = (
      bob as unknown as {
        pendingIceByCall: Map<string, RTCIceCandidateInit[]>;
      }
    ).pendingIceByCall;
    expect(map.get("early-call")).toHaveLength(1);
    bob.endCall();
  });

  it("should deduplicate signals with repeated seq numbers and handle call_mute", async () => {
    const muteEvents: Array<{ audioMuted?: boolean; videoMuted?: boolean }> =
      [];
    const bob = new CallSessionManager({
      localFingerprint: "fp-bob",
      sendSignal: vi.fn(),
      onRemoteMuteChange: (m) => muteEvents.push(m),
      logger: silentLogger,
    });

    await bob.handleIncomingSignal({
      type: "call_offer",
      callId: "mute-call",
      callType: "AUDIO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      seq: 1,
    });

    const muteSig: CallSignal = {
      type: "call_mute",
      callId: "mute-call",
      callType: "AUDIO",
      callerFingerprint: "fp-alice",
      recipientFingerprint: "fp-bob",
      audioMuted: true,
      seq: 5,
    };
    await bob.handleIncomingSignal(muteSig);
    await bob.handleIncomingSignal(muteSig); // duplicate seq
    expect(muteEvents).toHaveLength(1);
    expect(muteEvents[0]).toEqual({ audioMuted: true });
    bob.endCall();
  });

  it("should prefer Opus FEC and DTX in SDP", () => {
    const sdp =
      "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\n";
    const tuned = preferOpusFecAndDtx(sdp);
    expect(tuned).toContain("useinbandfec=1");
    expect(tuned).toContain("usedtx=1");
  });

  it("should send busy response to third caller during active call", async () => {
    const signals: CallSignal[] = [];
    const manager = new CallSessionManager({
      localFingerprint: "fp-bob",
      sendSignal: (sig) => signals.push(sig),
      logger: silentLogger,
    });

    await manager.initiateCall("fp-alice", "AUDIO");
    await manager.handleIncomingSignal({
      type: "call_offer",
      callId: "call-eve",
      callType: "AUDIO",
      callerFingerprint: "fp-eve",
      recipientFingerprint: "fp-bob",
      seq: 1,
    });

    expect(signals.find((s) => s.type === "call_busy")).toMatchObject({
      callerFingerprint: "fp-bob",
      recipientFingerprint: "fp-eve",
    });
    manager.endCall();
  });

  it("should not enter RECONNECTING on silent triggerNetworkRecovery when already connected, and should return to CONNECTED after renegotiation answer", async () => {
    const origPC = (globalThis as Record<string, unknown>)["RTCPeerConnection"];
    const origDesc = (globalThis as Record<string, unknown>)[
      "RTCSessionDescription"
    ];

    class MockPC {
      connectionState = "connected";
      iceConnectionState = "connected";
      signalingState = "have-local-offer";
      localDescription: { type: string; sdp: string } | null = null;
      remoteDescription: { type: string; sdp: string } | null = null;
      onicecandidate: unknown = null;
      ontrack: unknown = null;
      onconnectionstatechange: unknown = null;
      oniceconnectionstatechange: unknown = null;
      onnegotiationneeded: unknown = null;
      restartIce = vi.fn();
      close = vi.fn();
      getTransceivers = () => [];
      getSenders = () => [];
      addTransceiver = vi.fn();
      async createOffer() {
        return {
          type: "offer",
          sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        };
      }
      async setLocalDescription(d: { type: string; sdp: string }) {
        this.localDescription = d;
      }
      async setRemoteDescription(d: { type: string; sdp: string }) {
        this.remoteDescription = d;
      }
    }

    (globalThis as Record<string, unknown>)["RTCPeerConnection"] = MockPC;
    (globalThis as Record<string, unknown>)["RTCSessionDescription"] = class {
      type: string;
      sdp: string;
      constructor(init: { type: string; sdp: string }) {
        this.type = init.type;
        this.sdp = init.sdp;
      }
    };

    try {
      const states: CallState[] = [];
      const signals: CallSignal[] = [];
      const mgr = new CallSessionManager({
        localFingerprint: "fp-alice",
        sendSignal: (s) => signals.push(s),
        onStateChanged: (st) => states.push(st),
        logger: silentLogger,
      });

      const callId = await mgr.initiateCall("fp-bob", "AUDIO");
      // Manually transition to CONNECTED via internal connected state callback
      const priv = mgr as unknown as {
        state: CallState;
        iceRestartAttempts: number;
        peerConnection: MockPC;
      };
      priv.state = CallState.CONNECTED;
      states.length = 0;

      // 1. Healthy link: triggerNetworkRecovery must NOT flip state to RECONNECTING
      await mgr.triggerNetworkRecovery();
      expect(mgr.getState()).toBe(CallState.CONNECTED);
      expect(states).not.toContain(CallState.RECONNECTING);
      expect(priv.peerConnection.restartIce).toHaveBeenCalledTimes(1);

      // 2. If already in RECONNECTING and renegotiation answer arrives while PC is connected -> returns to CONNECTED
      priv.state = CallState.RECONNECTING;
      priv.iceRestartAttempts = 2;
      await mgr.handleIncomingSignal({
        type: "call_renegotiate",
        callId,
        callType: "AUDIO",
        callerFingerprint: "fp-bob",
        recipientFingerprint: "fp-alice",
        sdpType: "answer",
        sdp: "v=0\r\n",
        seq: 10,
      });
      expect(mgr.getState()).toBe(CallState.CONNECTED);
      expect(priv.iceRestartAttempts).toBe(0);

      // 3. Stale renegotiation answer when signalingState !== "have-local-offer" must be ignored
      priv.state = CallState.RECONNECTING;
      priv.peerConnection.signalingState = "stable";
      await mgr.handleIncomingSignal({
        type: "call_renegotiate",
        callId,
        callType: "AUDIO",
        callerFingerprint: "fp-bob",
        recipientFingerprint: "fp-alice",
        sdpType: "answer",
        sdp: "v=0\r\n",
        seq: 11,
      });
      expect(mgr.getState()).toBe(CallState.RECONNECTING);
      mgr.endCall();
    } finally {
      (globalThis as Record<string, unknown>)["RTCPeerConnection"] = origPC;
      (globalThis as Record<string, unknown>)["RTCSessionDescription"] =
        origDesc;
    }
  });
});
