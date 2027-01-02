import type { Player, Room } from '../types/game';

export type FriendlyChatMessageType = 'text' | 'quick' | 'emoji' | 'system';

export interface FriendlyChatMessage {
  id: string;
  roomId: string;
  senderId: string;
  senderSeat: number;
  senderNickname: string;
  type: FriendlyChatMessageType;
  content: string;
  createdAt: string;
}

export interface ActiveSeatBubble {
  message: FriendlyChatMessage;
  phase: 'visible' | 'fading';
  nonce: number;
}

export const FRIENDLY_CHAT_QUICK_MESSAGES = [
  '블러핑이지?👀',
  '제발 떠라🙏',
  '올인 가자🔥',
  '나이스 핸드👏',
  '잠깐만요⏳',
  'ㅋㅋㅋ',
] as const;

export const FRIENDLY_CHAT_EMOJIS = ['😂', '🔥', '😱', '👏', '🤔', '💀'] as const;

export const MAX_CHAT_MESSAGE_LENGTH = 120;
export const MAX_CHAT_CACHE_MESSAGES = 100;
export const CHAT_SEND_COOLDOWN_MS = 800;
export const SEAT_BUBBLE_VISIBLE_MS = 3500;
export const SEAT_BUBBLE_FADEOUT_MS = 320;
export const CHAT_CACHE_KEY_PREFIX = 'pocket_arena_chat_';
export const CHAT_SOUND_MUTED_STORAGE_KEY = 'pocket_arena_chat_sound_muted';
export const CHAT_BROADCAST_EVENT = 'chat_message';

const VALID_MESSAGE_TYPES = new Set<FriendlyChatMessageType>([
  'text',
  'quick',
  'emoji',
  'system',
]);

/**
 * Returns true ONLY for online Friendly rooms where real humans can chat.
 * Completely disables chat, seat bubbles, and Realtime channel subscription for:
 * - Official Ranked matches (`room.is_ranked === true`)
 * - Offline Chip Board rooms (`room.game_mode !== 'online'`)
 * - Solo AI matches (only 1 human paired with AI bots, or <= 1 human once playing/finished)
 * - Missing or bot `me`
 */
export function isFriendlyChatEligible(
  room: Pick<Room, 'id' | 'game_mode' | 'is_ranked' | 'status'> | null,
  players: readonly Pick<Player, 'is_bot'>[],
  me: Pick<Player, 'is_bot'> | null,
): boolean {
  if (!room || !room.id || !me || me.is_bot) {
    return false;
  }

  if (room.game_mode !== 'online' || room.is_ranked) {
    return false;
  }

  let humanCount = 0;
  let botCount = 0;
  for (const p of players) {
    if (p.is_bot) {
      botCount += 1;
    } else {
      humanCount += 1;
    }
  }

  const isSoloAiMatch =
    (humanCount <= 1 && botCount > 0) ||
    (room.status !== 'waiting' && humanCount <= 1);

  return !isSoloAiMatch;
}

export function getChatChannelName(roomId: string): string {
  return `room-chat:${roomId}`;
}

export function getChatCacheKey(roomId: string): string {
  return `${CHAT_CACHE_KEY_PREFIX}${roomId}`;
}

export function getPlayerChatSenderId(
  player: Pick<Player, 'id' | 'user_id'> | null,
): string | null {
  if (!player) return null;
  return player.user_id ?? player.id;
}

/**
 * Strips non-printable ASCII control chars, trims leading/trailing whitespace,
 * and enforces the 120-character cap. Returns null if empty after sanitization.
 */
export function sanitizeChatContent(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  // Strip ASCII control characters (including CR/LF/tabs -> single space)
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();

  if (cleaned.length === 0) return null;

  // Slice safely by Unicode code points so surrogate pairs (emojis) are never split mid-character
  const chars = Array.from(cleaned);
  return chars.length > MAX_CHAT_MESSAGE_LENGTH
    ? chars.slice(0, MAX_CHAT_MESSAGE_LENGTH).join('')
    : cleaned;
}

export function createChatMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Runtime validator for untrusted Broadcast / sessionStorage chat payloads.
 */
