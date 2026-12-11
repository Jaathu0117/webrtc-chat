import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth';
import { useHub, useHubEvent } from '../hub';
import { useE2ee, useSafetyNumber } from '../e2ee';
import { isEnvelope, messageAad } from '../crypto/e2ee';
import { useCall } from '../hooks/useCall';
import { ChatPane } from '../components/ChatPane';
import { CallOverlay } from '../components/CallOverlay';
import { ThemePicker } from '../components/ThemePicker';
import {
  displayName,
  type ChatMessage,
  type ConversationSummary,
  type Guid,
  type Me,
  type MessagesRead,
  type UserItem,
  type UserOfflineEvent,
} from '../types';

const isPageActive = () => document.visibilityState === 'visible' && document.hasFocus();

function shortTime(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export function Home({ me }: { me: Me }) {
  const { logout } = useAuth();
  const { hub, status, resyncKey } = useHub();
  const callApi = useCall(hub);
  const { call } = callApi;
  const { openFrom, keyVersion } = useE2ee();
  const callSafetyNumber = useSafetyNumber(call.phase !== 'idle' ? call.peerId : null);

  const [userMap, setUserMap] = useState<Record<Guid, UserItem>>({});
  const [listIds, setListIds] = useState<Guid[]>([]);
  const [summaries, setSummaries] = useState<Record<Guid, ConversationSummary>>({});
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<Guid | null>(null);
  const [usersVersion, setUsersVersion] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);

  // Debounce the search box.
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  // Users (with online status): on start, on search and after every reconnect.
  useEffect(() => {
    let cancelled = false;
    const qs = query ? `?search=${encodeURIComponent(query)}&take=100` : '?take=100';
    api<UserItem[]>(`/api/v1/User${qs}`)
      .then((users) => {
        if (cancelled) return;
        setUserMap((prev) => {
          const next = { ...prev };
          users.forEach((u) => (next[u.id] = u));
          return next;
        });
        setListIds(users.map((u) => u.id));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [query, resyncKey, usersVersion]);

  // Conversation summaries (last message + unread count).
  useEffect(() => {
    let cancelled = false;
    api<ConversationSummary[]>('/api/v1/Messages/conversations')
      .then((list) => !cancelled && setSummaries(Object.fromEntries(list.map((s) => [s.peerId, s]))))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [resyncKey]);

  // Sidebar previews: the last message of each conversation, decrypted here in the browser.
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const previewCache = useRef(new Map<string, string>());
  useEffect(() => {
    previewCache.current.clear(); // keys changed: try again
  }, [keyVersion]);
  useEffect(() => {
    let cancelled = false;
    const missing = Object.values(summaries).filter((s) => !previewCache.current.has(s.lastContent));
    if (missing.length === 0) return;
    Promise.all(
      missing.map(async (s) => {
        let text: string;
        if (!isEnvelope(s.lastContent)) text = s.lastContent;
        else {
          const receiverId = s.lastSenderId === me.id ? s.peerId : me.id;
          text = await openFrom(s.peerId, s.lastContent, messageAad(s.lastSenderId, receiverId, s.lastClientMessageId)).catch(
            () => '🔒 Encrypted message',
          );
        }
        previewCache.current.set(s.lastContent, text);
      }),
    ).then(() => !cancelled && setPreviews(Object.fromEntries(previewCache.current)));
    return () => {
      cancelled = true;
    };
  }, [summaries, openFrom, me.id, keyVersion]);

  // Delivery receipts: this device has the messages sent to me (on connect, and as they arrive).
  useEffect(() => {
    if (status === 'connected') hub.invoke('MarkDelivered').catch(() => undefined);
  }, [hub, status, resyncKey]);

  const setPresence = (id: Guid, isOnline: boolean, lastSeenAt?: string) =>
    setUserMap((prev) =>
      prev[id] ? { ...prev, [id]: { ...prev[id], isOnline, lastSeenAt: lastSeenAt ?? prev[id].lastSeenAt } } : prev,
    );

  useHubEvent<Guid>(hub, 'UserOnline', (id) => {
    if (!userMap[id]) setUsersVersion((v) => v + 1); // someone new signed up
    setPresence(id, true);
  });
  useHubEvent<UserOfflineEvent>(hub, 'UserOffline', (e) => setPresence(e.userId, false, e.lastSeenAt));
  useHubEvent<Guid>(hub, 'KeyChanged', (id) => {
    if (id !== me.id) setUserMap((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], hasEncryptionKey: true } } : prev));
  });

  useHubEvent<ChatMessage>(hub, 'ReceiveMessage', (m) => {
    const incoming = m.senderId !== me.id;
    if (incoming) hub.invoke('MarkDelivered').catch(() => undefined);
    const peerId = incoming ? m.senderId : m.receiverId;
    const peer = userMap[peerId];
    if (!peer) setUsersVersion((v) => v + 1);

    setSummaries((prev) => {
      const old = prev[peerId];
      const unseen = incoming && !(selectedId === peerId && isPageActive());
      return {
        ...prev,
        [peerId]: {
          peerId,
          peerUsername: old?.peerUsername ?? peer?.username ?? '',
          peerDisplayName: old?.peerDisplayName ?? peer?.displayName ?? null,
          lastContent: m.content,
          lastSenderId: m.senderId,
          lastClientMessageId: m.clientMessageId,
          lastAt: m.sentAt,
          unreadCount: (old?.unreadCount ?? 0) + (unseen ? 1 : 0),
        },
      };
    });
  });

  useHubEvent<MessagesRead>(hub, 'MessagesRead', (r) => {
    // I read this conversation (here or in another tab): clear its badge.
    if (r.readerId !== me.id) return;
    setSummaries((prev) => (prev[r.peerId] ? { ...prev, [r.peerId]: { ...prev[r.peerId], unreadCount: 0 } } : prev));
  });

  const items = useMemo(() => {
    return listIds
      .map((id) => userMap[id])
      .filter(Boolean)
      .sort((a, b) => {
        const sa = summaries[a.id];
        const sb = summaries[b.id];
        if (sa && sb) return Date.parse(sb.lastAt) - Date.parse(sa.lastAt);
        if (sa || sb) return sa ? -1 : 1;
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return displayName(a).localeCompare(displayName(b));
      });
  }, [listIds, userMap, summaries]);

  const totalUnread = Object.values(summaries).reduce((n, s) => n + s.unreadCount, 0);
  useEffect(() => {
    document.title = totalUnread > 0 ? `(${totalUnread}) WebRtc Chat` : 'WebRtc Chat';
  }, [totalUnread]);

  const selected = selectedId ? userMap[selectedId] : null;
  const inCall = call.phase !== 'idle' && call.phase !== 'ended';

  return (
    <div className={`app ${selected ? 'has-selection' : ''}`}>
      <aside className="sidebar">
        <header className="sidebar-header">
          <div className="avatar" title={displayName(me)}>{displayName(me).slice(0, 2).toUpperCase()}</div>
          <div className="me">
            <strong>{displayName(me)}</strong>
            <span className={`conn ${status}`}>
              {status === 'connected' ? 'online' : status === 'reconnecting' ? 'reconnecting…' : status === 'connecting' ? 'connecting…' : 'offline'}
            </span>
          </div>
          <ThemePicker />
          <div className="menu-wrap" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setMenuOpen(false)}>
            <button className="icon-btn" title="Menu" aria-label="Menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
              ⋮
            </button>
            {menuOpen && (
              <div className="menu" role="menu">
                <button role="menuitem" onClick={logout}>Sign out</button>
              </div>
            )}
          </div>
        </header>

        <div className="search-bar">
          <label className="search">
            <span aria-hidden="true">🔍</span>
            <input placeholder="Search or start a new chat" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
        </div>

        <ul className="user-list">
          {items.length === 0 && <li className="hint">{query ? 'No one found' : 'No other users yet'}</li>}
          {items.map((u) => {
            const s = summaries[u.id];
            return (
              <li key={u.id} className={u.id === selectedId ? 'active' : ''} onClick={() => setSelectedId(u.id)}>
                <div className="avatar">
                  {displayName(u).slice(0, 2).toUpperCase()}
                  <span className={`dot ${u.isOnline ? 'on' : ''}`} />
                </div>
                <div className="user-main">
                  <div className="user-line">
                    <strong>{displayName(u)}</strong>
                    {s && <span className={`time ${s.unreadCount > 0 ? 'unread' : ''}`}>{shortTime(s.lastAt)}</span>}
                  </div>
                  <div className="user-line">
                    <span className="preview">
                      {s ? `${s.lastSenderId === me.id ? 'You: ' : ''}${previews[s.lastContent] ?? '…'}` : `@${u.username}`}
                    </span>
                    {s && s.unreadCount > 0 && <span className="badge">{s.unreadCount}</span>}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </aside>

      <main className="main">
        {status === 'reconnecting' || status === 'disconnected' ? (
          <div className="banner">{status === 'reconnecting' ? 'Connection lost, reconnecting…' : 'Offline, trying to reconnect…'}</div>
        ) : null}

        {selected ? (
          <>
            <ChatPane
              key={selected.id}
              onBack={() => setSelectedId(null)}
              callPhase={call.phase}
              me={me}
              peer={selected}
              callBusy={inCall}
              onCall={(type) => callApi.startCall(selected.id, displayName(selected), type)}
            />
          </>
        ) : (
          <div className="empty">
            <div className="empty-inner">
              <div className="empty-icon" aria-hidden="true">💬</div>
              <h2>WebRtc Chat</h2>
              <p className="muted-text">
                Hi {displayName(me)}. Pick a chat on the left to send messages, or start a voice or video call.
              </p>
            </div>
            <p className="empty-footer muted-text small">🔒 Your personal messages and calls are end-to-end encrypted</p>
          </div>
        )}
      </main>

      <CallOverlay
        call={call}
        safetyNumber={callSafetyNumber}
        localStream={callApi.localStream}
        remoteStream={callApi.remoteStream}
        onAccept={callApi.accept}
        onReject={callApi.reject}
        onHangUp={callApi.hangUp}
        onToggleMic={callApi.toggleMic}
        onToggleCamera={callApi.toggleCamera}
      />
    </div>
  );
}
