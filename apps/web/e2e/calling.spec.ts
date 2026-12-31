import { test, expect, type Page, type BrowserContext } from "@playwright/test";

/**
 * Two-context Playwright WebRTC Calling E2E Suite
 *
 * Uses Chromium fake media flags (--use-fake-ui-for-media-stream, --use-fake-device-for-media-stream)
 * and a deterministic in-test signaling bridge between two isolated browser contexts.
 * Verifies:
 * 1. Audio call connects and remote audio track is live.
 * 2. Video call connects and remote <video> receives decoded frames (videoWidth > 0).
 * 3. Hang-up ends the call cleanly on both sides.
 * 4. Reject transitions both peers to rejected/ended.
 * 5. No-answer timeout triggers on the caller when the callee ignores the offer.
 */

interface SignalEnvelope {
  type: "offer" | "ringing" | "answer" | "ice" | "reject" | "hangup";
  callId: string;
  callType: "AUDIO" | "VIDEO";
  from: string;
  to: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit;
}

async function mountPeerHarness(
  page: Page,
  peerId: string,
  ringTimeoutMs: number,
  dispatch: (sig: SignalEnvelope) => Promise<void>,
) {
  await page.goto("/");
  await page.exposeFunction("__cmEmitSignal", async (sig: SignalEnvelope) => {
    await dispatch(sig);
  });

  await page.evaluate(
    ({ id, timeoutMs }) => {
      const state = {
        id,
        remoteIdCache: "",
        callId: null as string | null,
        callType: "AUDIO" as "AUDIO" | "VIDEO",
        callState: "IDLE",
        endReason: null as string | null,
        pc: null as RTCPeerConnection | null,
        localStream: null as MediaStream | null,
        remoteStream: new MediaStream(),
        pendingIce: new Map<string, RTCIceCandidateInit[]>(),
        ringTimer: null as number | null,
        videoEl: null as HTMLVideoElement | null,
        audioEl: null as HTMLAudioElement | null,
      };

      const ensureMediaEls = () => {
        if (!state.videoEl) {
          const v = document.createElement("video");
          v.autoplay = true;
          v.playsInline = true;
          v.muted = true;
          v.srcObject = state.remoteStream;
          v.style.width = "160px";
          v.style.height = "120px";
          document.body.appendChild(v);
          state.videoEl = v;
        }
        if (!state.audioEl) {
          const a = document.createElement("audio");
          a.autoplay = true;
          a.srcObject = state.remoteStream;
          document.body.appendChild(a);
          state.audioEl = a;
        }
      };

      const cleanup = (nextState: string, reason: string | null) => {
        if (state.ringTimer !== null) {
          clearTimeout(state.ringTimer);
          state.ringTimer = null;
        }
        state.localStream?.getTracks().forEach((t) => t.stop());
        state.localStream = null;
        state.pc?.close();
        state.pc = null;
        state.remoteStream
          .getTracks()
          .forEach((t) => state.remoteStream.removeTrack(t));
        state.callState = nextState;
        state.endReason = reason;
        state.callId = null;
      };

      const emit = (sig: SignalEnvelope) =>
        (
          window as unknown as {
            __cmEmitSignal: (s: SignalEnvelope) => Promise<void>;
          }
        ).__cmEmitSignal(sig);

      const createPc = (
        remoteId: string,
        callId: string,
        callType: "AUDIO" | "VIDEO",
      ) => {
        ensureMediaEls();
        const pc = new RTCPeerConnection({ iceServers: [] });
        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            void emit({
              type: "ice",
              callId,
              callType,
              from: state.id,
              to: remoteId,
              candidate: ev.candidate.toJSON(),
            });
          }
        };
        pc.ontrack = (ev) => {
          if (
            !state.remoteStream.getTracks().some((t) => t.id === ev.track.id)
          ) {
            state.remoteStream.addTrack(ev.track);
          }
          void state.videoEl?.play().catch(() => {});
          void state.audioEl?.play().catch(() => {});
        };
        const onConn = () => {
          if (
            pc.connectionState === "connected" ||
            pc.iceConnectionState === "connected" ||
            pc.iceConnectionState === "completed"
          ) {
            if (state.ringTimer !== null) {
              clearTimeout(state.ringTimer);
              state.ringTimer = null;
            }
            state.callState = "CONNECTED";
          }
        };
        pc.onconnectionstatechange = onConn;
        pc.oniceconnectionstatechange = onConn;
        state.pc = pc;
        return pc;
      };

      const api = {
        async startCall(remoteId: string, callType: "AUDIO" | "VIDEO") {
          const callId = `e2e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          state.callId = callId;
          state.callType = callType;
          state.callState = "OUTGOING_RINGING";
          state.endReason = null;
          state.localStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: callType === "VIDEO",
          });
          const pc = createPc(remoteId, callId, callType);
          for (const t of state.localStream.getTracks()) {
            pc.addTrack(t, state.localStream);
          }
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await emit({
            type: "offer",
            callId,
            callType,
            from: state.id,
            to: remoteId,
            sdp: pc.localDescription?.sdp || offer.sdp,
          });
          state.ringTimer = window.setTimeout(() => {
            if (
              state.callState === "OUTGOING_RINGING" &&
              state.callId === callId
            ) {
              cleanup("ENDED", "no_answer");
            }
          }, timeoutMs);
          return callId;
        },
        async acceptCall(callId: string) {
          if (
            state.callState !== "INCOMING_RINGING" ||
            state.callId !== callId
          ) {
            throw new Error("No incoming call");
          }
          state.callState = "CONNECTING";
          const pc = state.pc!;
          state.localStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: state.callType === "VIDEO",
          });
          for (const t of state.localStream.getTracks()) {
            pc.addTrack(t, state.localStream);
          }
          const queued = state.pendingIce.get(callId) ?? [];
          for (const c of queued) {
            await pc.addIceCandidate(new RTCIceCandidate(c));
          }
          state.pendingIce.delete(callId);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await emit({
            type: "answer",
            callId,
            callType: state.callType,
            from: state.id,
            to: state.remoteIdCache,
            sdp: pc.localDescription?.sdp || answer.sdp,
          });
        },
        async rejectCall(callId: string) {
          await emit({
            type: "reject",
            callId,
            callType: state.callType,
            from: state.id,
            to: state.remoteIdCache,
          });
          cleanup("REJECTED", "rejected");
        },
        async hangUp() {
          if (state.callId) {
            await emit({
              type: "hangup",
              callId: state.callId,
              callType: state.callType,
              from: state.id,
              to: state.remoteIdCache,
            });
          }
          cleanup("ENDED", "local_hangup");
        },
        async onSignal(sig: SignalEnvelope) {
          if (sig.type === "offer") {
            state.callId = sig.callId;
            state.callType = sig.callType;
            state.remoteIdCache = sig.from;
            state.callState = "INCOMING_RINGING";
            const pc = createPc(sig.from, sig.callId, sig.callType);
            await pc.setRemoteDescription({ type: "offer", sdp: sig.sdp });
            await emit({
              type: "ringing",
              callId: sig.callId,
              callType: sig.callType,
              from: state.id,
              to: sig.from,
            });
          } else if (sig.type === "ringing") {
            state.remoteIdCache = sig.from;
          } else if (
            sig.type === "answer" &&
            state.pc &&
            state.callId === sig.callId
          ) {
            state.remoteIdCache = sig.from;
            state.callState = "CONNECTING";
            await state.pc.setRemoteDescription({
              type: "answer",
              sdp: sig.sdp,
            });
            const queued = state.pendingIce.get(sig.callId) ?? [];
            for (const c of queued) {
              await state.pc.addIceCandidate(new RTCIceCandidate(c));
            }
            state.pendingIce.delete(sig.callId);
          } else if (sig.type === "ice" && sig.candidate) {
            if (
              state.pc &&
              state.pc.remoteDescription &&
              state.callId === sig.callId
            ) {
              await state.pc.addIceCandidate(
                new RTCIceCandidate(sig.candidate),
              );
            } else {
              const q = state.pendingIce.get(sig.callId) ?? [];
              q.push(sig.candidate);
              state.pendingIce.set(sig.callId, q);
            }
          } else if (sig.type === "reject" && state.callId === sig.callId) {
            cleanup("REJECTED", "rejected");
          } else if (sig.type === "hangup" && state.callId === sig.callId) {
            cleanup("ENDED", "remote_hangup");
          }
        },
        snapshot() {
          const audioTracks = state.remoteStream.getAudioTracks();
          const videoTracks = state.remoteStream.getVideoTracks();
          return {
            callState: state.callState,
            endReason: state.endReason,
            callId: state.callId,
            remoteAudioLive: audioTracks.some((t) => t.readyState === "live"),
            remoteVideoLive: videoTracks.some((t) => t.readyState === "live"),
            videoWidth: state.videoEl?.videoWidth ?? 0,
            videoHeight: state.videoEl?.videoHeight ?? 0,
          };
        },
      };

      (window as unknown as { __cmPeer: typeof api }).__cmPeer = api;
    },
    { id: peerId, timeoutMs: ringTimeoutMs },
  );
}

async function setupPair(
  browser: { newContext: () => Promise<BrowserContext> },
  ringTimeoutMs = 15_000,
) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  const dispatch = async (sig: SignalEnvelope) => {
    const target = sig.to === "alice" ? pageA : pageB;
    await target.evaluate((s) => {
      return (
        window as unknown as {
          __cmPeer: { onSignal: (x: SignalEnvelope) => Promise<void> };
        }
      ).__cmPeer.onSignal(s);
    }, sig);
  };

  await mountPeerHarness(pageA, "alice", ringTimeoutMs, dispatch);
  await mountPeerHarness(pageB, "bob", ringTimeoutMs, dispatch);

  return { ctxA, ctxB, pageA, pageB };
}

const getSnap = (page: Page) =>
  page.evaluate(() =>
    (
      window as unknown as {
        __cmPeer: {
          snapshot: () => {
            callState: string;
            endReason: string | null;
            callId: string | null;
            remoteAudioLive: boolean;
            remoteVideoLive: boolean;
            videoWidth: number;
            videoHeight: number;
          };
        };
      }
    ).__cmPeer.snapshot(),
  );

test.describe("Two-Context WebRTC Calling E2E", () => {
  test("audio call connects with live remote audio track and hangs up cleanly on both sides", async ({
    browser,
  }) => {
    const { ctxA, ctxB, pageA, pageB } = await setupPair(browser);
    try {
      const callId = await pageA.evaluate(() =>
        (
          window as unknown as {
            __cmPeer: {
              startCall: (to: string, t: "AUDIO" | "VIDEO") => Promise<string>;
            };
          }
        ).__cmPeer.startCall("bob", "AUDIO"),
      );

      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("INCOMING_RINGING");

      await pageB.evaluate(
        (id) =>
          (
            window as unknown as {
              __cmPeer: { acceptCall: (c: string) => Promise<void> };
            }
          ).__cmPeer.acceptCall(id),
        callId,
      );

      await expect
        .poll(async () => (await getSnap(pageA)).callState)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pageA)).remoteAudioLive)
        .toBe(true);
      await expect
        .poll(async () => (await getSnap(pageB)).remoteAudioLive)
        .toBe(true);

      await pageA.evaluate(() =>
        (
          window as unknown as {
            __cmPeer: { hangUp: () => Promise<void> };
          }
        ).__cmPeer.hangUp(),
      );

      await expect
        .poll(async () => (await getSnap(pageA)).callState)
        .toBe("ENDED");
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("ENDED");
      expect((await getSnap(pageB)).endReason).toBe("remote_hangup");
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test("video call delivers decoded remote video frames (videoWidth > 0)", async ({
    browser,
  }) => {
    const { ctxA, ctxB, pageA, pageB } = await setupPair(browser);
    try {
      const callId = await pageA.evaluate(() =>
        (
          window as unknown as {
            __cmPeer: {
              startCall: (to: string, t: "AUDIO" | "VIDEO") => Promise<string>;
            };
          }
        ).__cmPeer.startCall("bob", "VIDEO"),
      );

      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("INCOMING_RINGING");
      await pageB.evaluate(
        (id) =>
          (
            window as unknown as {
              __cmPeer: { acceptCall: (c: string) => Promise<void> };
            }
          ).__cmPeer.acceptCall(id),
        callId,
      );

      await expect
        .poll(async () => (await getSnap(pageA)).callState)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pageA)).videoWidth)
        .toBeGreaterThan(0);
      await expect
        .poll(async () => (await getSnap(pageB)).videoWidth)
        .toBeGreaterThan(0);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test("reject ends call cleanly on both sides", async ({ browser }) => {
    const { ctxA, ctxB, pageA, pageB } = await setupPair(browser);
    try {
      const callId = await pageA.evaluate(() =>
        (
          window as unknown as {
            __cmPeer: {
              startCall: (to: string, t: "AUDIO" | "VIDEO") => Promise<string>;
            };
          }
        ).__cmPeer.startCall("bob", "AUDIO"),
      );
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("INCOMING_RINGING");

      await pageB.evaluate(
        (id) =>
          (
            window as unknown as {
              __cmPeer: { rejectCall: (c: string) => Promise<void> };
            }
          ).__cmPeer.rejectCall(id),
        callId,
      );

      await expect
        .poll(async () => (await getSnap(pageA)).callState)
        .toBe("REJECTED");
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("REJECTED");
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test("no-answer timeout ends caller with no_answer", async ({ browser }) => {
    const { ctxA, ctxB, pageA, pageB } = await setupPair(browser, 1500);
    try {
      await pageA.evaluate(() =>
        (
          window as unknown as {
            __cmPeer: {
              startCall: (to: string, t: "AUDIO" | "VIDEO") => Promise<string>;
            };
          }
        ).__cmPeer.startCall("bob", "AUDIO"),
      );
      await expect
        .poll(async () => (await getSnap(pageB)).callState)
        .toBe("INCOMING_RINGING");
      await expect
        .poll(async () => (await getSnap(pageA)).callState, { timeout: 5000 })
        .toBe("ENDED");
      expect((await getSnap(pageA)).endReason).toBe("no_answer");
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
