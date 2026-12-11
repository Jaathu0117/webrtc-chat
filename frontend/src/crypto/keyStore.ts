/**
 * IndexedDB storage for encryption keys. CryptoKey objects are stored as-is (structured clone), so the
 * non-extractable private key survives a page reload without ever being exported.
 */

import type { Identity } from './e2ee';

const DB_NAME = 'webrtc-e2ee';
const STORE = 'kv';

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(STORE, mode);
    const req = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const identityKey = (userId: string) => `identity:${userId}`;
const peerKey = (userId: string, peerId: string) => `peer:${userId}:${peerId}`;

export const loadIdentity = (userId: string) => run<Identity | undefined>('readonly', (s) => s.get(identityKey(userId)));

export const saveIdentity = (userId: string, identity: Identity) => run('readwrite', (s) => s.put(identity, identityKey(userId)));

/** The peer public key this user saw first (trust on first use), to notice when it changes. */
export const loadKnownPeerKey = (userId: string, peerId: string) => run<string | undefined>('readonly', (s) => s.get(peerKey(userId, peerId)));

export const saveKnownPeerKey = (userId: string, peerId: string, publicKey: string) =>
  run('readwrite', (s) => s.put(publicKey, peerKey(userId, peerId)));

/**
 * Removes every stored private key (on sign-out). Remembered peer public keys stay: they are not
 * secret, and keeping them lets a later sign-in still notice a contact's key change.
 */
export const clearIdentities = () =>
  run('readwrite', (s) => s.delete(IDBKeyRange.bound('identity:', 'identity:￿'))).catch(() => undefined);
