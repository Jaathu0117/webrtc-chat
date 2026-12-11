import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from './api';
import { useAuth } from './auth';
import { useHub, useHubEvent } from './hub';
import { deriveConversationKey, open, safetyNumber, seal, type Identity } from './crypto/e2ee';
import { loadIdentity, loadKnownPeerKey, saveKnownPeerKey } from './crypto/keyStore';
import { keySetupSettled, unlockKeys } from './crypto/session';
import type { Guid, Me, PublicKeyInfo } from './types';

// ─────────────────────────────────────────── per-session context

export interface PeerKey {
  publicKey: string;
  /** AES-GCM key shared with this peer. */
  key: CryptoKey;
  /** The key we knew before, if the peer's key changed since we first saw it. */
  changedFrom: string | null;
}

export class NoPeerKeyError extends Error {
  constructor() {
    super('This person has not set up encryption yet. They need to sign in once.');
  }
}

interface E2eeValue {
  myId: Guid;
  myPublicKey: string;
  /** Increases whenever someone's key changes, so screens can fetch keys again. */
  keyVersion: number;
  /** The peer's key, or null when the peer has none yet. */
  getPeer: (peerId: Guid) => Promise<PeerKey | null>;
  /** Trust the peer's new key (after a "security code changed" notice). */
  acceptKeyChange: (peerId: Guid) => Promise<void>;
  sealFor: (peerId: Guid, plaintext: string, aad: string) => Promise<string>;
  openFrom: (peerId: Guid, envelope: string, aad: string) => Promise<string>;
}

const E2eeContext = createContext<E2eeValue | null>(null);

export function E2eeProvider({ me, children }: { me: Me; children: ReactNode }) {
  const { hub } = useHub();
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [locked, setLocked] = useState(false);
  const [keyVersion, setKeyVersion] = useState(0);
  const peers = useRef(new Map<Guid, Promise<PeerKey | null>>());

  const load = useCallback(async () => {
    await keySetupSettled(); // sign-in may still be restoring the key
    const stored = await loadIdentity(me.id).catch(() => undefined);
    if (stored) {
      setIdentity(stored);
      setLocked(false);
    } else {
      setLocked(true);
    }
  }, [me.id]);

  useEffect(() => {
    load();
  }, [load]);

  useHubEvent<Guid>(hub, 'KeyChanged', (userId) => {
    peers.current.delete(userId);
    setKeyVersion((v) => v + 1);
  });

  const getPeer = useCallback(
    (peerId: Guid): Promise<PeerKey | null> => {
      if (!identity) return Promise.reject(new Error('Encryption keys are locked.'));
      let entry = peers.current.get(peerId);
      if (!entry) {
        entry = (async () => {
          let info: PublicKeyInfo;
          try {
            info = await api<PublicKeyInfo>(`/api/v1/Keys/${peerId}`);
          } catch (e) {
            if (e instanceof ApiError && e.status === 404) return null;
            throw e;
          }
          const known = await loadKnownPeerKey(me.id, peerId).catch(() => undefined);
          if (!known) await saveKnownPeerKey(me.id, peerId, info.publicKey).catch(() => undefined);
          return {
            publicKey: info.publicKey,
            key: await deriveConversationKey(identity, me.id, peerId, info.publicKey),
            changedFrom: known && known !== info.publicKey ? known : null,
          };
        })();
        // Do not keep failures (network errors) around; a missing key is re-checked on KeyChanged.
        entry.catch(() => peers.current.delete(peerId));
        peers.current.set(peerId, entry);
      }
      return entry;
    },
    [identity, me.id],
  );

  const acceptKeyChange = useCallback(
    async (peerId: Guid) => {
      const peer = await getPeer(peerId);
      if (!peer) return;
      await saveKnownPeerKey(me.id, peerId, peer.publicKey);
      peers.current.delete(peerId);
      setKeyVersion((v) => v + 1);
    },
    [getPeer, me.id],
  );

  const sealFor = useCallback(
    async (peerId: Guid, plaintext: string, aad: string) => {
      const peer = await getPeer(peerId);
      if (!peer) throw new NoPeerKeyError();
      return seal(peer.key, plaintext, aad);
    },
    [getPeer],
  );

  const openFrom = useCallback(
    async (peerId: Guid, envelope: string, aad: string) => {
      const peer = await getPeer(peerId);
      if (!peer) throw new NoPeerKeyError();
      return open(peer.key, envelope, aad);
    },
    [getPeer],
  );

  const value = useMemo<E2eeValue | null>(
    () =>
      identity
        ? { myId: me.id, myPublicKey: identity.publicKey, keyVersion, getPeer, acceptKeyChange, sealFor, openFrom }
        : null,
    [identity, me.id, keyVersion, getPeer, acceptKeyChange, sealFor, openFrom],
  );

  if (locked) return <UnlockScreen me={me} onUnlocked={load} />;
  if (!value) return <div className="splash">Unlocking your encrypted messages…</div>;
  return <E2eeContext.Provider value={value}>{children}</E2eeContext.Provider>;
}

export function useE2ee() {
  const ctx = useContext(E2eeContext);
  if (!ctx) throw new Error('useE2ee must be used inside E2eeProvider');
  return ctx;
}

/** The 60-digit safety number for me and this peer, or null while loading / when the peer has no key. */
export function useSafetyNumber(peerId: Guid | null) {
  const { getPeer, myPublicKey, keyVersion } = useE2ee();
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setValue(null);
    if (!peerId) return;
    getPeer(peerId)
      .then((peer) => (peer ? safetyNumber(myPublicKey, peer.publicKey) : null))
      .then((n) => !cancelled && setValue(n))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [peerId, getPeer, myPublicKey, keyVersion]);
  return value;
}

// ─────────────────────────────────────────── unlock screen

/**
 * Shown when this browser has a session but no key: e.g. the session started before encryption was
 * added, or site data was cleared. The password opens the key backup.
 */
function UnlockScreen({ me, onUnlocked }: { me: Me; onUnlocked: () => void }) {
  const { logout } = useAuth();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // Check the password with the server first: new keys must never be wrapped with a mistyped one.
      await api('/api/v1/Auth/login', { method: 'POST', auth: false, body: { login: { username: me.username, password } } });
    } catch {
      setError('Wrong password.');
      setBusy(false);
      return;
    }
    try {
      await unlockKeys(password);
      onUnlocked();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <h1>🔒 Unlock your messages</h1>
        <p className="muted-text">
          Your chats are end-to-end encrypted. Enter your password to unlock your encryption keys on this device.
        </p>
        <label>
          Password for <strong>{me.username}</strong>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required autoFocus />
        </label>
        {error && <div className="error-bar static">{error}</div>}
        <button className="btn primary wide" disabled={busy || !password}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
        <button type="button" className="btn wide" onClick={logout}>Sign out</button>
      </form>
    </div>
  );
}
