import { defineStore } from "pinia";
import { ref, computed } from "vue";
import {
  CallSessionManager,
  CallState,
  DEFAULT_CALL_STUN_SERVERS,
  probeIceConnectivity,
  type CallType,
  type CallSignal,
  type CallEndReason,
  type CallStatsSnapshot,
  type IceProbeResult,
} from "@campusmesh/messaging";
import {
  initCallAudioUnlock,
  startIncomingRingtone,
  startOutgoingRingtone,
  stopAllRingtones,
  startTitleFlash,
} from "../services/ringtone";
import { nativeService } from "../services/native";

const CUSTOM_ICE_STORAGE_KEY = "cm-custom-ice-servers";

function loadInitialIceServers(): RTCIceServer[] {
  // 1. User-configured runtime TURN/STUN servers in Settings
  if (typeof localStorage !== "undefined") {
    try {
      const saved = localStorage.getItem(CUSTOM_ICE_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as RTCIceServer[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // Ignore invalid localStorage override
    }
  }
  // 2. Build-time/env configurable list (no hard-coded credentials)
  const envVal = import.meta.env?.VITE_ICE_SERVERS as string | undefined;
  if (envVal) {
    try {
      const parsed = JSON.parse(envVal) as RTCIceServer[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // Ignore invalid env JSON
    }
  }
  // 3. Zero-cost public STUN defaults
  return DEFAULT_CALL_STUN_SERVERS;
}

export const useCallStore = defineStore("call", () => {
  initCallAudioUnlock();

  const callState = ref<CallState>(CallState.IDLE);
  const lastEndReason = ref<CallEndReason | null>(null);
  const callType = ref<CallType>("AUDIO");
  const peerFingerprint = ref<string | null>(null);
  const peerName = ref<string>("Peer");
  const durationSeconds = ref(0);
  const isAudioMuted = ref(false);
  const isVideoMuted = ref(false);
  const remoteAudioMuted = ref(false);
  const remoteVideoMuted = ref(false);
  const isRemoteRinging = ref(false);
  const mediaError = ref<string | null>(null);
  const connectionStatus = ref<string>("connecting");
  const callStats = ref<CallStatsSnapshot | null>(null);
  const iceServers = ref<RTCIceServer[]>(loadInitialIceServers());

  const localStream = ref<MediaStream | null>(null);
  const remoteStream = ref<MediaStream | null>(null);

  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let statsInterval: ReturnType<typeof setInterval> | null = null;
  let signalDispatcher: ((signal: CallSignal) => void) | null = null;

  const sessionManager = new CallSessionManager({
    localFingerprint: "",
    iceServers: iceServers.value,
    sendSignal: (signal) => {
      signalDispatcher?.(signal);
    },
    onLocalStream: (stream) => {
      localStream.value = stream;
    },
    onRemoteStream: (stream) => {
      // Only assign when the stable stream ref actually changes
      if (remoteStream.value !== stream) {
        remoteStream.value = stream;
      }
    },
    onMediaError: (err) => {
      mediaError.value = err;
    },
    onConnectionStateChange: (status) => {
      connectionStatus.value = status;
    },
    onRemoteRinging: () => {
      isRemoteRinging.value = true;
    },
    onRemoteMuteChange: (mute) => {
      if (mute.audioMuted !== undefined) {
        remoteAudioMuted.value = mute.audioMuted;
      }
      if (mute.videoMuted !== undefined) {
        remoteVideoMuted.value = mute.videoMuted;
      }
    },
    onStateChanged: (st, reason) => {
      callState.value = st;
      if (reason) lastEndReason.value = reason;
      if (st === CallState.INCOMING_RINGING) {
        startIncomingRingtone();
        startTitleFlash(
          `Incoming ${callType.value === "VIDEO" ? "Video" : "Voice"} Call — ${peerName.value}`,
        );
      } else if (st === CallState.OUTGOING_RINGING) {
        startOutgoingRingtone();
      } else if (st === CallState.CONNECTING) {
        stopAllRingtones();
        void nativeService.dismissIncomingCallNotification();
      } else if (st === CallState.CONNECTED) {
        stopAllRingtones();
        void nativeService.dismissIncomingCallNotification();
        startTimer();
        startStatsPolling();
      } else if (st === CallState.RECONNECTING) {
        connectionStatus.value = "reconnecting";
      } else if (
        st === CallState.ENDED ||
        st === CallState.REJECTED ||
        st === CallState.BUSY ||
        st === CallState.IDLE
      ) {
        stopAllRingtones();
        void nativeService.dismissIncomingCallNotification();
        stopTimer();
        stopStatsPolling();
        localStream.value = null;
        remoteStream.value = null;
        remoteAudioMuted.value = false;
        remoteVideoMuted.value = false;
        isRemoteRinging.value = false;
        callStats.value = null;
        mediaError.value = null;
        connectionStatus.value = "connecting";
      }
    },
  });

  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      void sessionManager.triggerNetworkRecovery();
    });
  }

  function setLocalFingerprint(fp: string) {
    sessionManager.setLocalFingerprint(fp);
  }

  function setLocalDisplayName(name: string) {
    sessionManager.setLocalDisplayName(name);
  }

  function setSignalDispatcher(fn: (signal: CallSignal) => void) {
    signalDispatcher = fn;
  }

  function setIceServers(servers: RTCIceServer[]) {
    const next = servers.length > 0 ? servers : DEFAULT_CALL_STUN_SERVERS;
    iceServers.value = next;
    sessionManager.setIceServers(next);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CUSTOM_ICE_STORAGE_KEY, JSON.stringify(next));
    }
  }

  async function testIceConnectivity(
    relayOnly = false,
  ): Promise<IceProbeResult> {
    return probeIceConnectivity(iceServers.value, relayOnly);
  }

  function startTimer() {
    if (timerInterval) return;
    durationSeconds.value = 0;
    timerInterval = setInterval(() => {
      durationSeconds.value++;
    }, 1000);
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startStatsPolling() {
    stopStatsPolling();
    statsInterval = setInterval(() => {
      void sessionManager.getStatsSnapshot().then((snap) => {
        if (snap) {
          callStats.value = snap;
          void sessionManager.adaptBitrateForNetwork(
            snap.packetLossPct,
            snap.rttMs,
          );
        }
      });
    }, 2500);
  }

  function stopStatsPolling() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  async function startCall(
    recipientFingerprint: string,
    name: string,
    type: CallType = "AUDIO",
  ): Promise<string> {
    if (!sessionManager.getLocalFingerprint()) {
      throw new Error("Cannot place call before identity is unlocked.");
    }
    void nativeService.requestNotificationPermission();
    peerFingerprint.value = recipientFingerprint;
    peerName.value = name;
    callType.value = type;
    isAudioMuted.value = false;
    isVideoMuted.value = false;
    remoteAudioMuted.value = false;
    remoteVideoMuted.value = false;
    isRemoteRinging.value = false;
    lastEndReason.value = null;
    mediaError.value = null;
    connectionStatus.value = "connecting";

    return sessionManager.initiateCall(recipientFingerprint, type);
  }

  async function acceptCall(): Promise<void> {
    void nativeService.requestNotificationPermission();
    const callId = sessionManager.getActiveCallId();
    if (callId) {
      mediaError.value = null;
      connectionStatus.value = "connecting";
      await sessionManager.acceptCall(callId);
    }
  }

  function rejectCall(): void {
    const callId = sessionManager.getActiveCallId();
    if (callId) {
      sessionManager.rejectCall(callId);
    }
    stopAllRingtones();
    void nativeService.dismissIncomingCallNotification();
    callState.value = CallState.IDLE;
    peerFingerprint.value = null;
    localStream.value = null;
    remoteStream.value = null;
    mediaError.value = null;
    stopTimer();
    stopStatsPolling();
  }

  function endCall(): void {
    sessionManager.endCall("local_hangup");
    stopAllRingtones();
    void nativeService.dismissIncomingCallNotification();
    callState.value = CallState.IDLE;
    peerFingerprint.value = null;
    localStream.value = null;
    remoteStream.value = null;
    mediaError.value = null;
    stopTimer();
    stopStatsPolling();
  }

  function toggleAudio(): boolean {
    const active = sessionManager.toggleAudio();
    isAudioMuted.value = !active;
    return active;
  }

  function toggleVideo(): boolean {
    const active = sessionManager.toggleVideo();
    isVideoMuted.value = !active;
    return active;
  }

  async function upgradeToVideo(): Promise<boolean> {
    const ok = await sessionManager.upgradeToVideo();
    if (ok) callType.value = "VIDEO";
    return ok;
  }

  async function switchCamera(deviceId?: string): Promise<boolean> {
    return sessionManager.switchCamera(deviceId);
  }

  async function shareScreen(): Promise<boolean> {
    const ok = await sessionManager.shareScreen();
    if (ok) callType.value = "VIDEO";
    return ok;
  }

  async function receiveSignal(
    signal: CallSignal,
    callerName = "Peer",
  ): Promise<void> {
    if (signal.type === "call_offer") {
      peerName.value = signal.callerDisplayName || callerName;
      peerFingerprint.value = signal.callerFingerprint;
      callType.value = signal.callType;
    }
    await sessionManager.handleIncomingSignal(signal);
  }

  const formattedDuration = computed(() => {
    const mins = Math.floor(durationSeconds.value / 60)
      .toString()
      .padStart(2, "0");
    const secs = (durationSeconds.value % 60).toString().padStart(2, "0");
    return `${mins}:${secs}`;
  });

  const isCallActive = computed(() => {
    return (
      callState.value === CallState.OUTGOING_RINGING ||
      callState.value === CallState.CONNECTING ||
      callState.value === CallState.CONNECTED ||
      callState.value === CallState.RECONNECTING
    );
  });

  return {
    callState,
    lastEndReason,
    callType,
    peerFingerprint,
    peerName,
    durationSeconds,
    formattedDuration,
    isAudioMuted,
    isVideoMuted,
    remoteAudioMuted,
    remoteVideoMuted,
    isRemoteRinging,
    mediaError,
    connectionStatus,
    callStats,
    iceServers,
    localStream,
    remoteStream,
    isCallActive,
    setLocalFingerprint,
    setLocalDisplayName,
    setSignalDispatcher,
    setIceServers,
    testIceConnectivity,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleAudio,
    toggleVideo,
    upgradeToVideo,
    switchCamera,
    shareScreen,
    receiveSignal,
  };
});
