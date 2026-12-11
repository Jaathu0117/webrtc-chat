import { useEffect, useRef, useState } from 'react';
import type { CallState } from '../hooks/useCall';

interface Props {
  call: CallState;
  /** Same number on both screens = the call is end-to-end encrypted with the right person. */
  safetyNumber: string | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  onAccept: () => void;
  onReject: () => void;
  onHangUp: () => void;
  onToggleMic: () => void;
  onToggleCamera: () => void;
}

function useMediaElement<T extends HTMLMediaElement>(stream: MediaStream | null) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return ref;
}

function Timer({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const total = Math.max(0, Math.floor((now - since) / 1000));
  const mm = String(Math.floor(total / 60)).padStart(2, '0');
  const ss = String(total % 60).padStart(2, '0');
  return <span>{mm}:{ss}</span>;
}

const initials = (name: string) => name.slice(0, 2).toUpperCase();

export function CallOverlay({ call, safetyNumber, localStream, remoteStream, onAccept, onReject, onHangUp, onToggleMic, onToggleCamera }: Props) {
  const remoteVideo = useMediaElement<HTMLVideoElement>(remoteStream);
  const remoteAudio = useMediaElement<HTMLAudioElement>(remoteStream);
  const localVideo = useMediaElement<HTMLVideoElement>(localStream);

  if (call.phase === 'idle') return null;

  const isVideo = call.callType === 'Video';
  const kind = isVideo ? 'video' : 'audio';

  if (call.phase === 'incoming') {
    return (
      <div className="call-toast" role="dialog" aria-label="Incoming call">
        <div className="avatar large ringing">{initials(call.peerName)}</div>
        <div className="call-toast-text">
          <strong>{call.peerName}</strong>
          <span>Incoming {kind} call…</span>
        </div>
        <div className="call-actions">
          <button className="btn round danger" onClick={onReject} title="Decline">✕</button>
          <button className="btn round success" onClick={onAccept} title="Accept">{isVideo ? '🎥' : '📞'}</button>
        </div>
      </div>
    );
  }

  if (call.phase === 'ended') {
    return (
      <div className="call-toast" role="status">
        <div className="avatar large">{initials(call.peerName || '?')}</div>
        <div className="call-toast-text">
          <strong>{call.peerName}</strong>
          <span>{call.endedReason}</span>
        </div>
      </div>
    );
  }

  const status =
    call.phase === 'outgoing'
      ? call.callId ? 'Ringing…' : 'Calling…'
      : call.phase === 'connecting'
        ? 'Connecting…'
        : call.reconnecting
          ? 'Reconnecting…'
          : null;

  const showRemoteVideo = isVideo && call.phase === 'active' && remoteStream;

  return (
    <div className="call-screen" role="dialog" aria-label={`${kind} call`}>
      {showRemoteVideo ? (
        <video ref={remoteVideo} className="remote-video" autoPlay playsInline />
      ) : (
        <div className="call-center">
          <div className={`avatar huge ${call.phase === 'outgoing' ? 'ringing' : ''}`}>{initials(call.peerName)}</div>
          <h2>{call.peerName}</h2>
        </div>
      )}
      {!isVideo && <audio ref={remoteAudio} autoPlay />}

      {isVideo && localStream && (
        <video ref={localVideo} className={`local-video ${call.cameraOff ? 'off' : ''}`} autoPlay playsInline muted />
      )}

      <div className="call-status">
        {status ?? (call.startedAt ? <Timer since={call.startedAt} /> : null)}
      </div>

      <div className="call-e2ee" title={safetyNumber ? `Security code: ${safetyNumber}` : undefined}>
        🔒 End-to-end encrypted
        {safetyNumber && call.phase === 'active' && <code className="safety-number small">{safetyNumber}</code>}
      </div>

      <div className="call-controls">
        {call.phase !== 'outgoing' && (
          <button className={`btn round ${call.micMuted ? 'muted' : ''}`} onClick={onToggleMic} title={call.micMuted ? 'Unmute' : 'Mute'}>
            {call.micMuted ? '🔇' : '🎤'}
          </button>
        )}
        {isVideo && call.phase !== 'outgoing' && (
          <button className={`btn round ${call.cameraOff ? 'muted' : ''}`} onClick={onToggleCamera} title={call.cameraOff ? 'Camera on' : 'Camera off'}>
            {call.cameraOff ? '🚫' : '📷'}
          </button>
        )}
        <button className="btn round danger" onClick={onHangUp} title={call.phase === 'outgoing' ? 'Cancel' : 'Hang up'}>
          ✕
        </button>
      </div>
    </div>
  );
}
