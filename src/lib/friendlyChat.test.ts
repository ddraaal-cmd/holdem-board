import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ActiveSeatBubble,
  appendUniqueChatMessage,
  CHAT_CACHE_KEY_PREFIX,
  CHAT_SEND_COOLDOWN_MS,
  clearChatMessagesFromSession,
  findSeatBubbleForPlayer,
  formatUnreadBadgeCount,
  FRIENDLY_CHAT_EMOJIS,
  FRIENDLY_CHAT_QUICK_MESSAGES,
  type FriendlyChatMessage,
  getChatCacheKey,
  getChatChannelName,
  isFriendlyChatEligible,
  loadChatMessagesFromSession,
  loadChatSoundMuted,
  MAX_CHAT_CACHE_MESSAGES,
  MAX_CHAT_MESSAGE_LENGTH,
  parseIncomingChatMessage,
  purgeOtherRoomChatCaches,
  sanitizeChatContent,
  saveChatMessagesToSession,
  saveChatSoundMuted,
  SEAT_BUBBLE_VISIBLE_MS,
} from './friendlyChat';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeMessage(overrides: Partial<FriendlyChatMessage> = {}): FriendlyChatMessage {
  return {
    id: overrides.id ?? 'msg-1',
    roomId: overrides.roomId ?? 'room-friendly-1',
    senderId: overrides.senderId ?? 'user-1',
    senderSeat: overrides.senderSeat ?? 0,
    senderNickname: overrides.senderNickname ?? '철수',
    type: overrides.type ?? 'text',
    content: overrides.content ?? '안녕하세요!',
    createdAt: overrides.createdAt ?? '2027-01-02T07:00:00.000Z',
  };
}

