import {
  CallSessionManager,
  type CallSignal,
  type CallState,
} from "@campusmesh/messaging";

declare global {
  interface Window {
    __sendSignal: (sigJson: string) => Promise<void>;
    __states: CallState[];
    __mgr: CallSessionManager;
    __mountCampusMeshPeer: (opts: {
      localFingerprint: string;
      localDisplayName: string;
      ringTimeoutMs?: number;
      offerResendMs?: number;
    }) => void;
    __peerSnapshot: () => {
      st: CallState;
      states: string;
      reason: string | null;
      tracks: string[];
      videoWidth: number;
      videoHeight: number;
    };
  }
}

window.__states = [];

window.__mountCampusMeshPeer = (opts) => {
  window.__states = [];
  window.__mgr = new CallSessionManager({
    localFingerprint: opts.localFingerprint,
    localDisplayName: opts.localDisplayName,
    iceServers: [],
    ...(opts.ringTimeoutMs !== undefined
      ? { ringTimeoutMs: opts.ringTimeoutMs }
      : {}),
    ...(opts.offerResendMs !== undefined
      ? { offerResendMs: opts.offerResendMs }
      : {}),
    sendSignal: (signal: CallSignal) => {
      void window.__sendSignal(JSON.stringify(signal));
    },
    onStateChanged: (st) => {
      window.__states.push(st);
    },
    onMediaError: (err) => {
      console.error("[E2E MEDIA ERROR]", err);
    },
    onRemoteStream: (stream) => {
      let video = document.getElementById("rv") as HTMLVideoElement | null;
      if (!video) {
        video = document.createElement("video");
        video.id = "rv";
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        document.body.appendChild(video);
      }
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      void video.play().catch(() => {});
    },
  });
};

window.__peerSnapshot = () => {
  const s = window.__mgr.getRemoteStream();
  const v = document.getElementById("rv") as HTMLVideoElement | null;
  return {
    st: window.__mgr.getState(),
    states: window.__states.join(">"),
    reason: window.__mgr.getLastEndReason(),
    tracks: s
      ? s
          .getTracks()
          .map((t) => `${t.kind}:${t.readyState}${t.muted ? "(muted)" : ""}`)
      : [],
    videoWidth: v ? v.videoWidth : 0,
    videoHeight: v ? v.videoHeight : 0,
  };
};
