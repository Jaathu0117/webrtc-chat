import { useCallback, useEffect, useRef, useState } from 'react';
import type { HubConnection } from '@microsoft/signalr';
import { api, errorMessage } from '../api';
import { useHubEvent } from '../hub';
import { useE2ee } from '../e2ee';
import { callAad } from '../crypto/e2ee';
import type {
  CallEndReason,
  CallEndedEvent,
  CallIdEvent,
  CallType,
  Guid,
  IceCandidateEvent,
  IceConfig,
  IncomingCallEvent,
  SdpEvent,
} from '../types';

/**
 * 1:1 call state machine on top of the SignalR hub.
 *
 *   idle ─StartCall─▶ outgoing ─CallAccepted─▶ connecting ─pc connected─▶ active
 *   idle ─IncomingCall─▶ incoming ─accept─▶ connecting ─▶ active
 *   any ─hang up / CallEnded / CallRejected / failure─▶ ended (shows a reason) ─▶ idle
 *
 * Both sides build their own RTCPeerConnection. The caller sends the offer once the callee accepts.
 * ICE candidates that arrive before the remote description is set are queued and added afterwards.
 *
 * End-to-end encryption: the offer, answer and ICE candidates are sealed with the key shared by the two
 * people, so the server only relays ciphertext. Media is DTLS-SRTP encrypted peer to peer, and because
 * the DTLS fingerprints travel inside the sealed SDP, the server cannot swap them to listen in.
 */

export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'active' | 'ended';

export interface CallState {
  phase: CallPhase;
  callId: Guid | null;
  peerId: Guid | null;
  peerName: string;
  callType: CallType;
  isCaller: boolean;
  startedAt: number | null;
  endedReason: string | null;
  micMuted: boolean;
  cameraOff: boolean;
  reconnecting: boolean;
}

const IDLE: CallState = {
  phase: 'idle',
  callId: null,
  peerId: null,
  peerName: '',
  callType: 'Audio',
  isCaller: false,
  startedAt: null,
  endedReason: null,
  micMuted: false,
  cameraOff: false,
  reconnecting: false,
};

const FAILURE_TIMEOUT_MS = 12_000;
const SECURITY_FAILURE = 'Security check failed, call ended';
const ENDED_SCREEN_MS = 3_000;

const reasonText: Record<CallEndReason, string> = {
  UserHungUp: 'Call ended',
  CallRejected: 'Call declined',
  CallMissed: 'No answer',
  NetworkError: 'Connection lost',
  Timeout: 'No answer',
  BlockedUser: 'Call not allowed',
  TechnicalError: 'Call failed',
};

function mediaErrorText(e: unknown) {
  const name = e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera/microphone permission denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera or microphone found';
  if (name === 'NotReadableError') return 'Camera or microphone is in use by another app';
  return 'Could not access camera/microphone';
}