describe('Friendly Match Exclusive Chat — Eligibility, Validation, Cache & Seat Bubbles', () => {
  let mockSessionStorage: Storage;
  let mockLocalStorage: Storage;

  beforeEach(() => {
    mockSessionStorage = createMemoryStorage();
    mockLocalStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      value: {
        sessionStorage: mockSessionStorage,
        localStorage: mockLocalStorage,
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    mockSessionStorage.clear();
    mockLocalStorage.clear();
  });

  it('strictly enables chat ONLY in Friendly online rooms and disables Ranked, Offline, and Solo AI matches', () => {
    const human1 = { is_bot: false };
    const human2 = { is_bot: false };
    const bot1 = { is_bot: true };

    // Official Ranked: ALWAYS disabled across waiting / playing / finished
    expect(
      isFriendlyChatEligible(
        { id: 'r-ranked', game_mode: 'online', is_ranked: true, status: 'playing' },
        [human1, human2],
        human1,
      ),
    ).toBe(false);
    expect(
      isFriendlyChatEligible(
        { id: 'r-ranked', game_mode: 'online', is_ranked: true, status: 'finished' },
        [human1, human2],
        human1,
      ),
    ).toBe(false);

    // Offline Chip Board: ALWAYS disabled
    expect(
      isFriendlyChatEligible(
        { id: 'r-offline', game_mode: 'offline', is_ranked: false, status: 'playing' },
        [human1, human2],
        human1,
      ),
    ).toBe(false);

    // Solo AI match (1 human + 1+ AI bots): disabled in waiting, playing, and finished
    expect(
      isFriendlyChatEligible(
        { id: 'r-solo', game_mode: 'online', is_ranked: false, status: 'waiting' },
        [human1, bot1],
        human1,
      ),
    ).toBe(false);
    expect(
      isFriendlyChatEligible(
        { id: 'r-solo', game_mode: 'online', is_ranked: false, status: 'playing' },
        [human1, bot1],
        human1,
      ),
    ).toBe(false);
    expect(
      isFriendlyChatEligible(
        { id: 'r-solo', game_mode: 'online', is_ranked: false, status: 'finished' },
        [human1, bot1],
        human1,
      ),
    ).toBe(false);

    // Friendly waiting room (host alone waiting for friends, 0 bots): enabled so channel is ready
    expect(
      isFriendlyChatEligible(
        { id: 'r-friendly', game_mode: 'online', is_ranked: false, status: 'waiting' },
        [human1],
        human1,
      ),
    ).toBe(true);

    // Friendly multiplayer (2+ humans, with or without AI bots): enabled across ALL 3 screens
    expect(
      isFriendlyChatEligible(
        { id: 'r-friendly', game_mode: 'online', is_ranked: false, status: 'waiting' },
        [human1, human2, bot1],
        human1,
      ),
    ).toBe(true);
    expect(
      isFriendlyChatEligible(
        { id: 'r-friendly', game_mode: 'online', is_ranked: false, status: 'playing' },
        [human1, human2, bot1],
        human1,
      ),
    ).toBe(true);
    expect(
      isFriendlyChatEligible(
        { id: 'r-friendly', game_mode: 'online', is_ranked: false, status: 'finished' },
        [human1, human2, bot1],
        human1,
      ),
    ).toBe(true);

    // AI bots or missing room/me are never eligible
    expect(
      isFriendlyChatEligible(
        { id: 'r-friendly', game_mode: 'online', is_ranked: false, status: 'playing' },
        [human1, human2],
        bot1,
      ),
    ).toBe(false);
    expect(isFriendlyChatEligible(null, [human1, human2], human1)).toBe(false);
  });

  it('provides the exact 6 quick phrases, 6 emojis, channel naming, and timing constants', () => {
    expect(FRIENDLY_CHAT_QUICK_MESSAGES).toEqual([
      '블러핑이지?👀',
      '제발 떠라🙏',
      '올인 가자🔥',
      '나이스 핸드👏',
      '잠깐만요⏳',
      'ㅋㅋㅋ',
    ]);
    expect(FRIENDLY_CHAT_EMOJIS).toEqual(['😂', '🔥', '😱', '👏', '🤔', '💀']);
    expect(MAX_CHAT_MESSAGE_LENGTH).toBe(120);
    expect(MAX_CHAT_CACHE_MESSAGES).toBe(100);
    expect(CHAT_SEND_COOLDOWN_MS).toBe(800);
    expect(SEAT_BUBBLE_VISIBLE_MS).toBe(3500);
    expect(getChatChannelName('abc-123')).toBe('room-chat:abc-123');
    expect(getChatCacheKey('abc-123')).toBe('pocket_arena_chat_abc-123');
  });

  it('sanitizes messages, blocks empty/whitespace-only inputs, and caps length at 120 chars safely', () => {
    expect(sanitizeChatContent('')).toBeNull();
    expect(sanitizeChatContent('    \t\n  ')).toBeNull();
    expect(sanitizeChatContent('  블러핑이지?👀  ')).toBe('블러핑이지?👀');

    // Keeps XSS-like text verbatim for React text node escaping without dropping legitimate punctuation
    expect(sanitizeChatContent('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');

    // Enforces 120 Unicode code-point limit cleanly without splitting emoji surrogate pairs
    const longEmojiText = '🔥'.repeat(130);
    const sanitized = sanitizeChatContent(longEmojiText);
    expect(sanitized).not.toBeNull();
    expect(Array.from(sanitized!)).toHaveLength(120);
  });

  it('validates incoming Broadcast payloads and rejects mismatched roomId or malformed payloads', () => {
    const valid = makeMessage({ roomId: 'room-1', type: 'quick', content: '올인 가자🔥' });
    expect(parseIncomingChatMessage(valid, 'room-1')).toEqual(valid);

    // Wrong roomId rejected
    expect(parseIncomingChatMessage(valid, 'room-2')).toBeNull();

    // Blank content or invalid type rejected
    expect(parseIncomingChatMessage({ ...valid, content: '   ' }, 'room-1')).toBeNull();
    expect(parseIncomingChatMessage({ ...valid, type: 'script' }, 'room-1')).toBeNull();
    expect(parseIncomingChatMessage(null, 'room-1')).toBeNull();
  });

  it('deduplicates messages by id and keeps at most 100 recent messages in memory & sessionStorage', () => {
    let list: FriendlyChatMessage[] = [];
    for (let i = 1; i <= 115; i += 1) {
      list = appendUniqueChatMessage(
        list,
        makeMessage({ id: `m-${i}`, content: `메시지 ${i}` }),
      );
    }

    // Duplicate id must be ignored cleanly
    const afterDup = appendUniqueChatMessage(
      list,
      makeMessage({ id: 'm-115', content: '중복 메시지' }),
    );
    expect(afterDup).toHaveLength(100);
    expect(afterDup[0].id).toBe('m-16');
    expect(afterDup[99].id).toBe('m-115');
    expect(afterDup[99].content).toBe('메시지 115');

    // Session cache round-trip & cross-room cleanup
    saveChatMessagesToSession('room-friendly-1', afterDup);
    saveChatMessagesToSession('room-old-99', [
      makeMessage({ id: 'old-1', roomId: 'room-old-99' }),
    ]);

    const restored = loadChatMessagesFromSession('room-friendly-1');
    expect(restored).toHaveLength(100);
    expect(restored[0].id).toBe('m-16');

    purgeOtherRoomChatCaches('room-friendly-1');
    expect(mockSessionStorage.getItem(`${CHAT_CACHE_KEY_PREFIX}room-old-99`)).toBeNull();
    expect(mockSessionStorage.getItem(`${CHAT_CACHE_KEY_PREFIX}room-friendly-1`)).not.toBeNull();

    clearChatMessagesFromSession('room-friendly-1');
    expect(loadChatMessagesFromSession('room-friendly-1')).toEqual([]);
  });

  it('matches seat bubbles by senderId or senderSeat for humans and strictly returns null for AI bots', () => {
    const bubble: ActiveSeatBubble = {
      message: makeMessage({
        senderId: 'uid-alice',
        senderSeat: 2,
        senderNickname: '앨리스',
        type: 'emoji',
        content: '🔥',
      }),
      phase: 'visible',
      nonce: 1,
    };
    const bubbles = { 'uid-alice': bubble };

    // Human matched by user_id
    expect(
      findSeatBubbleForPlayer(
        { id: 'p-1', user_id: 'uid-alice', seat_index: 2, is_bot: false },
        bubbles,
      ),
    ).toBe(bubble);

    // Human matched by seat_index fallback
    expect(
      findSeatBubbleForPlayer(
        { id: 'p-1', user_id: 'other-id', seat_index: 2, is_bot: false },
        bubbles,
      ),
    ).toBe(bubble);

    // AI bot strictly NEVER receives a speech bubble even if seat matches
    expect(
      findSeatBubbleForPlayer(
        { id: 'bot-1', user_id: null, seat_index: 2, is_bot: true },
        bubbles,
      ),
    ).toBeNull();
  });

  it('formats unread badge counts up to 99+ and persists independent chat sound mute state', () => {
    expect(formatUnreadBadgeCount(0)).toBe('');
    expect(formatUnreadBadgeCount(7)).toBe('7');
    expect(formatUnreadBadgeCount(99)).toBe('99');
    expect(formatUnreadBadgeCount(100)).toBe('99+');

    expect(loadChatSoundMuted()).toBe(false);
    saveChatSoundMuted(true);
    expect(loadChatSoundMuted()).toBe(true);
    saveChatSoundMuted(false);
    expect(loadChatSoundMuted()).toBe(false);
  });
});
