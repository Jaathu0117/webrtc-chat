import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../api';
import { useHub, useHubEvent } from '../hub';
import type { CallPhase } from '../hooks/useCall';
import { NoPeerKeyError, useE2ee, useSafetyNumber, type PeerKey } from '../e2ee';
import { isEnvelope, messageAad } from '../crypto/e2ee';
import {
  displayName,
  type CallRecord,
  type CallType,
  type ChatMessage,
  type Guid,
  type MessagePage,
  type MessagesDelivered,
  type MessagesRead,
  type Me,
  type UiMessage,
  type UserItem,
  type UserTypingEvent,
} from '../types';

const MAX_LENGTH = 4000;
const TYPING_SEND_EVERY_MS = 3000;
const TYPING_SHOW_MS = 4000;
const GROUP_GAP_MS = 5 * 60_000;
const COMPOSER_MAX_PX = 5 * 21 + 18; // about five lines

interface Props {
  me: Me;
  peer: UserItem;
  callBusy: boolean;
  /** The app's current call phase: when a call finishes, its record is loaded into the chat. */
  callPhase: CallPhase;
  onCall: (type: CallType) => void;
  /** Small screens: go back to the chat list. */
  onBack?: () => void;
}

const byTime = (a: UiMessage, b: UiMessage) => Date.parse(a.sentAt) - Date.parse(b.sentAt);

/** Adds a message, or updates the one with the same id / client id (optimistic copy, echo from another tab, retry). */
function upsert(list: UiMessage[], incoming: UiMessage): UiMessage[] {
  const i = list.findIndex(
    (m) => m.id === incoming.id || (m.senderId === incoming.senderId && m.clientMessageId === incoming.clientMessageId),
  );
  if (i < 0) return [...list, incoming].sort(byTime);
  const copy = [...list];
  const old = copy[i];
  copy[i] = {
    ...old,
    ...incoming,
    // Receipts only ever move forward.
    deliveredAt: old.deliveredAt ?? incoming.deliveredAt,
    readAt: old.readAt ?? incoming.readAt,
    // Keep text we already have (e.g. the plaintext of our own optimistic copy).
    text: incoming.secure === 'failed' && old.secure !== 'failed' ? old.text : incoming.text,
    secure: incoming.secure === 'failed' && old.secure !== 'failed' ? old.secure : incoming.secure,
  };
  return copy.sort(byTime);
}

const isPageActive = () => document.visibilityState === 'visible' && document.hasFocus();

const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function lastSeenLabel(iso: string | null) {
  if (!iso) return 'offline';
  const d = new Date(iso);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = timeLabel(iso);
  if (d.toDateString() === now.toDateString()) return `last seen today at ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `last seen yesterday at ${time}`;
  return `last seen ${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${time}`;
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "Today", "Yesterday", a weekday within the last week, otherwise a date. */
function dayLabel(iso: string) {
  const d = new Date(iso);
  const days = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
}

const sameDay = (a: string, b: string) => startOfDay(new Date(a)) === startOfDay(new Date(b));

/** Paper-plane send icon, drawn inline (no image assets). */
function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path fill="currentColor" d="M3.4 20.4 21.85 12.5a.55.55 0 0 0 0-1L3.4 3.6a.5.5 0 0 0-.7.6L5 11l9 1-9 1-2.3 6.8a.5.5 0 0 0 .7.6Z" />
    </svg>
  );
}

const ACTIVE_CALL: CallRecord['status'][] = ['Ringing', 'Accepted', 'Connected'];

function durationLabel(seconds: number) {
  if (seconds < 60) return `${seconds} sec`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h} hr ${m} min`;
  return s > 0 ? `${m} min ${s} sec` : `${m} min`;
}

/** How a finished call reads in the chat, from my point of view. */
function describeCall(c: CallRecord, myId: Guid) {
  const kind = c.callType === 'Video' ? 'video call' : 'voice call';
  const Kind = c.callType === 'Video' ? 'Video call' : 'Voice call';
  const outgoing = c.callerId === myId;
  const talked = c.startedAtUtc !== null;

  if (talked) return { title: Kind, detail: durationLabel(c.durationSeconds ?? 0), missed: false, outgoing };
  if (outgoing) {
    const detail =
      c.status === 'Rejected' ? 'Declined' : c.endReason === 'UserHungUp' ? 'Cancelled' : c.status === 'Failed' || c.endReason === 'NetworkError' ? 'Call failed' : 'No answer';
    return { title: Kind, detail, missed: false, outgoing };
  }
  if (c.status === 'Rejected' && c.endReason === 'CallRejected') return { title: `Declined ${kind}`, detail: 'Tap to call back', missed: false, outgoing };
  return { title: `Missed ${kind}`, detail: 'Tap to call back', missed: true, outgoing };
}

/** One row of the chat: a message or a call record, in time order. */
type TimelineItem =
  | { kind: 'message'; key: string; at: string; senderId: Guid; message: UiMessage }
  | { kind: 'call'; key: string; at: string; senderId: Guid; call: CallRecord };

const oldestSentAt = (list: { sentAt: string }[]) =>
  list.length === 0 ? null : list.reduce((a, b) => (Date.parse(b.sentAt) < Date.parse(a.sentAt) ? b : a)).sentAt;

function mergeCalls(current: CallRecord[], incoming: CallRecord[]) {
  const byId = new Map(current.map((c) => [c.id, c]));
  incoming.forEach((c) => byId.set(c.id, c));
  return [...byId.values()];
}

type PeerKeyState = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; message: string } | { kind: 'ready'; peer: PeerKey };