export function parseIncomingChatMessage(
  raw: unknown,
  expectedRoomId: string,
): FriendlyChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;

  if (
    typeof candidate.id !== 'string' ||
    candidate.id.trim().length === 0 ||
    candidate.id.length > 128
  ) {
    return null;
  }

  if (candidate.roomId !== expectedRoomId) {
    return null;
  }

  if (
    typeof candidate.senderId !== 'string' ||
    candidate.senderId.trim().length === 0 ||
    candidate.senderId.length > 128
  ) {
    return null;
  }

  if (
    typeof candidate.senderSeat !== 'number' ||
    !Number.isInteger(candidate.senderSeat) ||
    candidate.senderSeat < -1 ||
    candidate.senderSeat > 16
  ) {
    return null;
  }

  if (typeof candidate.senderNickname !== 'string') {
    return null;
  }
  const cleanNick = candidate.senderNickname
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 32);
  if (cleanNick.length === 0) {
    return null;
  }

  if (
    typeof candidate.type !== 'string' ||
    !VALID_MESSAGE_TYPES.has(candidate.type as FriendlyChatMessageType)
  ) {
    return null;
  }

  if (typeof candidate.content !== 'string') {
    return null;
  }
  const cleanContent = sanitizeChatContent(candidate.content);
  if (!cleanContent) {
    return null;
  }

  const createdAt =
    typeof candidate.createdAt === 'string' && !Number.isNaN(Date.parse(candidate.createdAt))
      ? candidate.createdAt
      : new Date().toISOString();

  return {
    id: candidate.id,
    roomId: expectedRoomId,
    senderId: candidate.senderId,
    senderSeat: candidate.senderSeat,
    senderNickname: cleanNick,
    type: candidate.type as FriendlyChatMessageType,
    content: cleanContent,
    createdAt,
  };
}

/**
 * Appends a chat message while guaranteeing `id`-based deduplication and a max buffer size of 100.
 */
export function appendUniqueChatMessage(
  prev: readonly FriendlyChatMessage[],
  incoming: FriendlyChatMessage,
  maxMessages: number = MAX_CHAT_CACHE_MESSAGES,
): FriendlyChatMessage[] {
  if (prev.some((m) => m.id === incoming.id)) {
    return prev as FriendlyChatMessage[];
  }
  const next = [...prev, incoming];
  if (next.length > maxMessages) {
    return next.slice(next.length - maxMessages);
  }
  return next;
}

function getSafeSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function loadChatMessagesFromSession(roomId: string): FriendlyChatMessage[] {
  const storage = getSafeSessionStorage();
  if (!storage || !roomId) return [];
  try {
    const raw = storage.getItem(getChatCacheKey(roomId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];

    const seen = new Set<string>();
    const valid: FriendlyChatMessage[] = [];
    for (const item of parsed) {
      const msg = parseIncomingChatMessage(item, roomId);
      if (msg && !seen.has(msg.id)) {
        seen.add(msg.id);
        valid.push(msg);
      }
    }
    return valid.length > MAX_CHAT_CACHE_MESSAGES
      ? valid.slice(valid.length - MAX_CHAT_CACHE_MESSAGES)
      : valid;
  } catch {
    return [];
  }
}

export function saveChatMessagesToSession(
  roomId: string,
  messages: readonly FriendlyChatMessage[],
): void {
  const storage = getSafeSessionStorage();
  if (!storage || !roomId) return;
  try {
    const capped =
      messages.length > MAX_CHAT_CACHE_MESSAGES
        ? messages.slice(messages.length - MAX_CHAT_CACHE_MESSAGES)
        : messages;
    storage.setItem(getChatCacheKey(roomId), JSON.stringify(capped));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function clearChatMessagesFromSession(roomId: string): void {
  const storage = getSafeSessionStorage();
  if (!storage || !roomId) return;
  try {
    storage.removeItem(getChatCacheKey(roomId));
  } catch {
    // ignore
  }
}

/**
 * Purges any stale `pocket_arena_chat_*` caches belonging to other rooms.
 */
export function purgeOtherRoomChatCaches(keepRoomId: string | null): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    const keepKey = keepRoomId ? getChatCacheKey(keepRoomId) : null;
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(CHAT_CACHE_KEY_PREFIX) && key !== keepKey) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

/**
 * Resolves the currently active seat speech bubble for a player seat.
 * Strictly returns `null` for AI bots (human players only).
 */
export function findSeatBubbleForPlayer(
  player: Pick<Player, 'id' | 'user_id' | 'seat_index' | 'is_bot'>,
  bubblesBySenderId: Readonly<Record<string, ActiveSeatBubble>>,
): ActiveSeatBubble | null {
  if (player.is_bot) return null;

  if (player.user_id && bubblesBySenderId[player.user_id]) {
    return bubblesBySenderId[player.user_id];
  }
  if (bubblesBySenderId[player.id]) {
    return bubblesBySenderId[player.id];
  }

  for (const bubble of Object.values(bubblesBySenderId)) {
    if (bubble.message.senderSeat === player.seat_index) {
      return bubble;
    }
  }
  return null;
}

export function loadChatSoundMuted(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(CHAT_SOUND_MUTED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveChatSoundMuted(muted: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CHAT_SOUND_MUTED_STORAGE_KEY, String(Boolean(muted)));
  } catch {
    // ignore
  }
}

export function formatChatTimestamp(isoString: string): string {
  try {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '';
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  } catch {
    return '';
  }
}

export function formatUnreadBadgeCount(count: number): string {
  if (count <= 0) return '';
  return count > 99 ? '99+' : String(count);
}
