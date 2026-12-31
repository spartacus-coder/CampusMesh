/**
 * Cloudflare Worker Gateway & Ephemeral Room Coordinator constants
 */

export const SIGNALING_LIMITS = {
  MAX_CLIENTS_PER_ROOM: 8,
  ROOM_EXPIRATION_SECONDS: 900, // 15 minutes TTL for empty rooms
  MAX_MESSAGE_BYTES: 65536, // 64 KB signaling & envelope frame
  MAILBOX_TTL_SECONDS: 86400, // 24 hours TTL for offline mailbox
  MAX_MAILBOX_MESSAGES_PER_ROOM: 100, // Hard ceiling per recipient
  MAX_MAILBOX_MESSAGES_PER_SENDER: 25, // Per-sender spam ceiling
  RATE_LIMIT_PER_MINUTE: 60, // Per-fingerprint rate limit inside DO
  AUTH_TIMEOUT_MS: 5000, // Close unauthenticated sockets after 5 seconds
  AUTH_CLOCK_SKEW_MS: 300_000, // 5 minute clock skew tolerance on auth timestamp
} as const;

export interface MailboxRecord {
  id: string;
  recipientFingerprint: string;
  senderFingerprint: string;
  envelope: string;
  createdAt: number;
  expiresAt: number;
}

export interface SignalingRoomMessage {
  type:
    | "challenge"
    | "auth"
    | "auth_ok"
    | "auth_error"
    | "offer"
    | "answer"
    | "candidate"
    | "ping"
    | "pong"
    | "join"
    | "leave"
    | "room_peers"
    | "chat_message"
    | "chat_ack"
    | "call_signal"
    | "mailbox_deposit"
    | "mailbox_fetch"
    | "mailbox_deliver"
    | "mailbox_ack";
  senderFingerprint: string;
  targetFingerprint?: string | undefined;
  roomId?: string | undefined;
  data?: unknown;
  mailboxRecord?: MailboxRecord | undefined;
  mailboxMessages?: MailboxRecord[] | undefined;
}

export function validateSignalingMessage(
  msg: unknown,
): msg is SignalingRoomMessage {
  if (typeof msg !== "object" || msg === null) return false;
  const cast = msg as Record<string, unknown>;
  return (
    typeof cast["type"] === "string" &&
    typeof cast["senderFingerprint"] === "string"
  );
}

export * from "./room-coordinator";
export { RoomCoordinatorDO } from "./room-coordinator";
export * from "./worker";
import worker from "./worker";
export default worker;
