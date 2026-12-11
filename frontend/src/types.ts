export type Guid = string;

export interface AuthTokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

export interface Me {
  id: Guid;
  username: string;
  email: string;
  displayName: string | null;
  createdAt: string;
}

export interface UserItem {
  id: Guid;
  username: string;
  displayName: string | null;
  isOnline: boolean;
  lastSeenAt: string | null;
  hasEncryptionKey: boolean;
}

export interface ChatMessage {
  id: Guid;
  clientMessageId: Guid;
  senderId: Guid;
  receiverId: Guid;
  /** The encrypted envelope ("e1:…"), or plain text for messages sent before encryption existed. */
  content: string;
  sentAt: string;
  deliveredAt: string | null;
  readAt: string | null;
}

export type DeliveryStatus = 'sending' | 'sent' | 'failed';

/** e2ee: decrypted; legacy: sent before encryption existed; failed: could not be decrypted. */
export type SecureState = 'e2ee' | 'legacy' | 'failed';

export interface UiMessage extends ChatMessage {
  status: DeliveryStatus;
  /** Decrypted text (never sent to the server). */
  text: string;
  secure: SecureState;
}

export interface MessagePage {
  items: ChatMessage[];
  nextCursor: string | null;
}

export interface ConversationSummary {
  peerId: Guid;
  peerUsername: string;
  peerDisplayName: string | null;
  lastContent: string;
  lastSenderId: Guid;
  lastClientMessageId: Guid;
  lastAt: string;
  unreadCount: number;
}

export interface MessagesRead {
  readerId: Guid;
  peerId: Guid;
  readAt: string;
  count: number;
}

export interface MessagesDelivered {
  receiverId: Guid;
  senderId: Guid;
  deliveredAt: string;
  count: number;
}

export interface UserTypingEvent {
  userId: Guid;
}

export interface UserOfflineEvent {
  userId: Guid;
  lastSeenAt: string;
}

export interface PublicKeyInfo {
  userId: Guid;
  publicKey: string;
  keyUpdatedAt: string | null;
}

export interface KeyBackupResponse {
  publicKey: string;
  keyBackup: string;
  keyUpdatedAt: string | null;
}

export type CallType = 'Audio' | 'Video';

export type CallStatus = 'Ringing' | 'Accepted' | 'Connected' | 'Rejected' | 'Missed' | 'Ended' | 'Failed';

/** A call between me and a peer, shown as a record inside the chat. */
export interface CallRecord {
  id: Guid;
  callerId: Guid;
  receiverId: Guid;
  callType: CallType;
  status: CallStatus;
  createdAtUtc: string;
  startedAtUtc: string | null;
  answeredAtUtc: string | null;
  endedAtUtc: string | null;
  endReason: CallEndReason | null;
  durationSeconds: number | null;
}

export type CallEndReason =
  | 'UserHungUp'
  | 'CallRejected'
  | 'CallMissed'
  | 'NetworkError'
  | 'Timeout'
  | 'BlockedUser'
  | 'TechnicalError';

export interface IncomingCallEvent {
  callSessionId: Guid;
  callerId: Guid;
  callerName: string;
  callType: CallType;
}

export interface CallIdEvent {
  callSessionId: Guid;
}

export interface CallEndedEvent {
  callSessionId: Guid;
  endingMemberId: Guid | null;
  reason: CallEndReason;
}

export interface SdpEvent {
  callSessionId: Guid;
  sdp: string;
}

export interface IceCandidateEvent {
  callSessionId: Guid;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface IceConfig {
  iceServers: { url: string; username: string | null; credential: string | null }[];
}

export const displayName = (u: { username: string; displayName: string | null }) => u.displayName || u.username;
