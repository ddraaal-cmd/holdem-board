import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import type { Player, Room } from '../types/game';
import {
  type ActiveSeatBubble,
  appendUniqueChatMessage,
  CHAT_BROADCAST_EVENT,
  CHAT_SEND_COOLDOWN_MS,
  clearChatMessagesFromSession,
  createChatMessageId,
  type FriendlyChatMessage,
  type FriendlyChatMessageType,
  getChatChannelName,
  getPlayerChatSenderId,
  isFriendlyChatEligible,
  loadChatMessagesFromSession,
  loadChatSoundMuted,
  parseIncomingChatMessage,
  purgeOtherRoomChatCaches,
  sanitizeChatContent,
  saveChatMessagesToSession,
  saveChatSoundMuted,
  SEAT_BUBBLE_FADEOUT_MS,
  SEAT_BUBBLE_VISIBLE_MS,
} from '../lib/friendlyChat';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { playChatPop } from '../utils/soundEngine';

export interface UseFriendlyChatParams {
  room: Room | null;
  players: readonly Player[];
  me: Player | null;
}

export interface FriendlyChatController {
  isEnabled: boolean;
  isConnected: boolean;
  isOpen: boolean;
  unreadCount: number;
  messages: FriendlyChatMessage[];
  activeBubbles: Record<string, ActiveSeatBubble>;
  isCooldownActive: boolean;
  isChatSoundMuted: boolean;
  mySenderId: string | null;
  openChat: () => void;
  closeChat: () => void;
  toggleChat: () => void;
  toggleChatSoundMuted: () => void;
  sendMessage: (
    rawContent: string,
    type?: Exclude<FriendlyChatMessageType, 'system'>,
  ) => Promise<boolean>;
}

interface BubbleTimers {
  fadeTimer: number;
  removeTimer: number;
}