export function useCall(hub: HubConnection) {
  const { myId, getPeer, sealFor, openFrom } = useE2ee();
  const [call, setCall] = useState<CallState>(IDLE);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);

  // Refs hold the live objects; event handlers read them without waiting for a re-render.
  const callRef = useRef<CallState>(IDLE);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const iceServers = useRef<RTCIceServer[] | null>(null);
  const failTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const endedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restartTried = useRef(false);

  const update = useCallback((patch: Partial<CallState> | ((c: CallState) => CallState)) => {
    const next = typeof patch === 'function' ? patch(callRef.current) : { ...callRef.current, ...patch };
    callRef.current = next;
    setCall(next);
  }, []);

  /** Reads the phase at call time (TypeScript would otherwise keep a narrowed value across awaits). */
  const phaseNow = (): CallPhase => callRef.current.phase;

  const isCurrent = (callId: Guid) => callRef.current.callId === callId && callRef.current.phase !== 'ended';

  /** Releases camera/mic and the peer connection. Safe to call more than once. */
  const cleanup = useCallback(() => {
    clearTimeout(failTimer.current);
    localRef.current?.getTracks().forEach((t) => t.stop());
    localRef.current = null;
    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.ontrack = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }
    pendingIce.current = [];
    restartTried.current = false;
    setLocalStream(null);
    setRemoteStream(null);
  }, []);

  /** Ends the call locally and shows the reason for a moment. */
  const finish = useCallback(
    (reason: string | null) => {
      cleanup();
      clearTimeout(endedTimer.current);
      if (!reason) {
        update(IDLE);
        return;
      }
      update({ ...IDLE, phase: 'ended', peerName: callRef.current.peerName, callType: callRef.current.callType, endedReason: reason });
      endedTimer.current = setTimeout(() => {
        if (callRef.current.phase === 'ended') update(IDLE);
      }, ENDED_SCREEN_MS);
    },
    [cleanup, update],
  );

  const loadIceServers = useCallback(async () => {
    if (iceServers.current) return iceServers.current;
    try {
      const config = await api<IceConfig>('/api/v1/WebRtc/ice-config');
      iceServers.current = config.iceServers.map((s) => ({
        urls: s.url,
        ...(s.username ? { username: s.username } : {}),
        ...(s.credential ? { credential: s.credential } : {}),
      }));
    } catch {
      iceServers.current = [{ urls: 'stun:stun.l.google.com:19302' }];
    }
    return iceServers.current;
  }, []);

  const getMedia = useCallback(async (type: CallType) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: type === 'Video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    localRef.current = stream;
    setLocalStream(stream);
    return stream;
  }, []);

  const hangUpForFailure = useCallback(() => {
    const id = callRef.current.callId;
    if (id) hub.invoke('EndCall', id).catch(() => undefined);
    finish('Connection lost');
  }, [hub, finish]);

  /** The other person in the current call. */
  const peerOf = () => {
    const peerId = callRef.current.peerId;
    if (!peerId) throw new Error('No call peer.');
    return peerId;
  };

  /** Ends the call because signaling could not be decrypted: wrong key or tampered with on the way. */
  const securityFailure = useCallback(
    (callId: Guid) => {
      hub.invoke('EndCall', callId).catch(() => undefined);
      finish(SECURITY_FAILURE);
    },
    [hub, finish],
  );

  const sendOffer = useCallback(
    async (pc: RTCPeerConnection, callId: Guid, iceRestart = false) => {
      const offer = await pc.createOffer({ iceRestart });
      await pc.setLocalDescription(offer);
      const sealed = await sealFor(peerOf(), offer.sdp ?? '', callAad(callId, 'offer', myId));
      await hub.invoke('SendOffer', callId, sealed);
    },
    [hub, sealFor, myId],
  );

  const flushIce = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingIce.current;
    pendingIce.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        /* a stale candidate is harmless */
      }
    }
  }, []);

  const createPeerConnection = useCallback(
    async (callId: Guid) => {
      const pc = new RTCPeerConnection({ iceServers: await loadIceServers() });
      pcRef.current = pc;

      localRef.current?.getTracks().forEach((track) => pc.addTrack(track, localRef.current!));

      pc.ontrack = (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        setRemoteStream(stream);
      };

      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const { candidate, sdpMid, sdpMLineIndex } = event.candidate;
        // Sealed too: candidates reveal network addresses, and the server only needs to relay them.
        sealFor(peerOf(), JSON.stringify({ candidate, sdpMid, sdpMLineIndex }), callAad(callId, 'ice', myId))
          .then((sealed) => hub.invoke('SendIceCandidate', callId, sealed, null, null))
          .catch(() => undefined);
      };

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        switch (pc.connectionState) {
          case 'connected':
            clearTimeout(failTimer.current);
            restartTried.current = false;
            update((c) => ({ ...c, phase: 'active', startedAt: c.startedAt ?? Date.now(), reconnecting: false }));
            // Either side may report it; the server ignores repeats.
            hub.invoke('MarkConnected', callId).catch(() => undefined);
            break;
          case 'disconnected':
            // Often recovers by itself; give up only if it does not come back.
            update({ reconnecting: true });
            clearTimeout(failTimer.current);
            failTimer.current = setTimeout(hangUpForFailure, FAILURE_TIMEOUT_MS);
            break;
          case 'failed':
            update({ reconnecting: true });
            // The caller tries one ICE restart; the callee just answers the new offer.
            if (callRef.current.isCaller && !restartTried.current) {
              restartTried.current = true;
              sendOffer(pc, callId, true).catch(() => undefined);
            }
            clearTimeout(failTimer.current);
            failTimer.current = setTimeout(hangUpForFailure, FAILURE_TIMEOUT_MS);
            break;
        }
      };

      return pc;
    },
    [hub, loadIceServers, update, sendOffer, hangUpForFailure, sealFor, myId],
  );

  // ─────────────────────────────────────────── actions

  const startCall = useCallback(
    async (peerId: Guid, peerName: string, callType: CallType) => {
      if (callRef.current.phase !== 'idle' && callRef.current.phase !== 'ended') return;
      clearTimeout(endedTimer.current);
      update({ ...IDLE, phase: 'outgoing', peerId, peerName, callType, isCaller: true });

      // Calls are end-to-end encrypted: the other person needs keys.
      try {
        if (!(await getPeer(peerId))) {
          finish(`${peerName} has not set up encryption yet`);
          return;
        }
      } catch (e) {
        finish(errorMessage(e));
        return;
      }

      // Ask for camera/mic first, so we never ring someone we can't talk to.
      try {
        await getMedia(callType);
      } catch (e) {
        finish(mediaErrorText(e));
        return;
      }
      if (phaseNow() !== 'outgoing') {
        cleanup(); // cancelled while the permission prompt was open
        return;
      }

      try {
        const { callSessionId } = await hub.invoke<{ callSessionId: Guid }>('StartCall', peerId, callType);
        if (phaseNow() !== 'outgoing') {
          // Cancelled while the request was in flight.
          hub.invoke('EndCall', callSessionId).catch(() => undefined);
          return;
        }
        update({ callId: callSessionId });
        loadIceServers();
      } catch (e) {
        finish(errorMessage(e));
      }
    },
    [hub, update, getMedia, finish, loadIceServers, cleanup, getPeer],
  );

  const accept = useCallback(async () => {
    const { callId, callType, phase } = callRef.current;
    if (phase !== 'incoming' || !callId) return;
    update({ phase: 'connecting' });

    try {
      await getMedia(callType);
    } catch (e) {
      hub.invoke('RejectCall', callId).catch(() => undefined);
      finish(mediaErrorText(e));
      return;
    }
    if (callRef.current.callId !== callId || phaseNow() !== 'connecting') {
      cleanup(); // the caller hung up while the permission prompt was open
      return;
    }

    try {
      await loadIceServers();
      await hub.invoke('AcceptCall', callId);
      // The caller now sends an offer (handled in WebRtcOffer below).
    } catch (e) {
      finish(errorMessage(e));
    }
  }, [hub, update, getMedia, finish, loadIceServers, cleanup]);

  const reject = useCallback(() => {
    const { callId } = callRef.current;
    if (callId) hub.invoke('RejectCall', callId).catch(() => undefined);
    finish(null);
  }, [hub, finish]);

  /** Hang up an active call or cancel one that is still ringing. */
  const hangUp = useCallback(() => {
    const { callId, phase } = callRef.current;
    if (callId) hub.invoke('EndCall', callId).catch(() => undefined);
    finish(phase === 'outgoing' ? 'Call cancelled' : 'Call ended');
  }, [hub, finish]);

  const toggleMic = useCallback(() => {
    const tracks = localRef.current?.getAudioTracks() ?? [];
    const muted = !callRef.current.micMuted;
    tracks.forEach((t) => (t.enabled = !muted));
    update({ micMuted: muted });
  }, [update]);

  const toggleCamera = useCallback(() => {
    const tracks = localRef.current?.getVideoTracks() ?? [];
    const off = !callRef.current.cameraOff;
    tracks.forEach((t) => (t.enabled = !off));
    update({ cameraOff: off });
  }, [update]);

  // ─────────────────────────────────────────── server events

  useHubEvent<IncomingCallEvent>(hub, 'IncomingCall', (e) => {
    const { phase } = callRef.current;
    if (phase !== 'idle' && phase !== 'ended') {
      // Already busy with another call: decline automatically.
      hub.invoke('RejectCall', e.callSessionId).catch(() => undefined);
      return;
    }
    clearTimeout(endedTimer.current);
    update({ ...IDLE, phase: 'incoming', callId: e.callSessionId, peerId: e.callerId, peerName: e.callerName, callType: e.callType });
  });

  useHubEvent<CallIdEvent>(hub, 'CallAccepted', async (e) => {
    if (!isCurrent(e.callSessionId) || callRef.current.phase !== 'outgoing') return;
    update({ phase: 'connecting' });
    try {
      const pc = await createPeerConnection(e.callSessionId);
      await sendOffer(pc, e.callSessionId);
    } catch (err) {
      hub.invoke('EndCall', e.callSessionId).catch(() => undefined);
      finish(errorMessage(err));
    }
  });

  useHubEvent<SdpEvent>(hub, 'WebRtcOffer', async (e) => {
    if (!isCurrent(e.callSessionId)) return;
    let sdp: string;
    try {
      const peerId = peerOf();
      sdp = await openFrom(peerId, e.sdp, callAad(e.callSessionId, 'offer', peerId));
    } catch {
      if (isCurrent(e.callSessionId)) securityFailure(e.callSessionId);
      return;
    }
    if (!isCurrent(e.callSessionId)) return;
    try {
      const pc = pcRef.current ?? (await createPeerConnection(e.callSessionId));
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await flushIce(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const sealed = await sealFor(peerOf(), answer.sdp ?? '', callAad(e.callSessionId, 'answer', myId));
      await hub.invoke('SendAnswer', e.callSessionId, sealed);
    } catch (err) {
      hub.invoke('EndCall', e.callSessionId).catch(() => undefined);
      finish(errorMessage(err));
    }
  });

  useHubEvent<SdpEvent>(hub, 'WebRtcAnswer', async (e) => {
    if (!isCurrent(e.callSessionId) || !pcRef.current) return;
    let sdp: string;
    try {
      const peerId = peerOf();
      sdp = await openFrom(peerId, e.sdp, callAad(e.callSessionId, 'answer', peerId));
    } catch {
      if (isCurrent(e.callSessionId)) securityFailure(e.callSessionId);
      return;
    }
    const pc = pcRef.current;
    if (!isCurrent(e.callSessionId) || !pc) return;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp });
      await flushIce(pc);
    } catch {
      /* duplicate answer: ignore */
    }
  });

  useHubEvent<IceCandidateEvent>(hub, 'IceCandidate', async (e) => {
    if (!isCurrent(e.callSessionId)) return;
    let candidate: RTCIceCandidateInit;
    try {
      const peerId = peerOf();
      candidate = JSON.parse(await openFrom(peerId, e.candidate, callAad(e.callSessionId, 'ice', peerId))) as RTCIceCandidateInit;
    } catch {
      return; // a candidate that does not open is dropped; the offer/answer check ends a tampered call
    }
    if (!isCurrent(e.callSessionId)) return;
    const pc = pcRef.current;
    if (pc?.remoteDescription) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    } else {
      pendingIce.current.push(candidate); // remote description not set yet
    }
  });

  useHubEvent<CallIdEvent>(hub, 'CallRejected', (e) => {
    if (isCurrent(e.callSessionId)) finish('Call declined');
  });

  useHubEvent<CallEndedEvent>(hub, 'CallEnded', (e) => {
    if (!isCurrent(e.callSessionId)) return;
    const { phase } = callRef.current;
    if (phase === 'incoming') finish(e.reason === 'CallMissed' ? 'Missed call' : null);
    else finish(reasonText[e.reason] ?? 'Call ended');
  });

  useHubEvent<CallIdEvent>(hub, 'CallHandledElsewhere', (e) => {
    // Accepted or declined in another tab.
    if (isCurrent(e.callSessionId) && callRef.current.phase === 'incoming') finish(null);
  });

  // Release camera/mic when the page closes or the component goes away.
  useEffect(() => {
    const onUnload = () => {
      const { callId } = callRef.current;
      if (callId) hub.invoke('EndCall', callId).catch(() => undefined);
      cleanup();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      clearTimeout(endedTimer.current);
      cleanup();
    };
  }, [hub, cleanup]);

  return { call, localStream, remoteStream, startCall, accept, reject, hangUp, toggleMic, toggleCamera };
}
