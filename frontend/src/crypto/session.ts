/**
 * Sign-in side of end-to-end encryption: restores the user's private key from the server backup
 * (or creates the key on first use) while the password is at hand, and forgets it on sign-out.
 */

import { api, ApiError } from '../api';
import type { Guid, KeyBackupResponse, Me } from '../types';
import { createIdentity, restoreIdentity, type Identity, type KeyBackup } from './e2ee';
import { clearIdentities, saveIdentity } from './keyStore';

async function fetchBackup(): Promise<KeyBackupResponse | null> {
  try {
    return await api<KeyBackupResponse>('/api/v1/Keys/me/backup');
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

const restore = (userId: Guid, password: string, b: KeyBackupResponse) =>
  restoreIdentity(userId, password, JSON.parse(b.keyBackup) as KeyBackup, b.publicKey);

async function obtainIdentity(userId: Guid, password: string): Promise<Identity> {
  const existing = await fetchBackup();
  if (existing) return restore(userId, password, existing);

  // First sign-in since encryption was added: create keys and back them up under the password.
  const { identity, backup } = await createIdentity(userId, password);
  try {
    await api('/api/v1/Keys/me', { method: 'PUT', body: { publicKey: identity.publicKey, keyBackup: JSON.stringify(backup) } });
    return identity;
  } catch (e) {
    // Another device created keys at the same moment and won: use those.
    if (e instanceof ApiError && e.status === 409) {
      const winner = await fetchBackup();
      if (winner) return restore(userId, password, winner);
    }
    throw e;
  }
}

let pending: Promise<unknown> = Promise.resolve();

/** Resolves once a sign-in that is restoring keys has finished (successfully or not). */
export const keySetupSettled = () => pending;

/** Restores or creates this user's keys and keeps the private key, non-extractable, in IndexedDB. */
export function unlockKeys(password: string): Promise<void> {
  const run = (async () => {
    const me = await api<Me>('/api/v1/User/me');
    await saveIdentity(me.id, await obtainIdentity(me.id, password));
  })();
  pending = run.catch(() => undefined);
  return run;
}

/** On sign-out: forget the private key on this device. */
export const forgetKeys = () => clearIdentities();