export function useFriendlyChat({
  room,
  players,
  me,
}: UseFriendlyChatParams): FriendlyChatController {
  const isEnabled = useMemo(
    () => isFriendlyChatEligible(room, players, me),
    [room, players, me],
  );
  const currentRoomId = room?.id ?? null;
  const activeRoomId = isEnabled && currentRoomId ? currentRoomId : null;
  const mySenderId = useMemo(() => getPlayerChatSenderId(me), [me]);

  const [messages, setMessages] = useState<FriendlyChatMessage[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isConnected, setIsConnected] = useState(false);
  const [isCooldownActive, setIsCooldownActive] = useState(false);
  const [isChatSoundMuted, setIsChatSoundMuted] = useState<boolean>(() =>
    loadChatSoundMuted(),
  );
  const [activeBubbles, setActiveBubbles] = useState<Record<string, ActiveSeatBubble>>({});

  const channelRef = useRef<RealtimeChannel | null>(null);
  const channelStatusRef = useRef<string>('CLOSED');
  const prevRoomIdRef = useRef<string | null>(null);
  const isOpenRef = useRef(isOpen);
  const isChatSoundMutedRef = useRef(isChatSoundMuted);
  const mySenderIdRef = useRef<string | null>(mySenderId);
  const playersRef = useRef<readonly Player[]>(players);
  const meRef = useRef<Player | null>(me);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const lastSentAtRef = useRef<number>(0);
  const cooldownTimerRef = useRef<number | null>(null);
  const bubbleTimersRef = useRef<Map<string, BubbleTimers>>(new Map());
  const bubbleSeqRef = useRef<number>(0);

  isOpenRef.current = isOpen;
  isChatSoundMutedRef.current = isChatSoundMuted;
  mySenderIdRef.current = mySenderId;
  playersRef.current = players;
  meRef.current = me;

  const clearAllBubbleTimers = useCallback(() => {
    for (const timers of bubbleTimersRef.current.values()) {
      window.clearTimeout(timers.fadeTimer);
      window.clearTimeout(timers.removeTimer);
    }
    bubbleTimersRef.current.clear();
    setActiveBubbles({});
  }, []);

  const clearCooldownTimer = useCallback(() => {
    if (cooldownTimerRef.current !== null) {
      window.clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
    setIsCooldownActive(false);
  }, []);

  const triggerSeatBubble = useCallback((message: FriendlyChatMessage) => {
    if (message.type === 'system') return;

    const bubbleKey = message.senderId;
    const existing = bubbleTimersRef.current.get(bubbleKey);
    if (existing) {
      window.clearTimeout(existing.fadeTimer);
      window.clearTimeout(existing.removeTimer);
    }

    bubbleSeqRef.current += 1;
    const nonce = bubbleSeqRef.current;

    setActiveBubbles((prev) => ({
      ...prev,
      [bubbleKey]: {
        message,
        phase: 'visible',
        nonce,
      },
    }));

    const fadeTimer = window.setTimeout(() => {
      setActiveBubbles((prev) => {
        const current = prev[bubbleKey];
        if (!current || current.nonce !== nonce) return prev;
        return {
          ...prev,
          [bubbleKey]: {
            ...current,
            phase: 'fading',
          },
        };
      });
    }, SEAT_BUBBLE_VISIBLE_MS);

    const removeTimer = window.setTimeout(() => {
      bubbleTimersRef.current.delete(bubbleKey);
      setActiveBubbles((prev) => {
        const current = prev[bubbleKey];
        if (!current || current.nonce !== nonce) return prev;
        const next = { ...prev };
        delete next[bubbleKey];
        return next;
      });
    }, SEAT_BUBBLE_VISIBLE_MS + SEAT_BUBBLE_FADEOUT_MS);

    bubbleTimersRef.current.set(bubbleKey, { fadeTimer, removeTimer });
  }, []);

  // Room lifecycle & sessionStorage cache hydration / cleanup
  // - Preserves cache on mobile refresh/reconnect in the same room
  // - Cleans up previous room's sessionStorage + memory on room exit or switching to a new room
  useEffect(() => {
    const prevRoomId = prevRoomIdRef.current;

    if (prevRoomId && prevRoomId !== currentRoomId) {
      clearChatMessagesFromSession(prevRoomId);
      seenIdsRef.current.clear();
      setMessages([]);
      setUnreadCount(0);
      setIsOpen(false);
      clearAllBubbleTimers();
      clearCooldownTimer();
    }

    prevRoomIdRef.current = currentRoomId;

    if (currentRoomId) {
      purgeOtherRoomChatCaches(currentRoomId);
    }
  }, [currentRoomId, clearAllBubbleTimers, clearCooldownTimer]);

  // Hydrate messages from sessionStorage when chat activates for `activeRoomId`;
  // reset UI overlays & bubbles immediately whenever chat becomes inactive (e.g. Solo AI / Ranked / Leave)
  useEffect(() => {
    if (!activeRoomId) {
      setIsOpen(false);
      setUnreadCount(0);
      setIsConnected(false);
      clearAllBubbleTimers();
      clearCooldownTimer();
      if (!currentRoomId) {
        seenIdsRef.current.clear();
        setMessages([]);
      }
      return;
    }

    const cached = loadChatMessagesFromSession(activeRoomId);
    seenIdsRef.current = new Set(cached.map((m) => m.id));
    setMessages(cached);
  }, [activeRoomId, currentRoomId, clearAllBubbleTimers, clearCooldownTimer]);

  // Dedicated Supabase Realtime Broadcast channel (`room-chat:${roomId}`)
  // Completely disabled (zero subscriptions) in Official Ranked, Solo AI, Offline, and Lobby
  useEffect(() => {
    const client = supabase;
    if (!activeRoomId || !isSupabaseConfigured || !client) {
      setIsConnected(false);
      return;
    }

    let cancelled = false;
    let currentChannel: RealtimeChannel | null = null;
    let isReconnecting = false;
    const topicName = getChatChannelName(activeRoomId);

    const handleIncomingMessage = (incoming: FriendlyChatMessage) => {
      if (cancelled) return;

      // Extra self-echo guard alongside `broadcast: { self: false }`
      if (mySenderIdRef.current && incoming.senderId === mySenderIdRef.current) {
        return;
      }

      // Enforce human-only senders (AI bots never chat)
      const currentPlayers = playersRef.current;
      const matchedById = currentPlayers.find(
        (p) => p.user_id === incoming.senderId || p.id === incoming.senderId,
      );
      if (matchedById?.is_bot) return;
      if (!matchedById) {
        const matchedBySeat = currentPlayers.find((p) => p.seat_index === incoming.senderSeat);
        if (matchedBySeat?.is_bot) return;
      }

      if (seenIdsRef.current.has(incoming.id)) {
        return;
      }
      seenIdsRef.current.add(incoming.id);

      setMessages((prev) => {
        const next = appendUniqueChatMessage(prev, incoming);
        saveChatMessagesToSession(activeRoomId, next);
        return next;
      });

      if (incoming.type !== 'system') {
        triggerSeatBubble(incoming);

        if (!isOpenRef.current) {
          setUnreadCount((prev) => Math.min(999, prev + 1));
        }

        if (!isChatSoundMutedRef.current) {
          playChatPop();
        }
      }
    };

    const subscribeFresh = async () => {
      if (cancelled || isReconnecting) return;
      isReconnecting = true;
      try {
        // Cleanly tear down any prior channel on the same topic before subscribing
        if (currentChannel) {
          const old = currentChannel;
          currentChannel = null;
          if (channelRef.current === old) channelRef.current = null;
          channelStatusRef.current = 'CLOSED';
          await client.removeChannel(old);
        } else {
          const existingSameTopic = client
            .getChannels()
            .find((c) => c.topic === `realtime:${topicName}`);
          if (existingSameTopic) {
            await client.removeChannel(existingSameTopic);
          }
        }

        if (cancelled) return;

        channelStatusRef.current = 'SUBSCRIBING';
        const channel = client.channel(topicName, {
          config: {
            broadcast: { self: false, ack: false },
          },
        });

        currentChannel = channel;
        channelRef.current = channel;

        channel
          .on('broadcast', { event: CHAT_BROADCAST_EVENT }, (envelope) => {
            const rawPayload =
              envelope && typeof envelope === 'object' && 'payload' in envelope
                ? (envelope as { payload?: unknown }).payload
                : envelope;
            const parsed = parseIncomingChatMessage(rawPayload, activeRoomId);
            if (!parsed) return;
            handleIncomingMessage(parsed);
          })
          .subscribe((status) => {
            if (cancelled || currentChannel !== channel) return;
            channelStatusRef.current = status;
            setIsConnected(status === 'SUBSCRIBED');
          });
      } catch {
        if (!cancelled) {
          setIsConnected(false);
        }
      } finally {
        isReconnecting = false;
      }
    };

    void subscribeFresh();

    const recoverIfNeeded = () => {
      if (cancelled) return;
      const chan = currentChannel;
      const rawState = (chan as { state?: string } | null)?.state;
      if (
        !chan ||
        channelStatusRef.current !== 'SUBSCRIBED' ||
        (rawState && rawState !== 'joined')
      ) {
        void subscribeFresh();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        recoverIfNeeded();
      }
    };

    const handleOnline = () => {
      recoverIfNeeded();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      channelStatusRef.current = 'CLOSED';
      setIsConnected(false);
      const toRemove = currentChannel;
      currentChannel = null;
      if (channelRef.current === toRemove) {
        channelRef.current = null;
      }
      if (toRemove) {
        void client.removeChannel(toRemove);
      }
    };
  }, [activeRoomId, triggerSeatBubble]);

  // Final cleanup on unmount (do NOT clear sessionStorage here so browser reload preserves cache)
  useEffect(() => {
    return () => {
      for (const timers of bubbleTimersRef.current.values()) {
        window.clearTimeout(timers.fadeTimer);
        window.clearTimeout(timers.removeTimer);
      }
      bubbleTimersRef.current.clear();
      if (cooldownTimerRef.current !== null) {
        window.clearTimeout(cooldownTimerRef.current);
        cooldownTimerRef.current = null;
      }
    };
  }, []);

  const openChat = useCallback(() => {
    if (!activeRoomId) return;
    setIsOpen(true);
    setUnreadCount(0);
  }, [activeRoomId]);

  const closeChat = useCallback(() => {
    setIsOpen(false);
  }, []);

  const toggleChat = useCallback(() => {
    if (!activeRoomId) return;
    setIsOpen((prev) => {
      const next = !prev;
      if (next) setUnreadCount(0);
      return next;
    });
  }, [activeRoomId]);

  const toggleChatSoundMuted = useCallback(() => {
    setIsChatSoundMuted((prev) => {
      const next = !prev;
      saveChatSoundMuted(next);
      return next;
    });
  }, []);

  const sendMessage = useCallback(
    async (
      rawContent: string,
      type: Exclude<FriendlyChatMessageType, 'system'> = 'text',
    ): Promise<boolean> => {
      const currentMe = meRef.current;
      const senderId = mySenderIdRef.current;
      if (!activeRoomId || !currentMe || currentMe.is_bot || !senderId) {
        return false;
      }

      const now = Date.now();
      if (now - lastSentAtRef.current < CHAT_SEND_COOLDOWN_MS) {
        return false;
      }

      const cleanContent = sanitizeChatContent(rawContent);
      if (!cleanContent) {
        return false;
      }

      lastSentAtRef.current = now;
      setIsCooldownActive(true);
      if (cooldownTimerRef.current !== null) {
        window.clearTimeout(cooldownTimerRef.current);
      }
      cooldownTimerRef.current = window.setTimeout(() => {
        cooldownTimerRef.current = null;
        setIsCooldownActive(false);
      }, CHAT_SEND_COOLDOWN_MS);

      const message: FriendlyChatMessage = {
        id: createChatMessageId(),
        roomId: activeRoomId,
        senderId,
        senderSeat: currentMe.seat_index,
        senderNickname: currentMe.nickname,
        type,
        content: cleanContent,
        createdAt: new Date(now).toISOString(),
      };

      // Optimistic local update (never echoed back because `broadcast: { self: false }`)
      seenIdsRef.current.add(message.id);
      setMessages((prev) => {
        const next = appendUniqueChatMessage(prev, message);
        saveChatMessagesToSession(activeRoomId, next);
        return next;
      });
      triggerSeatBubble(message);

      const channel = channelRef.current;
      if (channel) {
        try {
          await channel.send({
            type: 'broadcast',
            event: CHAT_BROADCAST_EVENT,
            payload: message,
          });
        } catch {
          // Best-effort realtime broadcast; local optimistic state remains intact
        }
      }

      return true;
    },
    [activeRoomId, triggerSeatBubble],
  );

  return {
    isEnabled,
    isConnected,
    isOpen,
    unreadCount,
    messages,
    activeBubbles,
    isCooldownActive,
    isChatSoundMuted,
    mySenderId,
    openChat,
    closeChat,
    toggleChat,
    toggleChatSoundMuted,
    sendMessage,
  };
}
