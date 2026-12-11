/**
 * End-to-end encryption primitives. Browser WebCrypto only, no dependencies.
 *
 * - Identity: one ECDH P-256 key pair per user. The public key is published; the private key never
 *   leaves the browser unencrypted. Its backup on the server is wrapped with AES-GCM under a key derived
 *   from the user's password (PBKDF2-SHA256), so every device can restore the same key at sign-in.
 * - Conversation key: ECDH(my private, peer public) -> HKDF-SHA256 -> AES-GCM-256. Both people derive
 *   the same key, so either side (and any of their devices) can read the whole conversation.
 * - Messages and call signaling are AES-GCM encrypted with a fresh random IV each time. Associated data
 *   binds each ciphertext to where it belongs (sender, receiver, message id / call id), so the server
 *   cannot move a ciphertext into another chat or call.
 *
 * Known limits: static keys, so there is no forward secrecy (unlike the Signal double ratchet), and the
 * server learns metadata (who talks to whom, when, message sizes, typing).
 */

const ENVELOPE_PREFIX = 'e1:';
const IV_BYTES = 12;
const PBKDF2_ITERATIONS = 600_000;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// ─────────────────────────────────────────── identity keys

export interface Identity {
  /** Non-extractable: usable for key agreement, cannot be read out of the browser. */
  privateKey: CryptoKey;
  /** Raw uncompressed P-256 point, base64. */
  publicKey: string;
}

/** What the server stores for the user. Opaque to the server. */
export interface KeyBackup {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  iv: string;
  wrapped: string;
}

const backupAad = (userId: string) => utf8.encode(`webrtc-key-backup-v1|${userId}`);

async function passwordKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const base = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const importPrivate = (pkcs8: BufferSource) => crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']);

/** Creates a new identity and its password-protected backup. */
export async function createIdentity(userId: string, password: string): Promise<{ identity: Identity; backup: KeyBackup }> {
  const pair = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const publicKey = toBase64(await crypto.subtle.exportKey('raw', pair.publicKey));

  const salt = randomBytes(16);
  const iv = randomBytes(IV_BYTES);
  const wrapping = await passwordKey(password, salt, PBKDF2_ITERATIONS);
  const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: backupAad(userId) }, wrapping, pkcs8);

  // Keep only a non-extractable copy in memory from here on.
  const privateKey = await importPrivate(pkcs8);
  pkcs8.fill(0);

  return {
    identity: { privateKey, publicKey },
    backup: { v: 1, kdf: 'PBKDF2-SHA256', iterations: PBKDF2_ITERATIONS, salt: toBase64(salt), iv: toBase64(iv), wrapped: toBase64(wrapped) },
  };
}

export class WrongPasswordError extends Error {
  constructor() {
    super('Wrong password: could not unlock your encryption keys.');
  }
}

/** Opens the backup with the password. Throws WrongPasswordError if it does not open. */
export async function restoreIdentity(userId: string, password: string, backup: KeyBackup, publicKey: string): Promise<Identity> {
  if (backup.v !== 1 || backup.iterations < 100_000) throw new Error('Unsupported key backup.');
  const wrapping = await passwordKey(password, fromBase64(backup.salt), backup.iterations);
  let pkcs8: Uint8Array;
  try {
    pkcs8 = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(backup.iv), additionalData: backupAad(userId) }, wrapping, fromBase64(backup.wrapped)),
    );
  } catch {
    throw new WrongPasswordError();
  }
  const privateKey = await importPrivate(pkcs8 as Uint8Array<ArrayBuffer>);
  pkcs8.fill(0);
  return { privateKey, publicKey };
}

// ─────────────────────────────────────────── conversation keys

/** The AES key shared by exactly these two users. Same result on both sides. */
export async function deriveConversationKey(identity: Identity, myId: string, peerId: string, peerPublicKey: string): Promise<CryptoKey> {
  const peer = await crypto.subtle.importKey('raw', fromBase64(peerPublicKey), ECDH, false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, identity.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const [a, b] = [myId, peerId].sort();
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8.encode(`webrtc-chat-v1|${a}|${b}`) },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// ─────────────────────────────────────────── envelopes

export const isEnvelope = (text: string) => text.startsWith(ENVELOPE_PREFIX);

/** "e1:" + base64(iv || ciphertext+tag). */
export async function seal(key: CryptoKey, plaintext: string, aad: string): Promise<string> {
  const iv = randomBytes(IV_BYTES);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, key, utf8.encode(plaintext)));
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv);
  out.set(ct, IV_BYTES);
  return ENVELOPE_PREFIX + toBase64(out);
}

/** Throws if the envelope was tampered with, belongs elsewhere (aad), or the key is wrong. */
export async function open(key: CryptoKey, envelope: string, aad: string): Promise<string> {
  if (!isEnvelope(envelope)) throw new Error('Not an encrypted envelope.');
  const bytes = fromBase64(envelope.slice(ENVELOPE_PREFIX.length));
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: utf8.encode(aad) },
    key,
    bytes.subarray(IV_BYTES),
  );
  return fromUtf8.decode(pt);
}

/** Associated data for a chat message: it can only be opened as this exact message of this conversation. */
export const messageAad = (senderId: string, receiverId: string, clientMessageId: string) => `msg|${senderId}|${receiverId}|${clientMessageId}`;

/** Associated data for call signaling. */
export const callAad = (callId: string, kind: 'offer' | 'answer' | 'ice', fromId: string) => `call|${callId}|${kind}|${fromId}`;

// ─────────────────────────────────────────── verification

/**
 * A 60-digit number both people see identically. If it matches on both phones/screens, nobody
 * (the server included) has swapped the keys. Shown as 12 groups of 5 digits.
 */
export async function safetyNumber(publicKeyA: string, publicKeyB: string): Promise<string> {
  const [x, y] = [publicKeyA, publicKeyB].sort();
  const data = new Uint8Array([...utf8.encode('webrtc-safety-v1|'), ...fromBase64(x), ...fromBase64(y)]);
  const digest = new DataView(await crypto.subtle.digest('SHA-512', data));
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) groups.push(String(digest.getUint32(i * 4) % 100_000).padStart(5, '0'));
  return groups.join(' ');
}