export function ChatPane({ me, peer, callBusy, callPhase, onCall, onBack }: Props) {
  const { hub, status, resyncKey } = useHub();
  const { getPeer, keyVersion, acceptKeyChange, sealFor, openFrom } = useE2ee();
  const safety = useSafetyNumber(peer.id);

  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [peerKey, setPeerKey] = useState<PeerKeyState>({ kind: 'loading' });
  const [peerTyping, setPeerTyping] = useState(false);
  const [showVerify, setShowVerify] = useState(false);
  const [calls, setCalls] = useState<CallRecord[]>([]);
  /** Calls are loaded for the same time range as the loaded messages: from here (null = from the start). */
  const callsSince = useRef<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottom = useRef(true);
  const keepOffset = useRef<number | null>(null);
  const lastTypingSent = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // The peer's public key (and our shared conversation key). Re-checked when anyone's key changes.
  useEffect(() => {
    let cancelled = false;
    setPeerKey({ kind: 'loading' });
    getPeer(peer.id)
      .then((p) => !cancelled && setPeerKey(p ? { kind: 'ready', peer: p } : { kind: 'missing' }))
      .catch((e) => !cancelled && setPeerKey({ kind: 'error', message: errorMessage(e) }));
    return () => {
      cancelled = true;
    };
  }, [peer.id, getPeer, keyVersion]);

  /** Server message -> UI message with its decrypted text. Never throws. */
  const decrypt = useCallback(
    async (m: ChatMessage): Promise<UiMessage> => {
      if (!isEnvelope(m.content)) return { ...m, status: 'sent', text: m.content, secure: 'legacy' };
      try {
        const text = await openFrom(peer.id, m.content, messageAad(m.senderId, m.receiverId, m.clientMessageId));
        return { ...m, status: 'sent', text, secure: 'e2ee' };
      } catch {
        return { ...m, status: 'sent', text: '', secure: 'failed' };
      }
    },
    [openFrom, peer.id],
  );

  const markRead = useCallback(() => {
    if (status === 'connected' && isPageActive()) hub.invoke('MarkRead', peer.id).catch(() => undefined);
  }, [hub, peer.id, status]);

  const fetchCalls = useCallback(
    (since: string | null, until: string | null) => {
      const qs = new URLSearchParams({ take: '200' });
      if (since) qs.set('since', since);
      if (until) qs.set('until', until);
      return api<CallRecord[]>(`/api/v1/Calls/with/${peer.id}?${qs}`);
    },
    [peer.id],
  );

  /** Reloads call records from the oldest loaded point up to now (after a call ends). */
  const refreshCalls = useCallback(() => {
    fetchCalls(callsSince.current, null)
      .then((list) => setCalls((current) => mergeCalls(current, list)))
      .catch(() => undefined);
  }, [fetchCalls]);

  // Load the newest page whenever the chat opens, the connection comes back, or keys change.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<MessagePage>(`/api/v1/Messages/${peer.id}?take=30`)
      .then(async (page) => {
        const loaded = await Promise.all(page.items.map(decrypt));
        if (cancelled) return;
        setMessages((current) => {
          // Keep unsent/failed local messages across a reload.
          const pendingLocal = current.filter((m) => m.status !== 'sent' && m.receiverId === peer.id);
          return pendingLocal.reduce(upsert, loaded.sort(byTime));
        });
        setCursor(page.nextCursor);
        stickToBottom.current = true;

        // Calls in the same range as these messages (all of them when this is the whole conversation).
        const since = page.nextCursor ? oldestSentAt(loaded) : null;
        callsSince.current = since;
        const list = await fetchCalls(since, null).catch(() => [] as CallRecord[]);
        if (!cancelled) setCalls(list);
      })
      .catch((e) => !cancelled && setError(errorMessage(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [peer.id, resyncKey, decrypt, keyVersion, fetchCalls]);

  // Opening the chat (or coming back to the window) marks the peer's messages as read.
  useEffect(() => {
    if (!loading) markRead();
  }, [loading, markRead]);

  useEffect(() => {
    window.addEventListener('focus', markRead);
    document.addEventListener('visibilitychange', markRead);
    return () => {
      window.removeEventListener('focus', markRead);
      document.removeEventListener('visibilitychange', markRead);
    };
  }, [markRead]);

  useEffect(() => () => clearTimeout(typingTimer.current), []);

  const loadOlder = useCallback(async () => {
    if (!cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api<MessagePage>(`/api/v1/Messages/${peer.id}?take=30&cursor=${encodeURIComponent(cursor)}`);
      const older = await Promise.all(page.items.map(decrypt));
      const since = page.nextCursor ? oldestSentAt(older) : null;
      const olderCalls = await fetchCalls(since, callsSince.current).catch(() => [] as CallRecord[]);
      callsSince.current = since;
      keepOffset.current = listRef.current ? listRef.current.scrollHeight - listRef.current.scrollTop : null;
      setMessages((current) => older.reduce(upsert, current));
      setCalls((current) => mergeCalls(current, olderCalls));
      setCursor(page.nextCursor);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingOlder(false);
    }
  }, [cursor, loadingOlder, peer.id, decrypt, fetchCalls]);

  // A call finished (here, in another tab, or on the other side): show its record.
  useEffect(() => {
    if (callPhase !== 'ended' && callPhase !== 'idle') return;
    const t = setTimeout(refreshCalls, 800); // give the server a moment to store the final state
    return () => clearTimeout(t);
  }, [callPhase, refreshCalls]);

  useHubEvent(hub, 'CallEnded', () => setTimeout(refreshCalls, 500));
  useHubEvent(hub, 'CallRejected', () => setTimeout(refreshCalls, 500));

  /** Messages and finished calls together, oldest first. */
  const timeline = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [
      ...messages.map((m): TimelineItem => ({ kind: 'message', key: `m:${m.clientMessageId}`, at: m.sentAt, senderId: m.senderId, message: m })),
      ...calls
        .filter((c) => !ACTIVE_CALL.includes(c.status))
        .map((c): TimelineItem => ({ kind: 'call', key: `c:${c.id}`, at: c.createdAtUtc, senderId: c.callerId, call: c })),
    ];
    return items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }, [messages, calls]);

  // Keep the scroll position sensible: stay at the bottom for new messages, stay put when older ones load.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (keepOffset.current !== null) {
      el.scrollTop = el.scrollHeight - keepOffset.current;
      keepOffset.current = null;
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [timeline, peerTyping]);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 60) loadOlder();
  };

  // ─────────────────────────────────────────── live events

  useHubEvent<ChatMessage>(hub, 'ReceiveMessage', async (m) => {
    const inThisChat =
      (m.senderId === peer.id && m.receiverId === me.id) || (m.senderId === me.id && m.receiverId === peer.id);
    if (!inThisChat) return;
    if (m.senderId === peer.id) {
      setPeerTyping(false);
      clearTimeout(typingTimer.current);
    }
    const ui = await decrypt(m);
    setMessages((current) => upsert(current, ui));
    if (m.senderId === peer.id) markRead();
  });

  useHubEvent<MessagesDelivered>(hub, 'MessagesDelivered', (d) => {
    // Grey double tick: my messages reached one of the peer's devices.
    if (d.receiverId !== peer.id || d.senderId !== me.id) return;
    const until = Date.parse(d.deliveredAt) + 1000;
    setMessages((current) =>
      current.map((m) => (m.senderId === me.id && !m.deliveredAt && Date.parse(m.sentAt) <= until ? { ...m, deliveredAt: d.deliveredAt } : m)),
    );
  });

  useHubEvent<MessagesRead>(hub, 'MessagesRead', (r) => {
    // Blue double tick: the peer has read what I sent.
    if (r.readerId !== peer.id || r.peerId !== me.id) return;
    const until = Date.parse(r.readAt) + 1000;
    setMessages((current) =>
      current.map((m) =>
        m.senderId === me.id && !m.readAt && Date.parse(m.sentAt) <= until
          ? { ...m, readAt: r.readAt, deliveredAt: m.deliveredAt ?? r.readAt }
          : m,
      ),
    );
  });

  useHubEvent<UserTypingEvent>(hub, 'UserTyping', (t) => {
    if (t.userId !== peer.id) return;
    setPeerTyping(true);
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setPeerTyping(false), TYPING_SHOW_MS);
  });

  // ─────────────────────────────────────────── sending

  const deliver = useCallback(
    async (message: UiMessage) => {
      try {
        // Encrypted in the browser: the server only ever sees the envelope.
        const envelope = await sealFor(peer.id, message.text, messageAad(me.id, peer.id, message.clientMessageId));
        const saved = await hub.invoke<ChatMessage>('SendMessage', peer.id, envelope, message.clientMessageId);
        setMessages((current) => upsert(current, { ...saved, status: 'sent', text: message.text, secure: 'e2ee' }));
      } catch (e) {
        setMessages((current) => upsert(current, { ...message, status: 'failed' }));
        setError(e instanceof NoPeerKeyError ? e.message : errorMessage(e));
      }
    },
    [hub, me.id, peer.id, sealFor],
  );

  const send = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || text.length > MAX_LENGTH) return;

    const clientMessageId = crypto.randomUUID();
    const optimistic: UiMessage = {
      id: clientMessageId,
      clientMessageId,
      senderId: me.id,
      receiverId: peer.id,
      content: '',
      text,
      secure: 'e2ee',
      sentAt: new Date().toISOString(),
      deliveredAt: null,
      readAt: null,
      status: 'sending',
    };
    stickToBottom.current = true;
    lastTypingSent.current = 0;
    setMessages((current) => upsert(current, optimistic));
    setDraft('');
    setError(null);
    deliver(optimistic);
  };

  const retry = (m: UiMessage) => {
    setMessages((current) => upsert(current, { ...m, status: 'sending' }));
    deliver(m); // same clientMessageId, so the server never stores it twice
  };

  // The input grows with its text, up to about five lines, then scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_PX)}px`;
  }, [draft]);

  const onDraftChange = (value: string) => {
    setDraft(value);
    const now = Date.now();
    if (value.trim() && status === 'connected' && now - lastTypingSent.current > TYPING_SEND_EVERY_MS) {
      lastTypingSent.current = now;
      hub.invoke('Typing', peer.id).catch(() => undefined);
    }
  };

  // ─────────────────────────────────────────── view

  const tooLong = draft.length > MAX_LENGTH;
  const keyReady = peerKey.kind === 'ready';
  const canCall = peer.isOnline && !callBusy && status === 'connected' && keyReady;
  const callHint = !keyReady
    ? `${displayName(peer)} has not set up encryption yet`
    : !peer.isOnline
      ? `${displayName(peer)} is offline`
      : callBusy
        ? 'You are in a call'
        : undefined;

  const presence = peerTyping ? 'typing…' : peer.isOnline ? 'online' : lastSeenLabel(peer.lastSeenAt);
  const keyChanged = peerKey.kind === 'ready' && peerKey.peer.changedFrom !== null;

  return (
    <section className="chat">
      <header className="chat-header">
        {onBack && (
          <button className="icon-btn back-btn" onClick={onBack} title="Back" aria-label="Back to chats">←</button>
        )}
        <div className="avatar">{displayName(peer).slice(0, 2).toUpperCase()}</div>
        <div className="chat-title">
          <strong>{displayName(peer)}</strong>
          <span className={peerTyping ? 'typing-text' : peer.isOnline ? 'online-text' : 'muted-text'}>{presence}</span>
        </div>
        <div className="chat-header-actions">
          <button className="icon-btn" disabled={!canCall} title={callHint ?? 'Video call'} aria-label="Video call" onClick={() => onCall('Video')}>🎥</button>
          <button className="icon-btn" disabled={!canCall} title={callHint ?? 'Voice call'} aria-label="Voice call" onClick={() => onCall('Audio')}>📞</button>
          <button className="icon-btn" title="Verify encryption" aria-label="Verify encryption" disabled={!keyReady} onClick={() => setShowVerify((v) => !v)}>🔒</button>
        </div>
      </header>

      {showVerify && keyReady && (
        <div className="verify-panel">
          <strong>Verify security code</strong>
          <p className="muted-text small">
            Compare this number with {displayName(peer)} (in person or on a call). If it matches on both screens, your messages
            and calls are end-to-end encrypted and nobody, including the server, has swapped your keys.
          </p>
          <code className="safety-number">{safety ?? '…'}</code>
          <button className="btn small" onClick={() => setShowVerify(false)}>Close</button>
        </div>
      )}

      {keyChanged && (
        <div className="key-changed-bar">
          ⚠️ {displayName(peer)}'s security code changed. Verify it before sending anything sensitive.
          <button className="btn small" onClick={() => acceptKeyChange(peer.id)}>OK</button>
        </div>
      )}

      <div className="messages wallpaper" ref={listRef} onScroll={onScroll}>
        <div className="messages-inner">
        {loadingOlder && <div className="hint">Loading older messages…</div>}
        {!cursor && !loading && (
          <button className="e2ee-notice" onClick={() => keyReady && setShowVerify(true)}>
            🔒 Messages and calls are end-to-end encrypted. No one outside of this chat, not even the server, can read or listen to
            them.{keyReady && ' Click to verify.'}
          </button>
        )}
        {loading && timeline.length === 0 && <div className="hint">Loading…</div>}
        {!loading && timeline.length === 0 && <div className="hint">No messages yet. Say hi 👋</div>}

        {timeline.map((item, i) => {
          const mine = item.senderId === me.id;
          const prev = timeline[i - 1];
          const newDay = !prev || !sameDay(prev.at, item.at);
          // A new group (bubble with a tail) when the sender changes, after a pause, on a new day, or around a call.
          const first =
            newDay ||
            prev.senderId !== item.senderId ||
            prev.kind !== item.kind ||
            item.kind === 'call' ||
            Date.parse(item.at) - Date.parse(prev.at) > GROUP_GAP_MS;
          const datePill = newDay && (
            <div className="date-pill-row">
              <span className="date-pill">{dayLabel(item.at)}</span>
            </div>
          );

          if (item.kind === 'call') {
            const c = item.call;
            const d = describeCall(c, me.id);
            const callBack = () => canCall && onCall(c.callType);
            return (
              <div key={item.key} className="message-block">
                {datePill}
                <div className={`bubble-row ${mine ? 'mine' : ''} first`}>
                  <button
                    type="button"
                    className={`bubble call-bubble ${mine ? 'mine' : ''} tail`}
                    onClick={callBack}
                    disabled={!canCall}
                    title={canCall ? `Call ${displayName(peer)} back` : callHint}
                  >
                    <span className={`call-icon ${d.missed ? 'missed' : ''}`} aria-hidden="true">
                      {c.callType === 'Video' ? '🎥' : '📞'}
                      <span className="call-dir">{d.outgoing ? '↗' : '↙'}</span>
                    </span>
                    <span className="call-text">
                      <span className="call-title">{d.title}</span>
                      <span className={`call-detail ${d.missed ? 'missed' : ''}`}>{d.detail}</span>
                    </span>
                    <span className="call-time">{timeLabel(c.createdAtUtc)}</span>
                  </button>
                </div>
              </div>
            );
          }

          const m = item.message;
          const meta = (
            <>
              {m.secure === 'legacy' && <span className="legacy-tag" title="Sent before end-to-end encryption was turned on">not encrypted · </span>}
              {timeLabel(m.sentAt)}
              {mine && m.status === 'sending' && <span className="ticks" title="Sending"> 🕓</span>}
              {mine && m.status === 'sent' && (
                <span
                  title={m.readAt ? 'Read' : m.deliveredAt ? 'Delivered' : 'Sent'}
                  className={`ticks ${m.readAt ? 'read' : m.deliveredAt ? 'delivered' : ''}`}
                >
                  {' '}
                  {m.readAt || m.deliveredAt ? '✓✓' : '✓'}
                </span>
              )}
              {mine && m.status === 'failed' && (
                <button className="link danger-text" onClick={() => retry(m)}> · Not sent, retry</button>
              )}
            </>
          );
          // The same meta, invisible, at the end of the text: it reserves room so the real one
          // (pinned bottom-right) never covers the text, and short messages keep it on the same line.
          const spacer = (
            <span className="meta-spacer" aria-hidden="true">
              {meta}
            </span>
          );
          return (
            <div key={item.key} className="message-block">
              {datePill}
            <div className={`bubble-row ${mine ? 'mine' : ''} ${first ? 'first' : ''}`}>
              <div className={`bubble ${mine ? 'mine' : ''} ${first ? 'tail' : ''} ${m.status === 'failed' ? 'failed' : ''}`}>
                {m.secure === 'failed' ? (
                  <div className="bubble-text muted-text">
                    🔒 This message can't be decrypted.
                    {spacer}
                  </div>
                ) : (
                  <div className="bubble-text">
                    {m.text}
                    {spacer}
                  </div>
                )}
                <div className="bubble-meta">{meta}</div>
              </div>
            </div>
            </div>
          );
        })}

        {peerTyping && (
          <div className="bubble-row first">
            <div className="bubble tail typing-bubble" aria-label={`${displayName(peer)} is typing`}>
              <span />
              <span />
              <span />
            </div>
          </div>
        )}
        </div>
      </div>

      {error && (
        <div className="error-bar" onClick={() => setError(null)}>
          {error}
        </div>
      )}

      {peerKey.kind === 'missing' && (
        <div className="hint composer-hint">🔒 {displayName(peer)} needs to sign in once to turn on encryption. You can message them after that.</div>
      )}
      {peerKey.kind === 'error' && <div className="hint composer-hint danger-text">Could not load encryption keys: {peerKey.message}</div>}

      <form className="composer" onSubmit={send}>
        <textarea
          ref={inputRef}
          value={draft}
          placeholder={status !== 'connected' ? 'Reconnecting…' : keyReady ? 'Type a message' : 'Waiting for encryption keys…'}
          rows={1}
          disabled={!keyReady}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(e);
            }
          }}
        />
        {tooLong && <span className="danger-text counter">{draft.length}/{MAX_LENGTH}</span>}
        <button
          className="send-btn"
          title="Send"
          aria-label="Send"
          disabled={!draft.trim() || tooLong || status !== 'connected' || !keyReady}
        >
          <SendIcon />
        </button>
      </form>
    </section>
  );
}
